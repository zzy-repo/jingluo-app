package expo.modules.jingluonative

import android.content.Context
import android.database.Cursor
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.io.RandomAccessFile

/** Private staging and atomic, no-replace publication. Never opens the live path for writing. */
internal object LegacyBackupPublication {
    private const val receipt = "legacy_backup_recovery_v1"
    private val stageName = Regex("\\.jingluo-restore-[a-zA-Z0-9-]+\\.db")
    private val digest = Regex("[0-9a-f]{64}")
    private val sidecars = listOf("-wal", "-shm", "-journal")
    private val noDelete = DatabaseErrorHandler { _ -> }
    private const val baseFlags = SQLiteDatabase.NO_LOCALIZED_COLLATORS

    private fun main(context: Context, path: String): File {
        val file = File(File(context.filesDir.canonicalFile, "SQLite"), "jingluo-main.db")
        require(file.path == path)
        if (exists(file.parentFile!!)) check(file.parentFile!!.canonicalPath == file.parentFile!!.path)
        return file
    }

    private fun exists(file: File): Boolean = try {
        Os.lstat(file.path)
        true
    } catch (error: ErrnoException) {
        if (error.errno != OsConstants.ENOENT) throw error
        false
    }

    private fun absent(file: File): Boolean = !exists(file) && sidecars.none { exists(File(file.path + it)) }

    private fun stage(file: File, name: String): File {
        require(stageName.matches(name))
        return File(file.parentFile, name)
    }

    private fun checkRegular(file: File) {
        check(OsConstants.S_ISREG(Os.lstat(file.path).st_mode))
    }

    fun inspect(context: Context, path: String, version: Int): Any {
        val file = main(context, path)
        if (absent(file)) return "absent"
        checkRegular(file)
        return inspectFile(file, version, false)
    }

    /** When publishing is false, skip full-DB B-tree & overflow scans; keep strict checks for pre-publish staging. */
    private fun inspectFile(file: File, version: Int, publishing: Boolean): Any =
        SQLiteDatabase.openDatabase(file.path, null, baseFlags or SQLiteDatabase.OPEN_READONLY, noDelete).use { db ->
            if (publishing) {
                db.rawQuery("PRAGMA quick_check(1)", null).use {
                    check(it.moveToFirst() && it.getString(0) == "ok" && !it.moveToNext())
                }
            }
            db.rawQuery("PRAGMA user_version", null).use { check(it.moveToFirst() && it.getInt(0) == version) }
            val countSql = if (publishing) "SELECT count(id), count(payload) FROM sessions" else "SELECT count(id) FROM sessions"
            val count = db.rawQuery(countSql, null).use {
                check(it.moveToFirst() && (!publishing || it.getLong(0) == it.getLong(1)))
                it.getLong(0)
            }
            val hasReceipt = db.rawQuery("SELECT type FROM sqlite_master WHERE name = ?", arrayOf(receipt)).use { it.moveToFirst() }
            if (!hasReceipt) return@use count
            try {
                db.rawQuery("SELECT singleton, set_id, archive_sha256, attachments_sha256, captured_at, session_count FROM $receipt", null).use {
                    check(it.moveToFirst() && it.getLong(0) == 1L && it.getString(1)?.startsWith("b-") == true)
                    check(digest.matches(it.getString(2)) && (it.isNull(3) || digest.matches(it.getString(3))))
                    check(it.getType(4) == Cursor.FIELD_TYPE_INTEGER && it.getType(5) == Cursor.FIELD_TYPE_INTEGER)
                    val capturedAt = it.getLong(4)
                    val restoredCount = it.getLong(5)
                    check(capturedAt > 0 && restoredCount >= 0 && (!publishing || restoredCount == count) && !it.moveToNext())
                    mapOf("capturedAt" to capturedAt, "sessionCount" to count, "restoredCount" to restoredCount)
                }
            } catch (_: Exception) {
                "receipt-invalid"
            }
        }

    fun create(context: Context, path: String): String {
        val file = main(context, path)
        check(absent(file))
        val dir = file.parentFile!!
        check(dir.isDirectory || dir.mkdir() || dir.isDirectory)
        syncDirectory(File(context.filesDir.canonicalPath))
        return File.createTempFile(".jingluo-restore-", ".db", dir).name
    }

    fun publish(context: Context, path: String, name: String, version: Int) {
        val file = main(context, path)
        val staging = stage(file, name)
        checkRegular(staging)
        SQLiteDatabase.openDatabase(staging.path, null, baseFlags or SQLiteDatabase.OPEN_READWRITE, noDelete).use { db ->
            db.rawQuery("PRAGMA wal_checkpoint(TRUNCATE)", null).use { check(it.moveToFirst() && it.getInt(0) == 0) }
            db.rawQuery("PRAGMA journal_mode=DELETE", null).use { check(it.moveToFirst() && it.getString(0) == "delete") }
        }
        check(sidecars.none { exists(File(staging.path + it)) })
        check(inspectFile(staging, version, true) is Map<*, *>)
        RandomAccessFile(staging, "rw").use { it.fd.sync() }
        check(absent(file))
        Os.link(staging.path, file.path)
        syncDirectory(file.parentFile!!)
    }

    private fun syncDirectory(directory: File) {
        val fd = Os.open(directory.path, OsConstants.O_RDONLY, 0)
        try {
            check(OsConstants.S_ISDIR(Os.fstat(fd).st_mode))
            Os.fsync(fd)
        } finally { Os.close(fd) }
    }

    fun discard(context: Context, path: String, name: String) {
        val staging = stage(main(context, path), name)
        for (suffix in sidecars + "") File(staging.path + suffix).delete()
    }
}
