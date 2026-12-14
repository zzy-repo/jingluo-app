package expo.modules.jingluonative

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.FilterInputStream
import java.io.InputStream
import java.io.OutputStream
import java.io.PushbackInputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom
import java.text.Normalizer
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.CRC32
import java.util.zip.Deflater
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Android native streaming backup archive engine (API 24–36, stdlib only).
 *
 * Wire-compatible with `JBK1 v3` chunked AES-256-GCM + standard ZIP format defined in
 * `packages/infrastructure/src/backup/crypto.ts` and `private-dir-adapter.ts`.
 *
 * All compression (native zlib level 1), AES-256-GCM encryption/decryption, PBKDF2-HMAC-SHA256
 * key derivation (with bounded in-memory derived-key cache), and SHA-256 hashing run off the JS
 * thread on `Dispatchers.IO` with O(1) memory (~256 KiB chunk buffers).
 */
internal object NativeBackupArchiveEngine {

    private val MAGIC = byteArrayOf('J'.code.toByte(), 'B'.code.toByte(), 'K'.code.toByte(), '1'.code.toByte())
    private const val STREAM_VERSION = 3
    private const val ALGO_AES_256_GCM = 1
    private const val HEADER_BYTES = 40
    private const val NONCE_BYTES = 12
    private const val TAG_BYTES = 16
    private const val FRAME_HEADER_BYTES = 5
    private const val DEFAULT_CHUNK_BYTES = 256 * 1024
    private const val MIN_CHUNK_BYTES = 4 * 1024
    private const val MAX_CHUNK_BYTES = 16 * 1024 * 1024
    private const val MIN_KDF_ITERATIONS = 100_000
    private const val MAX_KDF_ITERATIONS = 5_000_000
    private const val IO_BUFFER_BYTES = 256 * 1024
    private const val MAX_KEY_CACHE_ENTRIES = 8

    private val secureRandom = SecureRandom()
    private val derivedKeyCache = LinkedHashMap<String, ByteArray>(MAX_KEY_CACHE_ENTRIES + 1, 0.75f, true)
    private val keyCacheLock = Any()
    private val writers = ConcurrentHashMap<String, WriterSession>()

    internal data class KeySpec(
        val passphrase: String,
        val salt: ByteArray,
        val keyVersion: Int,
        val kdfVersion: Int,
        val iterations: Int,
        val createdAtMs: Long,
        val chunkPlaintextBytes: Int,
    )

    internal data class ExpectedEntry(
        val bytes: Long,
        val sha256: String,
    )

    private class WriterSession(
        val file: File,
        val fos: FileOutputStream,
        val countingOut: CountingDigestOutputStream,
        val encryptingOut: JbkV3EncryptingOutputStream?,
        val zipOut: ZipOutputStream,
    ) {
        val lock = Any()
        var closed: Boolean = false
    }

    // ── Public operations (invoked on Dispatchers.IO) ────────────────────────────────────────────

    fun openWriter(context: Context, logicalPath: String, keySpecJson: String?): String {
        val targetFile = resolveLogicalFile(context, logicalPath)
        val parent = targetFile.parentFile
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw IllegalStateException("CANNOT_CREATE_PARENT_DIR")
        }
        if (targetFile.exists() && !targetFile.delete()) {
            throw IllegalStateException("CANNOT_REMOVE_STALE_TMP")
        }

