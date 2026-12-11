package expo.modules.specializedattachment

import android.annotation.TargetApi
import android.content.Context
import android.graphics.pdf.PdfRenderer
import android.os.Build
import android.os.ParcelFileDescriptor
import com.tom_roush.pdfbox.android.PDFBoxResourceLoader
import com.tom_roush.pdfbox.io.MemoryUsageSetting
import com.tom_roush.pdfbox.pdmodel.PDDocument
import com.tom_roush.pdfbox.pdmodel.PDPage
import com.tom_roush.pdfbox.pdmodel.encryption.InvalidPasswordException
import com.tom_roush.pdfbox.text.PDFTextStripper
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import io.jingluo.bridge.specialized.NativeParser
import java.io.File
import java.io.IOException
import java.io.Writer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

private const val MAX_BYTES = 16 * 1024 * 1024
private const val MAX_CHARS = 2 * 1024 * 1024
private const val MAX_PDF_PAGES = 250
private const val PDFBOX_MEM_BUDGET_BYTES = 4L * 1024 * 1024
private const val MAX_CONCURRENT_EXTRACTS = 2
private const val QUEUE_WAIT_TIMEOUT_MS = 30_000L
private const val PDFBOX_VERSION = "2.0.27.0"
private val rustFormats = setOf("docx", "xlsx", "pptx")
private val failureCodes = setOf("corrupt", "unsupported", "encrypted", "too-large", "no-capability", "native-crash", "busy")

private class PdfBudgetExceededException : IOException()

private fun appendChunk(target: StringBuilder, chunk: String, maxChars: Int): Boolean {
  val sep = if (target.isEmpty()) 0 else 1
  if (chunk.length > maxChars - target.length - sep) return false
  if (sep != 0) target.append('\n')
  target.append(chunk)
  return true
}

private fun sizeBucketOf(byteLength: Int): String = when {
  byteLength <= 0 -> "0"
  byteLength < 64 * 1024 -> "<64KB"
  byteLength < 512 * 1024 -> "64KB-512KB"
  byteLength < 2 * 1024 * 1024 -> "512KB-2MB"
  byteLength < 8 * 1024 * 1024 -> "2MB-8MB"
  else -> "8MB-16MB"
}

private fun buildExtractFailure(
  code: String,
  format: String,
  byteLength: Int,
  engine: String?,
): Map<String, Any> = mapOf(
  "ok" to false,
  "code" to code,
  "diag" to mapOf(
    "format" to format.lowercase().take(16),
    "sizeBucket" to sizeBucketOf(byteLength),
    "sdkInt" to Build.VERSION.SDK_INT,
    "engine" to (engine ?: "none"),
  ),
)

private fun finalizePdfText(text: CharSequence, byteLength: Int, engine: String?): Map<String, Any> =
  if (text.isBlank()) buildExtractFailure("no-capability", "pdf", byteLength, engine)
  else mapOf("ok" to true, "text" to text.toString())

/** Native document & PDF extractor (API 35+ PdfRenderer, API < 35 single-pass PdfBox, optional Rust Lab). */
class SpecializedAttachmentModule : Module() {
  private val permits = Semaphore(MAX_CONCURRENT_EXTRACTS)
  private val pdfBoxLock = Any()
  @Volatile private var pdfBoxInitialized = false

  private val engines: Map<String, String> by lazy {
    buildMap {
      if (BuildConfig.ATTACHMENT_LAB_ENABLED) {
        runCatching {
          if (NativeParser.abiVersion() == 2) {
            for (format in NativeParser.formats().split(',')) {
              if (format in rustFormats) {
                val version = NativeParser.engineVersion(format)
                if (version.isNotEmpty() && !version.startsWith("ERR:")) put(format, version)
              }
            }
          }
        }
      }
      if (Build.VERSION.SDK_INT >= 35) {
        val inc = Build.VERSION.INCREMENTAL.lowercase().replace(Regex("[^a-z0-9.-]"), "-")
        put("pdf", "android-pdfrenderer-${Build.VERSION.SDK_INT}-$inc")
      } else put("pdf", "pdfbox-android-$PDFBOX_VERSION-api${Build.VERSION.SDK_INT}")
    }
  }

