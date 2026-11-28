package cn.fy1ng.fy1sync

import android.content.Context
import android.util.Log
import java.io.File
import java.net.ServerSocket
import java.util.concurrent.atomic.AtomicReference

/**
 * Unpacks bundled frontend + Node backend assets into app filesDir and boots the
 * bundled Node 22+ runtime (`libnode_bin.so` inside nativeLibraryDir).
 */
object NodeRuntimeBridge {

    private const val TAG = "Fy1SyncNode"
    private val processRef = AtomicReference<Process?>(null)

    fun ensureBackendStarted(context: Context, nativeBridgeUrl: String): Int {
        val port = findFreePort()
        val appRoot = File(context.filesDir, "fy1sync-runtime")
        val backendDir = File(appRoot, "mobile-backend")
        val clientDir = File(appRoot, "client")
        val dataDir = File(context.filesDir, "fy1sync-data")
        backendDir.mkdirs()
        clientDir.mkdirs()
        dataDir.mkdirs()

        unpackAssets(context, "mobile-backend", backendDir)
        unpackAssets(context, "client", clientDir)

        val nativeLibDir = File(context.applicationInfo.nativeLibraryDir)
        val nodeBin = File(nativeLibDir, "libnode_bin.so")
        val serverScript = File(backendDir, "server.cjs").absolutePath
        val ffmpegBin = File(nativeLibDir, "libffmpeg.so")
        val ffprobeBin = File(nativeLibDir, "libffprobe.so")

        if (!nodeBin.exists()) {
            Log.e(TAG, "Missing bundled Node binary at ${nodeBin.absolutePath}")
            return port
        }

        val certPem = File(backendDir, "cert.pem")
        val pb = ProcessBuilder(nodeBin.absolutePath, "--use-bundled-ca", serverScript)
        pb.directory(backendDir)
        pb.redirectErrorStream(true)
        pb.environment().apply {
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

        val proc = pb.start()
        processRef.set(proc)
        Thread({
            runCatching {
                proc.inputStream.bufferedReader().forEachLine { line ->
                    Log.i(TAG, line)
                }
            }
        }, "Fy1Sync-NodeLog").start()

        waitForServerReady(port)
        return port
    }

    private fun findFreePort(): Int {
        ServerSocket(0).use { return it.localPort }
    }

    private fun unpackAssets(context: Context, assetPath: String, targetDir: File) {
        val list = runCatching { context.assets.list(assetPath) }.getOrNull() ?: return
        if (list.isEmpty()) {
            targetDir.parentFile?.mkdirs()
            context.assets.open(assetPath).use { input ->
                targetDir.outputStream().use { output -> input.copyTo(output) }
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
                context.assets.open(childAsset).use { input ->
                    childTarget.outputStream().use { output -> input.copyTo(output) }
                }
            }
        }
    }

    private fun waitForServerReady(port: Int) {
        val deadline = System.currentTimeMillis() + 12_000
        while (System.currentTimeMillis() < deadline) {
            val proc = processRef.get()
            if (proc != null && !proc.isAlive) {
                Log.e(TAG, "Node backend exited early with code=${proc.exitValue()}")
                return
            }
            val connected = runCatching {
                java.net.Socket("127.0.0.1", port).use { true }
            }.getOrDefault(false)
            if (connected) return
            Thread.sleep(100)
        }
        Log.w(TAG, "Timed out waiting for Node backend on port $port")
    }
}
