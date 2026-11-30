package cn.fy1ng.fy1sync

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.Executors

/**
 * Lightweight local loopback HTTP bridge invoked by the embedded Node backend
 * (`FY1SYNC_NATIVE_BRIDGE_URL`) for Android OS capabilities:
 * - `/login/open` -> EmbeddedLoginActivity
 * - `/open-external` -> Chrome Custom Tabs
 * - `/notify` -> Android NotificationManager
 * - `/pip/open` -> System Picture-in-Picture trigger
 * - `/youtube/resolve` -> Optional NewPipeExtractor pure-JVM resolver
 */
class NativeBridgeServer(
    private val activity: MainActivity,
    private val backendPortProvider: () -> Int
) {
    private var serverSocket: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool()
    @Volatile
    private var running = false

    fun start(): Int {
        val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        serverSocket = socket
        running = true
        pool.execute {
            while (running) {
                runCatching {
                    val client = socket.accept()
                    pool.execute { handleClient(client) }
                }
            }
        }
        return socket.localPort
    }

    fun stop() {
        running = false
        runCatching { serverSocket?.close() }
        pool.shutdownNow()
    }

    private fun handleClient(client: Socket) {
        client.use { sock ->
            val reader = BufferedReader(InputStreamReader(sock.getInputStream()))
            val requestLine = reader.readLine() ?: return
            val parts = requestLine.split(" ")
            if (parts.size < 2) return
            val path = parts[1]

            var contentLength = 0
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
                if (line.startsWith("Content-Length:", ignoreCase = true)) {
                    contentLength = line.substringAfter(":").trim().toIntOrNull() ?: 0
                }
            }
            val bodyChars = CharArray(contentLength)
            var read = 0
            while (read < contentLength) {
                val count = reader.read(bodyChars, read, contentLength - read)
                if (count <= 0) break
                read += count
            }
            val bodyJson = runCatching { JSONObject(String(bodyChars, 0, read)) }.getOrElse { JSONObject() }

            var status = "200 OK"
            var responseBody = """{"ok":true}"""

            when (path) {
                "/login/open" -> {
                    val intent = Intent(activity, EmbeddedLoginActivity::class.java).apply {
                        putExtra(EmbeddedLoginActivity.EXTRA_ID, bodyJson.optString("id"))
                        putExtra(EmbeddedLoginActivity.EXTRA_PLATFORM, bodyJson.optString("platform", "douyu"))
                        putExtra(EmbeddedLoginActivity.EXTRA_BACKEND_PORT, backendPortProvider())
                    }
                    activity.runOnUiThread { activity.startActivity(intent) }
                }
                "/open-external" -> {
                    val url = bodyJson.optString("url")
                    if (url.startsWith("https://") || url.startsWith("http://")) {
                        activity.runOnUiThread {
                            CustomTabsIntent.Builder().build().launchUrl(activity, Uri.parse(url))
                        }
                    }
                }
                "/notify" -> {
                    val title = bodyJson.optString("title", "Fy1Sync")
                    val body = bodyJson.optString("body", "")
                    val mgr = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    val notif = NotificationCompat.Builder(activity, PlaybackForegroundService.CHANNEL_ID)
                        .setContentTitle(title)
                        .setContentText(body)
                        .setSmallIcon(android.R.drawable.ic_dialog_info)
                        .setAutoCancel(true)
                        .build()
                    mgr.notify((System.currentTimeMillis() % 100000).toInt(), notif)
                }
                "/youtube/resolve" -> {
                    val targetUrl = bodyJson.optString("url")
                    val adaptive = bodyJson.optBoolean("adaptive", false)
                    val (code, body) = YouTubeNativeResolver.resolve(targetUrl, adaptive)
                    status = when (code) {
                        200 -> "200 OK"
                        400 -> "400 Bad Request"
                        403 -> "403 Forbidden"
                        404 -> "404 Not Found"
                        422 -> "422 Unprocessable Entity"
                        else -> "502 Bad Gateway"
                    }
                    responseBody = body
                }
            }

            val out = sock.getOutputStream()
            val payload = responseBody.toByteArray(Charsets.UTF_8)
            val headers = "HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n"
            out.write(headers.toByteArray(Charsets.UTF_8))
            out.write(payload)
            out.flush()
        }
    }
}
