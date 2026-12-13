package expo.modules.jingluonative

import java.io.File
import java.io.RandomAccessFile
import java.security.MessageDigest

/** Read-only reader for legacy auto-backup archives under `<filesDir>/backups`. */
object LegacyBackupArchiveReader {
    const val DIR_NAME = "backups"
    const val PART_SUFFIX = ".part"
    const val STATUS_FILE_NAME = "status.json"
    const val BACKUP_ID_PREFIX = "b-"
    private val SAFE_NAME = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
    const val MAX_WHOLE_READ_BYTES = 64L * 1024 * 1024

    @JvmStatic
    fun list(filesDirPath: String): List<Map<String, Any?>> {
        val dir = File(filesDirPath, DIR_NAME)
        val mode = try {
            android.system.Os.stat(dir.absolutePath).st_mode
        } catch (error: android.system.ErrnoException) {
            if (error.errno == android.system.OsConstants.ENOENT) return emptyList()
            throw error
        }
        if (!android.system.OsConstants.S_ISDIR(mode)) throw java.io.IOException("Legacy backup path is not a directory")
        val entries = dir.listFiles() ?: throw java.io.IOException("Cannot enumerate legacy backup directory")
        return entries.asSequence()
            .filter { it.isFile && !it.name.endsWith(PART_SUFFIX) && SAFE_NAME.matches(it.name) }
            .sortedBy { it.name }
            .map { mapOf<String, Any?>("name" to it.name, "sizeBytes" to it.length(), "mtimeMs" to it.lastModified()) }
            .toList()
    }

    @JvmStatic
    fun read(filesDirPath: String, name: String): ByteArray? {
        val file = fileOf(filesDirPath, name) ?: return null
        if (!file.isFile || file.length() > MAX_WHOLE_READ_BYTES) return null
        return runCatching { file.readBytes() }.getOrNull()
    }

    @JvmStatic
    fun readChunk(filesDirPath: String, name: String, offset: Long, length: Int): ByteArray {
        if (length <= 0) return ByteArray(0)
        val file = fileOf(filesDirPath, name) ?: return ByteArray(0)
        if (!file.isFile || offset < 0 || offset >= file.length()) return ByteArray(0)
        val buffer = ByteArray(minOf(length.toLong(), file.length() - offset).toInt())
        runCatching {
            RandomAccessFile(file, "r").use { it.seek(offset); it.readFully(buffer) }
        }.onFailure { return ByteArray(0) }
        return buffer
    }

    @JvmStatic
    fun sha256(filesDirPath: String, name: String): String? {
        val file = fileOf(filesDirPath, name) ?: return null
        if (!file.isFile) return null
        return runCatching {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { stream ->
                val chunk = ByteArray(256 * 1024)
                while (true) {
                    val read = stream.read(chunk)
                    if (read <= 0) break
                    digest.update(chunk, 0, read)
                }
            }
            digest.digest().joinToString("") { "%02x".format(it) }
        }.getOrNull()
    }

    internal fun resolveArchiveFile(filesDirPath: String, name: String): File? {
        if (!name.startsWith(BACKUP_ID_PREFIX) || !name.endsWith(".zip") || name.endsWith(PART_SUFFIX)) return null
        return fileOf(filesDirPath, name)?.takeIf { it.isFile }
    }

    private fun fileOf(filesDirPath: String, name: String): File? {
        if (!SAFE_NAME.matches(name)) return null
        val dir = File(filesDirPath, DIR_NAME).takeIf { it.isDirectory } ?: return null
        val file = File(dir, name)
        return if (file.parentFile?.canonicalPath == dir.canonicalPath) file else null
    }
}
