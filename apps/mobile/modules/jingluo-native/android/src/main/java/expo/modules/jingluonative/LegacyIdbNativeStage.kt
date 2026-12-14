package expo.modules.jingluonative

import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.UUID

/** Internal, seek-free scratch transport. Never receives a caller-supplied file path. */
internal class LegacyIdbNativeStage private constructor(private val file: File) {
    val handle: String = UUID.randomUUID().toString()
    private val io = RandomAccessFile(file, "rw")
    private val digest = MessageDigest.getInstance("SHA-256")
    private var written = 0
    private var read = 0
    private var published = false
    private var closed = false

    class InsufficientStageSpaceException(
        val availableBytes: Long,
        val requiredBytes: Long,
    ) : IllegalStateException("Insufficient storage space for legacy staging ($availableBytes < $requiredBytes)")

    @Synchronized
    fun append(seq: Int, frame: ByteArray, limit: Long) {
        check(!published && !closed && seq == written)
        require(frame.isNotEmpty() && frame.size.toLong() <= limit)
        val usable = file.usableSpace.coerceAtLeast(0L)
        val required = MIN_STAGE_FREE_BYTES + frame.size.toLong() + Integer.BYTES.toLong()
        if (usable < required) {
            throw InsufficientStageSpaceException(usable, required)
        }
        io.writeInt(frame.size)
        io.write(frame)
        digest.update(frame)
        written++
    }

    @Synchronized
    fun seal(expectedFrames: Int): String {
        check(!published && !closed && written > 0 && written == expectedFrames)
        io.seek(0)
        published = true
        return digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
    }

    @Synchronized
    fun pull(seq: Int, limit: Long): String {
        check(published && !closed && seq == read && read < written)
        val length = io.readInt()
        check(length > 0 && length.toLong() <= limit)
        val frame = ByteArray(length)
        io.readFully(frame)
        read++
        return frame.toString(Charsets.UTF_8)
    }

    @Synchronized
    fun discard() {
        if (closed) return
        closed = true
        try { io.close() } finally { file.delete() }
    }

    companion object {
        const val MIN_STAGE_FREE_BYTES = 16L * 1024 * 1024

        fun create(privateCache: File): LegacyIdbNativeStage {
            val prefix = "jingluo-legacy-idb-stage-"
            val cutoff = System.currentTimeMillis() - 24 * 60 * 60 * 1000L
            privateCache.listFiles()?.filter { it.isFile && it.name.startsWith(prefix) && it.lastModified() in 1L until cutoff }
                ?.forEach { it.delete() }
            val scratch = File.createTempFile(prefix, ".frames", privateCache)
            return try { LegacyIdbNativeStage(scratch) } catch (e: Exception) { scratch.delete(); throw e }
        }
    }
}
