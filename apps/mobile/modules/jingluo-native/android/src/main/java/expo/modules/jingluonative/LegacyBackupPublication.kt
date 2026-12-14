package expo.modules.jingluonative

import android.content.Context
import android.database.Cursor
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.io.RandomAccessFile

/** Private staging and atomic, no-replace publication. Never creates or mutates an absent live path. */
internal object LegacyBackupPublication {
    private const val receipt = "legacy_backup_recovery_v1"
    private val stageName = Regex("\\.jingluo-restore-[a-zA-Z0-9-]+\\.db")
    private val digest = Regex("[0-9a-f]{64}")
    private val sidecars = listOf("-wal", "-shm", "-journal")
    private val noDelete = DatabaseErrorHandler { _ -> }
    private const val baseFlags = SQLiteDatabase.NO_LOCALIZED_COLLATORS

    /**
     * Resolve and validate `jingluo-main.db` inside the app sandbox using canonical path equivalence.
     * Supports HarmonyOS NEXT containers, Huawei App Twin (`/data/user/128/...`), and ROM `/data/user/0`
     * symlink aliases where `context.filesDir.path` and `context.filesDir.canonicalPath` differ as raw strings.
     */
    private fun main(context: Context, path: String): File {
        val candidate = File(path)
        require(candidate.isAbsolute && candidate.name == "jingluo-main.db")
        val canonicalFilesDir = context.filesDir.canonicalFile
        val canonicalSandboxPrefix = canonicalFilesDir.path + File.separator
        val expectedCanonical = File(File(canonicalFilesDir, "SQLite"), "jingluo-main.db").canonicalPath
        val actualCanonical = candidate.canonicalPath
        require(actualCanonical == expectedCanonical && actualCanonical.startsWith(canonicalSandboxPrefix))
        val parent = candidate.parentFile ?: throw IllegalArgumentException("Missing parent directory for main database")
        if (exists(parent)) {
            check(parent.canonicalPath.startsWith(canonicalSandboxPrefix))
        }
        return File(expectedCanonical)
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
        val lstat = Os.lstat(file.path)
        val effective = if (OsConstants.S_ISLNK(lstat.st_mode)) Os.stat(file.path) else lstat
        check(OsConstants.S_ISREG(effective.st_mode))
    }

    private fun hasNonEmptyWalWithoutShm(file: File): Boolean {
        val wal = File(file.path + "-wal")
        val shm = File(file.path + "-shm")
        return exists(wal) && wal.length() > 0L && !exists(shm)
    }

    /**
     * If Huawei PowerGenie / Phone Clone left a non-empty `-wal` without `-shm`, `OPEN_READONLY` on some
     * Android/HarmonyOS SQLite builds either fails to map `-shm` or cannot see uncheckpointed WAL frames.
     * Safely replay & passive-checkpoint on the verified existing file (without `CREATE_IF_NECESSARY`).
     */
    internal fun checkpointOrphanWalIfPresent(file: File) {
        if (!exists(file) || !hasNonEmptyWalWithoutShm(file)) return
        runCatching {
            SQLiteDatabase.openDatabase(file.path, null, baseFlags or SQLiteDatabase.OPEN_READWRITE, noDelete).use { db ->
                db.rawQuery("PRAGMA wal_checkpoint(PASSIVE)", null).use { it.moveToFirst() }
            }
        }
    }

    fun inspect(context: Context, path: String, version: Int): Any {
        val file = main(context, path)
        if (absent(file)) return "absent"
        checkRegular(file)
        checkpointOrphanWalIfPresent(file)
        return try {
            inspectFile(file, version, false)
        } catch (error: SQLiteException) {
            if (File(file.path + "-wal").let { exists(it) && it.length() > 0L }) {
                runCatching {
                    SQLiteDatabase.openDatabase(file.path, null, baseFlags or SQLiteDatabase.OPEN_READWRITE, noDelete).use { db ->
                        db.rawQuery("PRAGMA wal_checkpoint(PASSIVE)", null).use { it.moveToFirst() }
                    }
                }
                inspectFile(file, version, false)
            } else {
                throw error
            }
        }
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
        try {
            Os.link(staging.path, file.path)
        } catch (error: ErrnoException) {
            val linkUnsupported =
                error.errno == OsConstants.EPERM ||
                    error.errno == OsConstants.EACCES ||
                    error.errno == OsConstants.EOPNOTSUPP ||
                    error.errno == OsConstants.EXDEV
            if (!linkUnsupported) throw error
            // Never overwrite a racing live database: only fall back to atomic same-dir rename when target is still absent.
            check(absent(file))
            check(staging.renameTo(file))
        }
        syncDirectory(file.parentFile!!)
    }

    private fun syncDirectory(directory: File) {
        val fd = try {
            Os.open(directory.path, OsConstants.O_RDONLY, 0)
        } catch (error: ErrnoException) {
            if (
                error.errno == OsConstants.EACCES ||
                error.errno == OsConstants.EPERM ||
                error.errno == OsConstants.EINVAL ||
                error.errno == OsConstants.EOPNOTSUPP
            ) {
                return
            }
            throw error
        }
        try {
            check(OsConstants.S_ISDIR(Os.fstat(fd).st_mode))
            try {
                Os.fsync(fd)
            } catch (error: ErrnoException) {
                if (
                    error.errno != OsConstants.EINVAL &&
                    error.errno != OsConstants.EACCES &&
                    error.errno != OsConstants.EPERM &&
                    error.errno != OsConstants.EOPNOTSUPP &&
                    error.errno != OsConstants.EROFS
                ) {
                    throw error
                }
            }
        } finally { Os.close(fd) }
    }

    fun discard(context: Context, path: String, name: String) {
        val staging = stage(main(context, path), name)
        for (suffix in sidecars + "") File(staging.path + suffix).delete()
    }
}