  override fun definition() = ModuleDefinition {
    Name("JingluoSpecializedAttachment")
    Function("capabilities") { mapOf("abi" to 1, "engines" to engines, "maxBytes" to MAX_BYTES) }
    AsyncFunction("extract") Coroutine { format: String, bytes: ByteArray, maxChars: Int ->
      if (format !in engines) return@Coroutine failure("no-capability", format, bytes.size)
      if (bytes.isEmpty()) return@Coroutine failure("corrupt", format, bytes.size)
      if (bytes.size > MAX_BYTES || maxChars <= 0) return@Coroutine failure("too-large", format, bytes.size)
      var acquired = false
      try {
        val gotPermit = withTimeoutOrNull(QUEUE_WAIT_TIMEOUT_MS) { permits.acquire(); acquired = true; true } ?: false
        if (!gotPermit) return@Coroutine failure("busy", format, bytes.size)
        withContext(Dispatchers.IO) {
          val context = appContext.reactContext ?: return@withContext failure("no-capability", format, bytes.size)
          val budget = minOf(MAX_CHARS, maxChars)
          if (format == "pdf") return@withContext parsePdf(context, bytes, budget)
          val result = NativeParser.parseLab(format, bytes, budget, context.cacheDir.absolutePath)
          when {
            result.startsWith("OK:") -> result.substring(3).let {
              if (it.isBlank()) failure("no-capability", format, bytes.size)
              else if (it.length > budget) failure("too-large", format, bytes.size)
              else mapOf("ok" to true, "text" to it)
            }
            result.startsWith("ERR:") -> result.substringAfter(':').substringBefore(':').let {
              failure(if (it in failureCodes) it else "corrupt", format, bytes.size)
            }
            else -> failure("native-crash", format, bytes.size)
          }
        }
      } catch (error: CancellationException) { throw error }
      catch (_: LinkageError) { failure("native-crash", format, bytes.size) }
      catch (_: RuntimeException) { failure("native-crash", format, bytes.size) }
      finally { if (acquired) permits.release() }
    }
  }

  private fun failure(code: String, format: String, byteLength: Int): Map<String, Any> =
    buildExtractFailure(code, format, byteLength, engines[format])

  private fun ensurePdfBoxInitialized(context: Context) {
    if (pdfBoxInitialized) return
    synchronized(pdfBoxLock) {
      if (!pdfBoxInitialized) { PDFBoxResourceLoader.init(context.applicationContext); pdfBoxInitialized = true }
    }
  }

  private suspend fun parsePdf(context: Context, bytes: ByteArray, maxChars: Int): Map<String, Any> {
    var file: File? = null
    try {
      file = File.createTempFile("attachment-", ".pdf", context.cacheDir).also { temp ->
        try { temp.outputStream().use { it.write(bytes) } } catch (error: Throwable) { temp.delete(); throw error }
      }
      return if (Build.VERSION.SDK_INT >= 35) Api35PdfRendererExtractor.extract(file, maxChars, bytes.size, engines["pdf"])
      else extractPdfWithPdfBox(context, file, maxChars, bytes.size)
    } catch (_: InvalidPasswordException) { return failure("encrypted", "pdf", bytes.size) }
    catch (_: SecurityException) { return failure("encrypted", "pdf", bytes.size) }
    catch (_: IOException) { return failure("corrupt", "pdf", bytes.size) }
    finally { file?.delete() }
  }

  private suspend fun extractPdfWithPdfBox(context: Context, file: File, maxChars: Int, byteLength: Int): Map<String, Any> {
    ensurePdfBoxInitialized(context)
    val callerContext = currentCoroutineContext()
    var document: PDDocument? = null
    try {
      document = PDDocument.load(file, MemoryUsageSetting.setupMixed(PDFBOX_MEM_BUDGET_BYTES))
      if (!document.currentAccessPermission.canExtractContent()) return failure("encrypted", "pdf", byteLength)
      if (document.numberOfPages > MAX_PDF_PAGES) return failure("too-large", "pdf", byteLength)
      val out = StringBuilder()
      val writer = object : Writer() {
        override fun write(cbuf: CharArray, off: Int, len: Int) {
          if (len <= 0) return
          if (out.length + len > maxChars + 64) throw PdfBudgetExceededException()
          out.append(cbuf, off, len)
        }
        override fun flush() = Unit
        override fun close() = Unit
      }
      val stripper = object : PDFTextStripper() {
        override fun endPage(page: PDPage) {
          callerContext.ensureActive()
          if (out.length > maxChars) throw PdfBudgetExceededException()
          super.endPage(page)
        }
      }.apply { sortByPosition = true }
      stripper.writeText(document, writer)
      val trimmed = out.toString().trim()
      return if (trimmed.length > maxChars) failure("too-large", "pdf", byteLength) else finalizePdfText(trimmed, byteLength, engines["pdf"])
    } catch (_: PdfBudgetExceededException) { return failure("too-large", "pdf", byteLength) }
    finally { runCatching { document?.close() } }
  }

  private object Api35PdfRendererExtractor {
    @TargetApi(35)
    suspend fun extract(file: File, maxChars: Int, byteLength: Int, engine: String?): Map<String, Any> {
      val fd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
      val renderer = try { PdfRenderer(fd) } catch (error: Throwable) { runCatching { fd.close() }; throw error }
      try {
        renderer.use { pdf ->
          if (pdf.pageCount > MAX_PDF_PAGES) return buildExtractFailure("too-large", "pdf", byteLength, engine)
          val text = StringBuilder()
          for (index in 0 until pdf.pageCount) {
            currentCoroutineContext().ensureActive()
            pdf.openPage(index).use { page ->
              for (block in page.textContents) if (!appendChunk(text, block.text, maxChars)) return buildExtractFailure("too-large", "pdf", byteLength, engine)
            }
          }
          return finalizePdfText(text, byteLength, engine)
        }
      } finally { runCatching { fd.close() } }
    }
  }
}
