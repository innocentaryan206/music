package com.yaarokayaar.player

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.ActivityInfo
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.documentfile.provider.DocumentFile
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var assetLoader: WebViewAssetLoader
    private val selectedAudioMap = ConcurrentHashMap<String, Uri>()
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null

    companion object {
        private const val MEDIA_HOST = "appassets.androidplatform.net"
        private const val MEDIA_PATH_PREFIX = "/android-media/"
        private const val DEFAULT_APP_URL = "https://appassets.androidplatform.net/assets/index.html"
    }

    private val openMultipleMp3Launcher =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris: List<Uri> ->
            if (uris.isNotEmpty()) {
                dispatchSelectedUrisToPlayer(uris)
            }
        }

    private val openFolderTreeLauncher =
        registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { treeUri: Uri? ->
            if (treeUri != null) {
                try {
                    contentResolver.takePersistableUriPermission(
                        treeUri,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION
                    )
                } catch (_: SecurityException) {
                    // Some document providers do not grant persistable tree permissions
                }
                scanDocumentTreeAndDispatch(treeUri)
            }
        }

    private val webChromeFileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris: List<Uri> ->
            val callback = fileChooserCallback
            fileChooserCallback = null
            if (callback != null) {
                callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
            }
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE

        assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                allowFileAccess = true
                allowContentAccess = true
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            }
        }

        val jsBridge = YaaroAndroidBridge()
        webView.addJavascriptInterface(jsBridge, "YaaroAndroid")
        webView.addJavascriptInterface(jsBridge, "AndroidBridge")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val url = request.url
                if (url.host == MEDIA_HOST && url.path?.startsWith(MEDIA_PATH_PREFIX) == true) {
                    val token = url.path!!.removePrefix(MEDIA_PATH_PREFIX)
                    val targetUri = selectedAudioMap[token]
                    if (targetUri != null) {
                        return buildAudioStreamResponse(targetUri, request)
                    }
                }
                return assetLoader.shouldInterceptRequest(url)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = filePathCallback
                val acceptTypes = fileChooserParams.acceptTypes
                    .filter { it.isNotBlank() }
                    .ifEmpty { listOf("audio/mpeg", "audio/*") }
                    .toTypedArray()
                webChromeFileChooserLauncher.launch(acceptTypes)
                return true
            }
        }

        setContentView(webView)
        webView.loadUrl(DEFAULT_APP_URL)
    }

    override fun onDestroy() {
        ioExecutor.shutdown()
        webView.destroy()
        super.onDestroy()
    }

    inner class YaaroAndroidBridge {
        @JavascriptInterface
        fun openMp3Picker(mode: String? = "files") {
            runOnUiThread {
                if (mode.equals("folder", ignoreCase = true)) {
                    openFolderTreeLauncher.launch(null)
                } else {
                    openMultipleMp3Launcher.launch(arrayOf("audio/mpeg", "audio/mp3", "audio/*"))
                }
            }
        }

        @JavascriptInterface
        fun openMp3FolderPicker() {
            runOnUiThread {
                openFolderTreeLauncher.launch(null)
            }
        }

        @JavascriptInterface
        fun openFilePicker(mimeType: String? = "audio/mpeg") {
            runOnUiThread {
                val mime = mimeType?.takeIf { it.isNotBlank() } ?: "audio/mpeg"
                openMultipleMp3Launcher.launch(arrayOf(mime, "audio/*"))
            }
        }
    }

    private fun scanDocumentTreeAndDispatch(treeUri: Uri) {
        ioExecutor.execute {
            val collected = mutableListOf<Uri>()
            val root = DocumentFile.fromTreeUri(this, treeUri)
            if (root != null) {
                collectMp3Documents(root, collected)
            }
            if (collected.isNotEmpty()) {
                dispatchSelectedUrisToPlayer(collected)
            }
        }
    }

    private fun collectMp3Documents(dir: DocumentFile, out: MutableList<Uri>) {
        val children = dir.listFiles()
        for (child in children) {
            if (child.isDirectory) {
                collectMp3Documents(child, out)
            } else if (child.isFile) {
                val name = child.name?.lowercase() ?: ""
                val mime = child.type?.lowercase() ?: ""
                if (name.endsWith(".mp3") || mime == "audio/mpeg" || mime == "audio/mp3") {
                    out.add(child.uri)
                }
            }
        }
    }

    private fun dispatchSelectedUrisToPlayer(uris: List<Uri>) {
        ioExecutor.execute {
            val payload = JSONArray()
            for (uri in uris) {
                try {
                    contentResolver.takePersistableUriPermission(
                        uri,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION
                    )
                } catch (_: SecurityException) {
                    // Non-persistable URI permission still remains valid for active session
                }

                val token = UUID.randomUUID().toString()
                selectedAudioMap[token] = uri

                val meta = extractTrackMetadata(uri)
                val itemJson = JSONObject().apply {
                    put("uri", "https://$MEDIA_HOST$MEDIA_PATH_PREFIX$token")
                    put("path", uri.toString())
                    put("name", meta.fileName)
                    put("fileName", meta.fileName)
                    put("size", meta.fileSize)
                    put("mimeType", meta.mimeType)
                    if (!meta.title.isNullOrBlank()) put("title", meta.title)
                    if (!meta.artist.isNullOrBlank()) put("artist", meta.artist)
                    if (!meta.album.isNullOrBlank()) put("album", meta.album)
                    if (meta.durationSec > 0) put("duration", meta.durationSec)
                }
                payload.put(itemJson)
            }

            val jsonArg = JSONObject.quote(payload.toString())
            runOnUiThread {
                webView.evaluateJavascript(
                    "window.onAndroidMp3FilesSelected && window.onAndroidMp3FilesSelected($jsonArg);",
                    null
                )
            }
        }
    }

    private data class AudioFileMetadata(
        val fileName: String,
        val fileSize: Long,
        val mimeType: String,
        val title: String?,
        val artist: String?,
        val album: String?,
        val durationSec: Int
    )

    private fun extractTrackMetadata(uri: Uri): AudioFileMetadata {
        var fileName = "track.mp3"
        var fileSize = 0L
        contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (nameIdx >= 0) fileName = cursor.getString(nameIdx) ?: fileName
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) fileSize = cursor.getLong(sizeIdx)
            }
        }
        val mimeType = contentResolver.getType(uri) ?: "audio/mpeg"

        var title: String? = null
        var artist: String? = null
        var album: String? = null
        var durationSec = 0

        val retriever = MediaMetadataRetriever()
        try {
            retriever.setDataSource(this, uri)
            title = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE)
            artist = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST)
            album = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM)
            val durationMs = retriever
                .extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
                ?.toLongOrNull() ?: 0L
            durationSec = (durationMs / 1000L).toInt().coerceAtLeast(0)
        } catch (_: Exception) {
            // Fall back to filename metadata parsing on the web layer
        } finally {
            try {
                retriever.release()
            } catch (_: Exception) {
            }
        }

        return AudioFileMetadata(
            fileName = fileName,
            fileSize = fileSize,
            mimeType = mimeType,
            title = title,
            artist = artist,
            album = album,
            durationSec = durationSec
        )
    }

    private fun buildAudioStreamResponse(
        uri: Uri,
        request: WebResourceRequest
    ): WebResourceResponse {
        val mimeType = contentResolver.getType(uri) ?: "audio/mpeg"
        var totalSize = -1L
        contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst() && !c.isNull(0)) {
                totalSize = c.getLong(0)
            }
        }

        val rangeHeader = request.requestHeaders["Range"] ?: request.requestHeaders["range"]
        val headers = mutableMapOf(
            "Accept-Ranges" to "bytes",
            "Access-Control-Allow-Origin" to "*",
            "Cache-Control" to "no-store"
        )

        if (rangeHeader != null && rangeHeader.startsWith("bytes=") && totalSize > 0) {
            val rangeSpec = rangeHeader.removePrefix("bytes=").substringBefore(",")
            val parts = rangeSpec.split("-")
            val start = parts.getOrNull(0)?.toLongOrNull() ?: 0L
            val end = parts.getOrNull(1)?.toLongOrNull()?.coerceAtMost(totalSize - 1) ?: (totalSize - 1)
            val safeStart = start.coerceIn(0L, totalSize - 1)
            val length = (end - safeStart + 1).coerceAtLeast(1L)

            val rawStream = contentResolver.openInputStream(uri)
                ?: return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers, ByteArrayInputStream(ByteArray(0)))
            skipFully(rawStream, safeStart)
            val boundedStream = BoundedInputStream(rawStream, length)

            headers["Content-Range"] = "bytes $safeStart-$end/$totalSize"
            headers["Content-Length"] = length.toString()

            return WebResourceResponse(mimeType, null, 206, "Partial Content", headers, boundedStream)
        }

        val stream = contentResolver.openInputStream(uri)
            ?: return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers, ByteArrayInputStream(ByteArray(0)))
        if (totalSize > 0) {
            headers["Content-Length"] = totalSize.toString()
        }
        return WebResourceResponse(mimeType, null, 200, "OK", headers, stream)
    }

    private fun skipFully(stream: InputStream, bytesToSkip: Long) {
        var remaining = bytesToSkip
        val skipBuf = ByteArray(8192)
        while (remaining > 0) {
            val skipped = stream.skip(remaining)
            if (skipped > 0) {
                remaining -= skipped
            } else {
                val read = stream.read(skipBuf, 0, minOf(skipBuf.size.toLong(), remaining).toInt())
                if (read < 0) break
                remaining -= read
            }
        }
    }

    private class BoundedInputStream(
        private val delegate: InputStream,
        private var remaining: Long
    ) : InputStream() {
        override fun read(): Int {
            if (remaining <= 0) return -1
            val b = delegate.read()
            if (b >= 0) remaining -= 1
            return b
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (remaining <= 0) return -1
            val toRead = minOf(len.toLong(), remaining).toInt()
            val count = delegate.read(b, off, toRead)
            if (count > 0) remaining -= count
            return count
        }

        override fun close() {
            delegate.close()
        }
    }
}
