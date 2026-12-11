package expo.modules.jingluonative

import android.content.ContentResolver
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.MediaStore

/** SAF document-tree & MediaStore image library access; defer per-item descriptor opens until selection. */
internal object AttachmentFolderAccess {
    private const val STORE = "attachment-library"
    private const val TREE_KEY = "tree"
    private val images = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
    private val readFlag = Intent.FLAG_GRANT_READ_URI_PERMISSION
    private val sessionLock = Any()

    @Volatile
    private var sessionTreeUri: Uri? = null

    fun current(context: Context): Uri? {
        val key = context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getString(TREE_KEY, null)
        val persisted = context.contentResolver.persistedUriPermissions.firstOrNull {
            it.isReadPermission && it.uri.toString() == key
        }?.uri
        return persisted ?: synchronized(sessionLock) { sessionTreeUri }
    }

    @Synchronized
    fun remember(context: Context, uri: Uri) {
        val resolver = context.contentResolver
        val previous = current(context)
        val persisted = try {
            resolver.takePersistableUriPermission(uri, readFlag)
            true
        } catch (_: SecurityException) {
            false
        }
        synchronized(sessionLock) { sessionTreeUri = uri }
        val editor = context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
        if (persisted) {
            check(editor.putString(TREE_KEY, uri.toString()).commit())
            if (previous != null && previous != uri) {
                runCatching { resolver.releasePersistableUriPermission(previous, readFlag) }
            }
        } else {
            editor.remove(TREE_KEY).commit()
        }
    }

    fun itemUri(context: Context, kind: String, id: String): Uri = when (kind) {
        "photos" -> ContentUris.withAppendedId(images, id.toLong())
        "files" -> DocumentsContract.buildDocumentUriUsingTree(checkNotNull(current(context)), id)
        else -> error("Unknown attachment library")
    }

    fun list(context: Context, kind: String, offset: Int, limit: Int, parentId: String?): List<Map<String, Any>> {
        require(offset >= 0 && limit in 1..100)
        val isPhotos = kind == "photos"
        val uri: Uri
        val columns: Array<String>
        val order: String?
        if (isPhotos) {
            uri = images
            columns = arrayOf(MediaStore.Images.Media._ID, MediaStore.Images.Media.DISPLAY_NAME, MediaStore.Images.Media.MIME_TYPE, MediaStore.Images.Media.SIZE)
            order = "${MediaStore.Images.Media.DATE_ADDED} DESC, ${MediaStore.Images.Media._ID} DESC"
        } else {
            require(kind == "files")
            val tree = checkNotNull(current(context))
            uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId ?: DocumentsContract.getTreeDocumentId(tree))
            columns = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE)
            order = null
        }
        val resolver = context.contentResolver
        val cursor = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val args = Bundle().apply {
                putInt(ContentResolver.QUERY_ARG_LIMIT, limit)
                putInt(ContentResolver.QUERY_ARG_OFFSET, offset)
                if (order != null) putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER, order)
            }
            checkNotNull(resolver.query(uri, columns, args, null))
        } else {
            checkNotNull(resolver.query(uri, columns, null, null, order))
        }
        return cursor.use {
            val entries = ArrayList<Map<String, Any>>(limit)
            val offsetHonored = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                it.extras?.getStringArray(ContentResolver.EXTRA_HONORED_ARGS)?.contains(ContentResolver.QUERY_ARG_OFFSET) == true
            val positioned = if (offset == 0 || offsetHonored) it.moveToFirst() else it.moveToPosition(offset)
            if (positioned) {
                do {
                    val mimeType = it.getString(2) ?: "application/octet-stream"
                    val rawSize = if (it.isNull(3)) -1L else it.getLong(3)
                    entries.add(mapOf(
                        "id" to it.getString(0),
                        "name" to (it.getString(1) ?: "FILE"),
                        "mimeType" to mimeType,
                        "size" to rawSize.coerceAtLeast(0L).toDouble(),
                        "kind" to if (mimeType == DocumentsContract.Document.MIME_TYPE_DIR) "directory" else "file",
                    ))
                } while (entries.size < limit && it.moveToNext())
            }
            entries
        }
    }
}
