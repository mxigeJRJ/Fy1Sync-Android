package cn.fy1ng.fy1sync

import android.content.Context
import android.os.Build
import android.util.Log
import java.io.File
import java.net.ServerSocket
import java.util.Collections
import java.util.concurrent.atomic.AtomicReference

data class BackendStartResult(
    val ready: Boolean,
    val port: Int,
    val errorSummary: String?,
    val logs: String
)

/**
 * Unpacks bundled frontend + Node backend assets into app filesDir and boots the
 * bundled Node 22+ runtime (`libnode_bin.so` inside nativeLibraryDir).
 */
object NodeRuntimeBridge {

    private const val TAG = "Fy1SyncNode"
    private val processRef = AtomicReference<Process?>(null)
    private val logLines = Collections.synchronizedList(ArrayList<String>(128))

    private fun appendLog(line: String) {
        Log.i(TAG, line)
        synchronized(logLines) {
            if (logLines.size >= 120) {
                logLines.removeAt(0)
            }
            logLines.add(line)
        }
    }

    fun recentLogs(): String = synchronized(logLines) {
        if (logLines.isEmpty()) "(无标准输出日志)" else logLines.joinToString("\n")
    }

    fun ensureBackendStarted(context: Context, nativeBridgeUrl: String): BackendStartResult {
        synchronized(logLines) { logLines.clear() }
        val port = findFreePort()
        val appRoot = File(context.filesDir, "fy1sync-runtime")
        val backendDir = File(appRoot, "mobile-backend")
        val clientDir = File(appRoot, "client")
        val dataDir = File(context.filesDir, "fy1sync-data")
        backendDir.mkdirs()
        clientDir.mkdirs()
        dataDir.mkdirs()

        runCatching {
            ensureAssetsUnpacked(context, appRoot, backendDir, clientDir)
        }.onFailure { err ->
            val msg = "解压内置前端或后端资源失败: ${err.javaClass.simpleName}: ${err.message}"
            appendLog(msg)
            return BackendStartResult(false, port, msg, buildDiagnostics(context, backendDir, clientDir))
        }

        val nativeLibDir = File(context.applicationInfo.nativeLibraryDir)
        val nodeBin = File(nativeLibDir, "libnode_bin.so")
        val serverScript = File(backendDir, "server.cjs")
        val ffmpegBin = File(nativeLibDir, "libffmpeg.so")
        val ffprobeBin = File(nativeLibDir, "libffprobe.so")

        if (!nodeBin.exists()) {
            val msg = "未找到内嵌 Node 运行时: ${nodeBin.absolutePath}"
            appendLog(msg)
            return BackendStartResult(false, port, msg, buildDiagnostics(context, backendDir, clientDir))
        }
        if (!serverScript.exists()) {
            val msg = "未找到后端入口脚本: ${serverScript.absolutePath}"
            appendLog(msg)
            return BackendStartResult(false, port, msg, buildDiagnostics(context, backendDir, clientDir))
        }

        val certPem = File(backendDir, "cert.pem")
        val serverScriptPath = runCatching { serverScript.canonicalPath }.getOrDefault(serverScript.absolutePath)
        val pb = ProcessBuilder(nodeBin.absolutePath, "--use-bundled-ca", serverScriptPath)
        pb.directory(backendDir)
        pb.redirectErrorStream(true)
        pb.environment().apply {
            put("FY1SYNC_AUTOSTART", "1")
            put("FY1SYNC_MOBILE_HOST", "127.0.0.1")
            put("FY1SYNC_MOBILE_PORT", port.toString())
            put("FY1SYNC_DATA_DIR", dataDir.absolutePath)
            put("FY1SYNC_CLIENT_DIR", clientDir.absolutePath)
            put("FY1SYNC_NATIVE_BRIDGE_URL", nativeBridgeUrl)
            put("LD_LIBRARY_PATH", nativeLibDir.absolutePath)
            put("TMPDIR", context.cacheDir.absolutePath)
            put("HOME", dataDir.absolutePath)
            if (certPem.exists()) put("SSL_CERT_FILE", certPem.absolutePath)
            if (ffmpegBin.exists()) put("STREAM_SYNC_FFMPEG", ffmpegBin.absolutePath)
            if (ffprobeBin.exists()) put("STREAM_SYNC_FFPROBE", ffprobeBin.absolutePath)
        }

        val prev = processRef.getAndSet(null)
        prev?.destroy()

        val proc = try {
            pb.start()
        } catch (err: Throwable) {
            val msg = "启动 Node 进程失败: ${err.javaClass.simpleName}: ${err.message}"
            appendLog(msg)
            return BackendStartResult(false, port, msg, buildDiagnostics(context, backendDir, clientDir))
        }
        processRef.set(proc)
        Thread({
            runCatching {
                proc.inputStream.bufferedReader().forEachLine { line ->
                    appendLog(line)
                }
            }
        }, "Fy1Sync-NodeLog").start()

        val failure = waitForServerReady(port)
        if (failure != null) {
            return BackendStartResult(false, port, failure, buildDiagnostics(context, backendDir, clientDir))
        }
        return BackendStartResult(true, port, null, recentLogs())
    }