        val keySpec = if (!keySpecJson.isNullOrBlank()) parseKeySpec(JSONObject(keySpecJson)) else null
        val fos = FileOutputStream(targetFile)
        try {
            val buffered = BufferedOutputStream(fos, IO_BUFFER_BYTES)
            val counting = CountingDigestOutputStream(buffered)
            val encrypting = if (keySpec != null) {
                val keyBytes = deriveOrGetKey(keySpec.passphrase, keySpec.salt, keySpec.iterations, keySpec.kdfVersion)
                val baseNonce = ByteArray(NONCE_BYTES).also { secureRandom.nextBytes(it) }
                val stream = JbkV3EncryptingOutputStream(
                    out = counting,
                    keyBytes = keyBytes,
                    keyVersion = keySpec.keyVersion,
                    kdfVersion = keySpec.kdfVersion,
                    iterations = keySpec.iterations,
                    createdAtMs = keySpec.createdAtMs,
                    baseNonce = baseNonce,
                    chunkPlaintextBytes = keySpec.chunkPlaintextBytes,
                )
                stream.writeHeader()
                stream
            } else {
                null
            }
            val zipTarget: OutputStream = encrypting ?: counting
            val zos = ZipOutputStream(zipTarget)
            zos.setLevel(Deflater.BEST_SPEED)
            val handle = UUID.randomUUID().toString()
            writers[handle] = WriterSession(
                file = targetFile,
                fos = fos,
                countingOut = counting,
                encryptingOut = encrypting,
                zipOut = zos,
            )
            return handle
        } catch (err: Throwable) {
            runCatching { fos.close() }
            runCatching { targetFile.delete() }
            throw err
        }
    }

    fun addTextEntry(handle: String, entryName: String, text: String, storeOnly: Boolean): Map<String, Any> {
        val bytes = text.toByteArray(Charsets.UTF_8)
        return addBinaryEntry(handle, entryName, bytes, storeOnly)
    }

    fun addBinaryEntry(handle: String, entryName: String, bytes: ByteArray, storeOnly: Boolean): Map<String, Any> {
        val session = writers[handle] ?: throw IllegalStateException("UNKNOWN_WRITER_HANDLE")
        synchronized(session.lock) {
            if (session.closed) throw IllegalStateException("WRITER_ALREADY_CLOSED")
            val digest = MessageDigest.getInstance("SHA-256")
            digest.update(bytes)
            val shaHex = toHex(digest.digest())

            val entry = ZipEntry(entryName)
            if (storeOnly) {
                val crc = CRC32()
                crc.update(bytes)
                entry.method = ZipEntry.STORED
                entry.size = bytes.size.toLong()
                entry.compressedSize = bytes.size.toLong()
                entry.crc = crc.value
            } else {
                entry.method = ZipEntry.DEFLATED
            }
            session.zipOut.putNextEntry(entry)
            if (bytes.isNotEmpty()) {
                session.zipOut.write(bytes)
            }
            session.zipOut.closeEntry()
            return mapOf(
                "bytes" to bytes.size.toDouble(),
                "sha256" to shaHex,
            )
        }
    }

    fun finalizeWriter(handle: String): Map<String, Any> {
        val session = writers.remove(handle) ?: throw IllegalStateException("UNKNOWN_WRITER_HANDLE")
        synchronized(session.lock) {
            if (session.closed) throw IllegalStateException("WRITER_ALREADY_CLOSED")
            session.closed = true
            try {
                session.zipOut.finish()
                session.zipOut.flush()
                session.encryptingOut?.finish()
                session.countingOut.flush()
                runCatching { session.fos.fd.sync() }
                val totalBytes = session.countingOut.bytesWritten
                val shaHex = session.countingOut.digestHex()
                session.fos.close()
                return mapOf(
                    "bytes" to totalBytes.toDouble(),
                    "sha256" to shaHex,
                )
            } catch (err: Throwable) {
                runCatching { session.fos.close() }
                runCatching { session.file.delete() }
                throw err
            }
        }
    }

    fun discardWriter(handle: String): Boolean {
        val session = writers.remove(handle) ?: return true
        synchronized(session.lock) {
            if (!session.closed) {
                session.closed = true
                runCatching { session.fos.close() }
            }
            runCatching { session.file.delete() }
        }
        return true
    }

    fun hashFile(context: Context, logicalPath: String): Map<String, Any> {
        val file = resolveLogicalFile(context, logicalPath)
        if (!file.exists() || !file.isFile) {
            throw IllegalStateException("NOT_FOUND")
        }
        val digest = MessageDigest.getInstance("SHA-256")
        var total = 0L
        FileInputStream(file).use { fis ->
            val buf = ByteArray(IO_BUFFER_BYTES)
            while (true) {
                val read = fis.read(buf)
                if (read <= 0) break
                digest.update(buf, 0, read)
                total += read
            }
        }
        return mapOf(
            "byteLength" to total.toDouble(),
            "sha256" to toHex(digest.digest()),
        )
    }

    fun verifyArchive(
        context: Context,
        logicalPath: String,
        expectedBytes: Long,
        expectedSha256: String,
        expectedEntriesJson: String,
        label: String,
        keySpecJson: String?,
    ): Map<String, Any> {
        val file = resolveLogicalFile(context, logicalPath)
        if (!file.exists() || !file.isFile) {
            return failResult("missing-archive", "$logicalPath 不存在")
        }

        val expectedArray = JSONArray(expectedEntriesJson)
        val expectedMap = HashMap<String, ExpectedEntry>(expectedArray.length() * 2 + 4)
        for (i in 0 until expectedArray.length()) {
            val item = expectedArray.optJSONObject(i)
                ?: return failResult("checksum-mismatch", "expected entry #$i 格式错误")
            val entryName = item.optString("entry", "")
            if (entryName.isEmpty()) return failResult("checksum-mismatch", "expected entry 缺少名称")
            if (!item.has("bytes")) return failResult("checksum-mismatch", "expected entry $entryName 缺少 bytes")
            val bytesNum = item.getLong("bytes")
            val sha = item.optString("sha256", "").lowercase()
            if (sha.isEmpty()) return failResult("checksum-mismatch", "expected entry $entryName 缺少 sha256")
            expectedMap[entryName] = ExpectedEntry(bytesNum, sha)
        }
        val expectedArchiveSha = expectedSha256.lowercase()
        val keySpec = if (!keySpecJson.isNullOrBlank()) parseKeySpec(JSONObject(keySpecJson)) else null

        val countingIn = CountingDigestInputStream(BufferedInputStream(FileInputStream(file), IO_BUFFER_BYTES))
        try {
            countingIn.use { diskIn ->
                val magicProbe = readUpTo(diskIn, 5)
                val isJbk = magicProbe.size >= 4 &&
                    magicProbe[0] == MAGIC[0] &&
                    magicProbe[1] == MAGIC[1] &&
                    magicProbe[2] == MAGIC[2] &&
                    magicProbe[3] == MAGIC[3]
                val isStreamV3 = isJbk && magicProbe.size >= 5 && (magicProbe[4].toInt() and 0xFF) == STREAM_VERSION

                if (isJbk && !isStreamV3) {
                    return failResult("unsupported-legacy", "$logicalPath 为历史单块 JBK1 容器，交由兼容路径读取")
                }

                val plainStream: InputStream = if (isStreamV3) {
                    val rest = readExact(diskIn, HEADER_BYTES - magicProbe.size)
                        ?: return failResult("auth-failed", "$logicalPath 流式容器头被截断")
                    val fullHeader = ByteArray(HEADER_BYTES)
                    System.arraycopy(magicProbe, 0, fullHeader, 0, magicProbe.size)
                    System.arraycopy(rest, 0, fullHeader, magicProbe.size, rest.size)

                    val header = try {
                        parseStreamHeader(fullHeader)
                    } catch (err: UnsupportedVersionException) {
                        return failResult("checksum-mismatch", "$logicalPath 容器头解析失败：${err.message}")
                    } catch (err: Exception) {
                        return failResult("auth-failed", "$logicalPath 容器头解析失败：${err.message}")
                    }

                    if (keySpec == null) {
                        return failResult("auth-failed", "$logicalPath 为 JBK1 v3 流式密文，但未提供备份密钥")
                    }
                    if (keySpec.keyVersion != header.keyVersion) {
                        return failResult(
                            "auth-failed",
                            "$logicalPath 认证失败：本机没有 keyVersion=${header.keyVersion} 的备份密钥",
                        )
                    }
                    val keyBytes = deriveOrGetKey(keySpec.passphrase, keySpec.salt, header.iterations, header.kdfVersion)
                    JbkV3DecryptingInputStream(diskIn, header, keyBytes)
                } else {
                    val pb = PushbackInputStream(diskIn, 8)
                    if (magicProbe.isNotEmpty()) {
                        pb.unread(magicProbe)
                    }
                    pb
                }

                val seenEntries = HashSet<String>(expectedMap.size * 2)
                val zipIn = ZipInputStream(plainStream)
                val copyBuf = ByteArray(65536)
                try {
                    while (true) {
                        val entry = zipIn.nextEntry ?: break
                        val name = entry.name
                        if (!seenEntries.add(name)) {
                            return failResult("checksum-mismatch", "归档内存在重复条目 $name")
                        }
                        val expected = expectedMap[name]
                            ?: return failResult("checksum-mismatch", "${label}里有清单外的条目 $name")
                        val entryDigest = MessageDigest.getInstance("SHA-256")
                        var entryBytes = 0L
                        while (true) {
                            val n = zipIn.read(copyBuf)
                            if (n <= 0) break
                            entryDigest.update(copyBuf, 0, n)
                            entryBytes += n
                        }
                        zipIn.closeEntry()
                        if (entryBytes != expected.bytes) {
                            return failResult(
                                "checksum-mismatch",
                                "条目 $name 字节数 $entryBytes ≠ 清单 ${expected.bytes}",
                            )
                        }
                        val actualEntrySha = toHex(entryDigest.digest())
                        if (actualEntrySha != expected.sha256) {
                            return failResult("checksum-mismatch", "条目 $name sha256 与清单不符")
                        }
                    }

                    // Drain remaining ZIP central directory / EOCD so every final GCM frame and
                    // trailing-byte check + full-file SHA-256 are completely verified.
                    while (plainStream.read(copyBuf) != -1) {
                        // consume to EOF
                    }
                } catch (err: AuthVerificationException) {
                    return failResult("auth-failed", "$logicalPath 认证失败：${err.message}")
                } catch (err: AEADBadTagException) {
                    return failResult("auth-failed", "$logicalPath 认证失败：GCM 标签不匹配")
                } catch (err: Exception) {
                    val cause = err.cause
                    if (cause is AuthVerificationException || cause is AEADBadTagException) {
                        return failResult("auth-failed", "$logicalPath 认证失败：${cause.message ?: err.message}")
                    }
                    return failResult("checksum-mismatch", "归档解不开：${err.message ?: err.javaClass.simpleName}")
                }

                if (diskIn.bytesRead != expectedBytes) {
                    return failResult(
                        "checksum-mismatch",
                        "$logicalPath 字节数 ${diskIn.bytesRead} ≠ 清单 $expectedBytes",
                    )
                }
                val actualDiskSha = diskIn.digestHex()
                if (actualDiskSha != expectedArchiveSha) {
                    return failResult("checksum-mismatch", "$logicalPath sha256 与清单不符")
                }
                for (entryName in expectedMap.keys) {
                    if (!seenEntries.contains(entryName)) {
                        return failResult("checksum-mismatch", "${label}缺条目 $entryName（悬空引用）")
                    }
                }
                return mapOf("ok" to true)
            }
        } catch (err: AuthVerificationException) {
            return failResult("auth-failed", "$logicalPath 认证失败：${err.message}")
        } catch (err: Exception) {
            return failResult("checksum-mismatch", "$logicalPath 校验失败：${err.message ?: err.javaClass.simpleName}")
        }
    }

    // ── Path normalization & sandbox check ───────────────────────────────────────────────────────

    internal fun resolveLogicalFile(context: Context, logicalPath: String): File {
        val trimmed = logicalPath.trim()
        if (trimmed.isEmpty() || trimmed.startsWith("/") || trimmed.contains('\\') || trimmed.contains('\u0000')) {
            throw SecurityException("INVALID_LOGICAL_PATH")
        }
        val segments = trimmed.split('/')
        for (segment in segments) {
            if (segment.isEmpty() || segment == "." || segment == "..") {
                throw SecurityException("INVALID_LOGICAL_PATH")
            }
        }
        val root = context.filesDir.canonicalFile
        var cursor = root
        for (segment in segments) {
            cursor = File(cursor, segment)
        }
        val canonical = cursor.canonicalFile
        val rootPrefix = root.path.let { if (it.endsWith(File.separator)) it else it + File.separator }
        if (!canonical.path.startsWith(rootPrefix)) {
            throw SecurityException("PATH_ESCAPES_SANDBOX")
        }
        return canonical
    }

    // ── JBK1 v3 Header & KDF ─────────────────────────────────────────────────────────────────────

    private data class ParsedStreamHeader(
        val keyVersion: Int,
        val kdfVersion: Int,
        val iterations: Int,
        val createdAtText: String,
        val baseNonce: ByteArray,
        val chunkPlaintextBytes: Int,
    )

    private class UnsupportedVersionException(msg: String) : Exception(msg)
    private class AuthVerificationException(msg: String) : Exception(msg)

    private fun parseStreamHeader(bytes: ByteArray): ParsedStreamHeader {
        if (bytes.size != HEADER_BYTES) throw AuthVerificationException("容器头长度异常")
        val bb = ByteBuffer.wrap(bytes).order(ByteOrder.BIG_ENDIAN)
        if (bb.get() != MAGIC[0] || bb.get() != MAGIC[1] || bb.get() != MAGIC[2] || bb.get() != MAGIC[3]) {
            throw AuthVerificationException("缺少 JBK1 魔数")
        }
        val version = bb.get().toInt() and 0xFF
        if (version != STREAM_VERSION) {
            throw UnsupportedVersionException("不支持的容器版本：$version")
        }
        val algo = bb.get().toInt() and 0xFF
        if (algo != ALGO_AES_256_GCM) {
            throw AuthVerificationException("不支持的加密算法编号：$algo")
        }
        val keyVersion = bb.int
        val kdfVersion = bb.short.toInt() and 0xFFFF
        val iterations = bb.int
        val createdAtDouble = Double.fromBits(bb.long)
        val baseNonce = ByteArray(NONCE_BYTES)
        bb.get(baseNonce)
        val chunkPlaintextBytes = bb.int

        if (keyVersion < 1) throw AuthVerificationException("无效 keyVersion：$keyVersion")
        if (kdfVersion != 1) throw UnsupportedVersionException("不支持的 KDF 版本：$kdfVersion")
        if (iterations < MIN_KDF_ITERATIONS || iterations > MAX_KDF_ITERATIONS) {
            throw AuthVerificationException("无效迭代次数：$iterations")
        }
        if (!createdAtDouble.isFinite() || createdAtDouble < 0.0) {
            throw AuthVerificationException("无效 createdAt")
        }
        if (chunkPlaintextBytes < MIN_CHUNK_BYTES || chunkPlaintextBytes > MAX_CHUNK_BYTES) {
            throw AuthVerificationException("无效分块大小：$chunkPlaintextBytes")
        }
        val createdAtText = if (createdAtDouble == Math.floor(createdAtDouble) && createdAtDouble <= Long.MAX_VALUE.toDouble()) {
            createdAtDouble.toLong().toString()
        } else {
            createdAtDouble.toString()
        }
        return ParsedStreamHeader(
            keyVersion = keyVersion,
            kdfVersion = kdfVersion,
            iterations = iterations,
            createdAtText = createdAtText,
            baseNonce = baseNonce,
            chunkPlaintextBytes = chunkPlaintextBytes,
        )
    }

    private fun parseKeySpec(raw: JSONObject): KeySpec {
        val passphrase = raw.optString("passphrase", "")
        if (passphrase.isEmpty()) throw IllegalArgumentException("KEY_SPEC_MISSING_PASSPHRASE")
        val saltHex = raw.optString("saltHex", "")
        if (saltHex.isEmpty()) throw IllegalArgumentException("KEY_SPEC_MISSING_SALT")
        val salt = hexToBytes(saltHex)
        if (salt.size < 16) throw IllegalArgumentException("KEY_SPEC_SALT_TOO_SHORT")
        val keyVersion = raw.optInt("keyVersion", 1)
        if (keyVersion < 1) throw IllegalArgumentException("KEY_SPEC_INVALID_VERSION")
        val kdfVersion = raw.optInt("kdfVersion", 1)
        val iterations = raw.optInt("iterations", 600_000)
        val createdAtMs = if (raw.has("createdAt") && !raw.isNull("createdAt")) {
            val d = raw.optDouble("createdAt", Double.NaN)
            if (d.isFinite() && d >= 0.0) Math.floor(d).toLong() else System.currentTimeMillis()
        } else {
            System.currentTimeMillis()
        }
        val chunkPlaintextBytes = raw.optInt("chunkPlaintextBytes", DEFAULT_CHUNK_BYTES)
            .coerceIn(MIN_CHUNK_BYTES, MAX_CHUNK_BYTES)
        return KeySpec(
            passphrase = passphrase,
            salt = salt,
            keyVersion = keyVersion,
            kdfVersion = kdfVersion,
            iterations = iterations,
            createdAtMs = createdAtMs,
            chunkPlaintextBytes = chunkPlaintextBytes,
        )
    }

    private fun deriveOrGetKey(passphrase: String, salt: ByteArray, iterations: Int, kdfVersion: Int): ByteArray {
        val normalized = Normalizer.normalize(passphrase, Normalizer.Form.NFKC)
        val passBytes = normalized.toByteArray(Charsets.UTF_8)
        val cacheKey = buildString {
            append(kdfVersion).append(':')
            append(iterations).append(':')
            append(toHex(MessageDigest.getInstance("SHA-256").digest(passBytes))).append(':')
            append(toHex(salt))
        }
        synchronized(keyCacheLock) {
            derivedKeyCache[cacheKey]?.let { return it }
        }
        val derived = derivePbkdf2HmacSha256(normalized, passBytes, salt, iterations)
        synchronized(keyCacheLock) {
            derivedKeyCache[cacheKey] = derived
            if (derivedKeyCache.size > MAX_KEY_CACHE_ENTRIES) {
                val eldest = derivedKeyCache.keys.iterator().next()
                derivedKeyCache.remove(eldest)
            }
        }
        return derived
    }

    /**
     * Derives a 32-byte key via PBKDF2-HMAC-SHA256.
     * Uses Android's native BoringSSL `PBKDF2WithHmacSHA256` when passphrase is pure ASCII
     * (all production generated keys are ASCII) and API supports it; falls back to exact UTF-8
     * RFC 2898 HMAC-SHA256 for non-ASCII passphrases or older API 24-25 providers.
     */
    private fun derivePbkdf2HmacSha256(
        normalized: String,
        utf8Bytes: ByteArray,
        salt: ByteArray,
        iterations: Int,
    ): ByteArray {
        val isPureAscii = utf8Bytes.size == normalized.length && utf8Bytes.all { (it.toInt() and 0x80) == 0 }
        if (isPureAscii) {
            try {
                val factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
                val spec = PBEKeySpec(normalized.toCharArray(), salt, iterations, 256)
                try {
                    val encoded = factory.generateSecret(spec).encoded
                    if (encoded != null && encoded.size == 32) {
                        return encoded
                    }
                } finally {
                    spec.clearPassword()
                }
            } catch (_: Exception) {
                // Fall back to RFC 2898 Mac implementation below
            }
        }
        // RFC 2898 PBKDF2-HMAC-SHA256 for 32-byte output (single block i = 1)
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(utf8Bytes, "HmacSHA256"))
        val saltBlock = ByteArray(salt.size + 4)
        System.arraycopy(salt, 0, saltBlock, 0, salt.size)
        saltBlock[salt.size] = 0
        saltBlock[salt.size + 1] = 0
        saltBlock[salt.size + 2] = 0
        saltBlock[salt.size + 3] = 1
        var u = mac.doFinal(saltBlock)
        val out = u.copyOf()
        for (round in 2..iterations) {
            u = mac.doFinal(u)
            for (j in 0 until 32) {
                out[j] = (out[j].toInt() xor u[j].toInt()).toByte()
            }
        }
        return out
    }

    private fun deriveChunkNonce(baseNonce: ByteArray, chunkIndex: Int): ByteArray {
        val nonce = baseNonce.copyOf()
        nonce[8] = (nonce[8].toInt() xor ((chunkIndex ushr 24) and 0xFF)).toByte()
        nonce[9] = (nonce[9].toInt() xor ((chunkIndex ushr 16) and 0xFF)).toByte()
        nonce[10] = (nonce[10].toInt() xor ((chunkIndex ushr 8) and 0xFF)).toByte()
        nonce[11] = (nonce[11].toInt() xor (chunkIndex and 0xFF)).toByte()
        return nonce
    }

    private fun buildChunkAad(
        keyVersion: Int,
        kdfVersion: Int,
        iterations: Int,
        createdAtText: String,
        chunkPlaintextBytes: Int,
        chunkIndex: Int,
        isFinal: Boolean,
        plainLength: Int,
    ): ByteArray {
        val kv = keyVersion.toLong() and 0xFFFFFFFFL
        val iter = iterations.toLong() and 0xFFFFFFFFL
        val ci = chunkIndex.toLong() and 0xFFFFFFFFL
        return "aes-256-gcm|cv=$STREAM_VERSION|kv=$kv|kdf=$kdfVersion|iter=$iter|created=$createdAtText|cs=$chunkPlaintextBytes|ci=$ci|fin=${if (isFinal) 1 else 0}|len=$plainLength"
            .toByteArray(Charsets.UTF_8)
    }

    // ── Streaming Encryptor / Decryptor / Counting Digest Streams ────────────────────────────────

    private class JbkV3EncryptingOutputStream(
        private val out: OutputStream,
        keyBytes: ByteArray,
        private val keyVersion: Int,
        private val kdfVersion: Int,
        private val iterations: Int,
        private val createdAtMs: Long,
        private val baseNonce: ByteArray,
        private val chunkPlaintextBytes: Int,
    ) : OutputStream() {

        private val secretKey = SecretKeySpec(keyBytes, "AES")
        private val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        private val createdAtText = createdAtMs.toString()
        private val pending = ByteArray(chunkPlaintextBytes)
        private val frameHeader = ByteArray(FRAME_HEADER_BYTES)
        private var pendingLen = 0
        private var chunkIndex = 0
        private var finished = false

        fun writeHeader() {
            val bb = ByteBuffer.allocate(HEADER_BYTES).order(ByteOrder.BIG_ENDIAN)
            bb.put(MAGIC)
            bb.put(STREAM_VERSION.toByte())
            bb.put(ALGO_AES_256_GCM.toByte())
            bb.putInt(keyVersion)
            bb.putShort(kdfVersion.toShort())
            bb.putInt(iterations)
            bb.putLong(java.lang.Double.doubleToRawLongBits(createdAtMs.toDouble()))
            bb.put(baseNonce)
            bb.putInt(chunkPlaintextBytes)
            out.write(bb.array())
        }

        override fun write(b: Int) {
            if (finished) throw IllegalStateException("STREAM_ALREADY_FINISHED")
            pending[pendingLen++] = b.toByte()
            if (pendingLen == chunkPlaintextBytes) {
                sealAndFlush(isFinal = false)
            }
        }

        override fun write(b: ByteArray, off: Int, len: Int) {
            if (finished) throw IllegalStateException("STREAM_ALREADY_FINISHED")
            var offset = off
            var remaining = len
            while (remaining > 0) {
                val space = chunkPlaintextBytes - pendingLen
                val take = minOf(space, remaining)
                System.arraycopy(b, offset, pending, pendingLen, take)
                pendingLen += take
                offset += take
                remaining -= take
                if (pendingLen == chunkPlaintextBytes) {
                    sealAndFlush(isFinal = false)
                }
            }
        }

        fun finish() {
            if (finished) return
            finished = true
            sealAndFlush(isFinal = true)
            out.flush()
        }

        private fun sealAndFlush(isFinal: Boolean) {
            val plainLen = pendingLen
            val nonce = deriveChunkNonce(baseNonce, chunkIndex)
            val aad = buildChunkAad(
                keyVersion = keyVersion,
                kdfVersion = kdfVersion,
                iterations = iterations,
                createdAtText = createdAtText,
                chunkPlaintextBytes = chunkPlaintextBytes,
                chunkIndex = chunkIndex,
                isFinal = isFinal,
                plainLength = plainLen,
            )
            cipher.init(Cipher.ENCRYPT_MODE, secretKey, GCMParameterSpec(TAG_BYTES * 8, nonce))
            cipher.updateAAD(aad)
            val cipherAndTag = cipher.doFinal(pending, 0, plainLen)
            frameHeader[0] = ((plainLen ushr 24) and 0xFF).toByte()
            frameHeader[1] = ((plainLen ushr 16) and 0xFF).toByte()
            frameHeader[2] = ((plainLen ushr 8) and 0xFF).toByte()
            frameHeader[3] = (plainLen and 0xFF).toByte()
            frameHeader[4] = if (isFinal) 1 else 0
            out.write(frameHeader)
            out.write(cipherAndTag)
            pendingLen = 0
            chunkIndex += 1
        }
    }

    private class JbkV3DecryptingInputStream(
        private val source: InputStream,
        private val header: ParsedStreamHeader,
        keyBytes: ByteArray,
    ) : InputStream() {

        private val secretKey = SecretKeySpec(keyBytes, "AES")
        private val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        private var currentPlain: ByteArray = ByteArray(0)
        private var currentOffset = 0
        private var chunkIndex = 0
        private var eof = false

        override fun read(): Int {
            val single = ByteArray(1)
            val n = read(single, 0, 1)
            return if (n == -1) -1 else (single[0].toInt() and 0xFF)
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (len == 0) return 0
            while (currentOffset >= currentPlain.size) {
                if (eof) return -1
                loadNextFrame()
            }
            val avail = currentPlain.size - currentOffset
            val take = minOf(avail, len)
            System.arraycopy(currentPlain, currentOffset, b, off, take)
            currentOffset += take
            return take
        }

        private fun loadNextFrame() {
            val fh = readExact(source, FRAME_HEADER_BYTES)
                ?: throw AuthVerificationException("流式密文被截断（缺少帧头）")
            val plainLen = ((fh[0].toInt() and 0xFF) shl 24) or
                ((fh[1].toInt() and 0xFF) shl 16) or
                ((fh[2].toInt() and 0xFF) shl 8) or
                (fh[3].toInt() and 0xFF)
            val flags = fh[4].toInt() and 0xFF
            if (flags != 0 && flags != 1) {
                throw AuthVerificationException("非法帧标志位：$flags")
            }
            if (plainLen < 0 || plainLen > header.chunkPlaintextBytes) {
                throw AuthVerificationException("流式分块声明长度非法：$plainLen")
            }
            val isFinal = flags == 1
            val bodyLen = plainLen + TAG_BYTES
            val cipherAndTag = readExact(source, bodyLen)
                ?: throw AuthVerificationException("流式密文被截断（帧体不完整）")

            val nonce = deriveChunkNonce(header.baseNonce, chunkIndex)
            val aad = buildChunkAad(
                keyVersion = header.keyVersion,
                kdfVersion = header.kdfVersion,
                iterations = header.iterations,
                createdAtText = header.createdAtText,
                chunkPlaintextBytes = header.chunkPlaintextBytes,
                chunkIndex = chunkIndex,
                isFinal = isFinal,
                plainLength = plainLen,
            )
            val plain = try {
                cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(TAG_BYTES * 8, nonce))
                cipher.updateAAD(aad)
                cipher.doFinal(cipherAndTag)
            } catch (err: AEADBadTagException) {
                throw AuthVerificationException("第 $chunkIndex 帧 GCM 标签校验失败")
            } catch (err: Exception) {
                throw AuthVerificationException("第 $chunkIndex 帧解密失败：${err.message ?: err.javaClass.simpleName}")
            }
            if (plain.size != plainLen) {
                throw AuthVerificationException("第 $chunkIndex 帧明文长度不符")
            }
            chunkIndex += 1
            currentPlain = plain
            currentOffset = 0
            if (isFinal) {
                val trailing = source.read()
                if (trailing != -1) {
                    throw AuthVerificationException("终结帧后存在尾随字节")
                }
                eof = true
            }
        }
    }

    private class CountingDigestOutputStream(private val target: OutputStream) : OutputStream() {
        private val digest = MessageDigest.getInstance("SHA-256")
        var bytesWritten: Long = 0L
            private set

        override fun write(b: Int) {
            target.write(b)
            digest.update(b.toByte())
            bytesWritten += 1L
        }

        override fun write(b: ByteArray, off: Int, len: Int) {
            if (len <= 0) return
            target.write(b, off, len)
            digest.update(b, off, len)
            bytesWritten += len.toLong()
        }

        override fun flush() {
            target.flush()
        }

        fun digestHex(): String = toHex(digest.digest())
    }

    private class CountingDigestInputStream(input: InputStream) : FilterInputStream(input) {
        private val digest = MessageDigest.getInstance("SHA-256")
        var bytesRead: Long = 0L
            private set

        override fun read(): Int {
            val v = `in`.read()
            if (v != -1) {
                digest.update(v.toByte())
                bytesRead += 1L
            }
            return v
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            val n = `in`.read(b, off, len)
            if (n > 0) {
                digest.update(b, off, n)
                bytesRead += n.toLong()
            }
            return n
        }

        fun digestHex(): String = toHex(digest.digest())
    }

    // ── Byte & Hex Helpers ───────────────────────────────────────────────────────────────────────

    private fun readExact(input: InputStream, count: Int): ByteArray? {
        val buf = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val n = input.read(buf, offset, count - offset)
            if (n == -1) return null
            offset += n
        }
        return buf
    }

    private fun readUpTo(input: InputStream, count: Int): ByteArray {
        val buf = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val n = input.read(buf, offset, count - offset)
            if (n == -1) break
            offset += n
        }
        return if (offset == count) buf else buf.copyOf(offset)
    }

    private fun failResult(reason: String, detail: String): Map<String, Any> =
        mapOf("ok" to false, "reason" to reason, "detail" to detail)

    private fun toHex(bytes: ByteArray): String {
        val chars = CharArray(bytes.size * 2)
        val hex = "0123456789abcdef"
        for (i in bytes.indices) {
            val v = bytes[i].toInt() and 0xFF
            chars[i * 2] = hex[v ushr 4]
            chars[i * 2 + 1] = hex[v and 0x0F]
        }
        return String(chars)
    }

    private fun hexToBytes(hex: String): ByteArray {
        val clean = hex.trim()
        if (clean.length % 2 != 0) throw IllegalArgumentException("INVALID_HEX_LENGTH")
        val out = ByteArray(clean.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(clean[i * 2], 16)
            val lo = Character.digit(clean[i * 2 + 1], 16)
            if (hi == -1 || lo == -1) throw IllegalArgumentException("INVALID_HEX_CHAR")
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }
}