    private fun ensureAssetsUnpacked(
        context: Context,
        appRoot: File,
        backendDir: File,
        clientDir: File
    ) {
        val pkgInfo = context.packageManager.getPackageInfo(context.packageName, 0)
        val versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) pkgInfo.longVersionCode else pkgInfo.versionCode.toLong()
        val stampValue = "$versionCode:${pkgInfo.lastUpdateTime}"
        val stampFile = File(appRoot, ".unpack-stamp")
        val serverFile = File(backendDir, "server.cjs")
        val indexFile = File(clientDir, "index.html")

        if (stampFile.exists() && stampFile.readText().trim() == stampValue && serverFile.exists() && indexFile.exists()) {
            return
        }

        backendDir.deleteRecursively()
        clientDir.deleteRecursively()
        backendDir.mkdirs()
        clientDir.mkdirs()
        unpackAssets(context, "mobile-backend", backendDir)
        unpackAssets(context, "client", clientDir)
        File(backendDir, "team-logos").mkdirs()
        stampFile.writeText(stampValue)
    }

    private fun buildDiagnostics(context: Context, backendDir: File, clientDir: File): String {
        val nativeLibDir = File(context.applicationInfo.nativeLibraryDir)
        val libs = nativeLibDir.listFiles()
            ?.sortedBy { it.name }
            ?.joinToString("\n") { "  ${it.name} (${it.length()} bytes, exec=${it.canExecute()})" }
            ?: "  (目录不可读或为空)"
        val backendFiles = backendDir.listFiles()?.joinToString(", ") { it.name } ?: "(空)"
        val clientCount = clientDir.walkTopDown().count { it.isFile }
        return buildString {
            appendLine("ABI: ${Build.SUPPORTED_ABIS.joinToString(", ")}")
            appendLine("SDK: ${Build.VERSION.SDK_INT}")
            appendLine("nativeLibraryDir: ${nativeLibDir.absolutePath}")
            appendLine(libs)
            appendLine("backend files: $backendFiles")
            appendLine("client file count: $clientCount")
            appendLine("--- Node 输出 ---")
            append(recentLogs())
        }
    }

    private fun findFreePort(): Int {
        ServerSocket(0).use { return it.localPort }
    }

    private fun unpackAssets(context: Context, assetPath: String, targetDir: File) {
        val list = runCatching { context.assets.list(assetPath) }.getOrNull() ?: return
        if (list.isEmpty()) {
            runCatching {
                context.assets.open(assetPath).use { input ->
                    targetDir.parentFile?.mkdirs()
                    targetDir.outputStream().use { output -> input.copyTo(output) }
                }
            }
            return
        }
        targetDir.mkdirs()
        for (name in list) {
            val childAsset = "$assetPath/$name"
            val childTarget = File(targetDir, name)
            val sub = runCatching { context.assets.list(childAsset) }.getOrNull()
            if (sub != null && sub.isNotEmpty()) {
                unpackAssets(context, childAsset, childTarget)
            } else {
                runCatching {
                    context.assets.open(childAsset).use { input ->
                        childTarget.outputStream().use { output -> input.copyTo(output) }
                    }
                }
            }
        }
    }

    private fun waitForServerReady(port: Int): String? {
        val deadline = System.currentTimeMillis() + 25_000
        while (System.currentTimeMillis() < deadline) {
            val proc = processRef.get()
            if (proc != null && !proc.isAlive) {
                Thread.sleep(150)
                val code = proc.exitValue()
                val msg = "Node 后端提前退出 (exit=$code)"
                appendLog(msg)
                return msg
            }
            val connected = runCatching {
                java.net.Socket("127.0.0.1", port).use { true }
            }.getOrDefault(false)
            if (connected) return null
            Thread.sleep(100)
        }
        val msg = "等待 Node 后端监听 127.0.0.1:$port 超时 (25s)"
        appendLog(msg)
        return msg
    }
}
