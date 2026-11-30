package cn.fy1ng.fy1sync

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.schabi.newpipe.extractor.MediaFormat
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.downloader.Downloader
import org.schabi.newpipe.extractor.downloader.Request as NpRequest
import org.schabi.newpipe.extractor.downloader.Response as NpResponse
import org.schabi.newpipe.extractor.exceptions.AgeRestrictedContentException
import org.schabi.newpipe.extractor.exceptions.ContentNotAvailableException
import org.schabi.newpipe.extractor.exceptions.GeographicRestrictionException
import org.schabi.newpipe.extractor.exceptions.PaidContentException
import org.schabi.newpipe.extractor.exceptions.PrivateContentException
import org.schabi.newpipe.extractor.exceptions.ReCaptchaException
import org.schabi.newpipe.extractor.stream.StreamInfo
import org.schabi.newpipe.extractor.stream.StreamType
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * Pure-JVM YouTube live stream extractor backed by NewPipeExtractor + OkHttp.
 * Emits the exact metadata/formats structure expected by `server/platforms/youtube.ts`.
 */
object YouTubeNativeResolver {

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
    }

    @Volatile
    private var initialized = false

    private fun ensureInitialized() {
        if (initialized) return
        synchronized(this) {
            if (!initialized) {
                NewPipe.init(OkHttpDownloader(client))
                initialized = true
            }
        }
    }

    fun resolve(url: String, adaptive: Boolean): Pair<Int, String> {
        if (url.isBlank()) {
            return 400 to errorJson("Missing YouTube URL")
        }
        return try {
            ensureInitialized()
            val watchUrl = resolveLiveWatchUrl(url)
                ?: return 422 to errorJson("Video is not live")
            val info = StreamInfo.getInfo(ServiceList.YouTube, watchUrl)
            val isLive = info.streamType == StreamType.LIVE_STREAM
                || info.streamType == StreamType.AUDIO_LIVE_STREAM
            val hlsUrl = info.hlsUrl
            if (!isLive && hlsUrl.isNullOrBlank()) {
                return 422 to errorJson("Video is not live")
            }

            val formats = JSONArray()
            if (!hlsUrl.isNullOrBlank()) {
                appendHlsFormats(hlsUrl, formats)
            }
            if (adaptive) {
                appendAdaptiveFormats(info, formats)
            }

            val payload = JSONObject().apply {
                put("id", info.id ?: "")
                extractChannelId(info.uploaderUrl)?.let { put("channel_id", it) }
                put("is_live", true)
                put("live_status", "is_live")
                put("formats", formats)
            }
            200 to payload.toString()
        } catch (err: Throwable) {
            mapExtractorFailure(err)
        }
    }

    private fun resolveLiveWatchUrl(rawUrl: String): String? {
        val watchMatch = Regex("[?&]v=([a-zA-Z0-9_-]{11})").find(rawUrl)?.groupValues?.getOrNull(1)
            ?: Regex("/live/([a-zA-Z0-9_-]{11})").find(rawUrl)?.groupValues?.getOrNull(1)
            ?: Regex("youtu\\.be/([a-zA-Z0-9_-]{11})").find(rawUrl)?.groupValues?.getOrNull(1)
        if (watchMatch != null) {
            return "https://www.youtube.com/watch?v=$watchMatch"
        }
        val req = Request.Builder()
            .url(rawUrl)
            .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
            .header("Accept-Language", "en-US,en;q=0.9")
            .build()
        return client.newCall(req).execute().use { resp ->
            val finalUrl = resp.request.url.toString()
            val redirectedId = Regex("[?&]v=([a-zA-Z0-9_-]{11})").find(finalUrl)?.groupValues?.getOrNull(1)
            if (redirectedId != null) {
                return@use "https://www.youtube.com/watch?v=$redirectedId"
            }
            val html = resp.body?.string() ?: return@use null
            val canonicalId = Regex("""<link\s+rel="canonical"\s+href="https://www\.youtube\.com/watch\?v=([a-zA-Z0-9_-]{11})"""")
                .find(html)?.groupValues?.getOrNull(1)
                ?: Regex(""""canonicalBaseUrl"\s*:\s*"/watch\?v=([a-zA-Z0-9_-]{11})"""")
                    .find(html)?.groupValues?.getOrNull(1)
                ?: Regex(""""liveStreamabilityRenderer"\s*:\s*\{[^}]*"videoId"\s*:\s*"([a-zA-Z0-9_-]{11})"""")
                    .find(html)?.groupValues?.getOrNull(1)
            canonicalId?.let { "https://www.youtube.com/watch?v=$it" }
        }
    }

    private fun extractChannelId(uploaderUrl: String?): String? {
        if (uploaderUrl.isNullOrBlank()) return null
        val match = Regex("/channel/(UC[A-Za-z0-9_-]{22})").find(uploaderUrl)
        return match?.groupValues?.getOrNull(1)
    }

    private fun appendHlsFormats(masterUrl: String, out: JSONArray) {
        val manifestBody = fetchText(masterUrl)
        if (manifestBody != null && manifestBody.contains("#EXT-X-STREAM-INF")) {
            val baseHttpUrl = masterUrl.toHttpUrlOrNull()
            val lines = manifestBody.lines().map { it.trim() }

            // Collect separated HLS audio tracks first if referenced via AUDIO group.
            val audioUriByGroup = mutableMapOf<String, String>()
            for (line in lines) {
                if (!line.startsWith("#EXT-X-MEDIA:")) continue
                if (!line.contains("TYPE=AUDIO")) continue
                val group = attrValue(line, "GROUP-ID") ?: continue
                val uri = attrValue(line, "URI") ?: continue
                val resolved = baseHttpUrl?.resolve(uri)?.toString() ?: uri
                if (!audioUriByGroup.containsKey(group)) {
                    audioUriByGroup[group] = resolved
                    out.put(JSONObject().apply {
                        put("format_id", "hls_audio_$group")
                        put("url", resolved)
                        put("protocol", "m3u8")
                        put("height", 0)
                        put("fps", 0)
                        put("tbr", 128)
                        put("vcodec", "none")
                        put("acodec", "mp4a.40.2")
                    })
                }
            }

            var index = 0
            var i = 0
            while (i < lines.size) {
                val line = lines[i]
                if (line.startsWith("#EXT-X-STREAM-INF:")) {
                    var j = i + 1
                    while (j < lines.size && (lines[j].isEmpty() || lines[j].startsWith("#"))) j++
                    if (j < lines.size) {
                        val variantRaw = lines[j]
                        val variantUrl = baseHttpUrl?.resolve(variantRaw)?.toString() ?: variantRaw
                        val res = attrValue(line, "RESOLUTION")
                        val height = res?.substringAfter('x')?.toIntOrNull() ?: 0
                        val fps = attrValue(line, "FRAME-RATE")?.toDoubleOrNull()?.toInt() ?: 30
                        val bandwidth = attrValue(line, "BANDWIDTH")?.toDoubleOrNull() ?: 0.0
                        val codecs = attrValue(line, "CODECS") ?: ""
                        val audioGroup = attrValue(line, "AUDIO")

                        val vcodec = pickVideoCodec(codecs)
                        val acodec = if (!audioGroup.isNullOrBlank() && audioUriByGroup.containsKey(audioGroup)) {
                            "none"
                        } else {
                            pickAudioCodec(codecs)
                        }
                        val itagMatch = Regex("/itag/(\\d+)").find(variantUrl)?.groupValues?.getOrNull(1)
                        val fmtId = itagMatch ?: "hls_${height}p${fps}_${++index}"

                        if (height > 0) {
                            out.put(JSONObject().apply {
                                put("format_id", fmtId)
                                put("url", variantUrl)
                                put("protocol", "m3u8")
                                put("height", height)
                                put("fps", fps)
                                put("tbr", if (bandwidth > 0) bandwidth / 1000.0 else height * 3)
                                put("vcodec", vcodec)
                                put("acodec", acodec)
                            })
                        }
                    }
                }
                i++
            }
        }

        if (out.length() == 0) {
            out.put(JSONObject().apply {
                put("format_id", "96")
                put("url", masterUrl)
                put("protocol", "m3u8")
                put("height", 1080)
                put("fps", 30)
                put("tbr", 4500)
                put("vcodec", "avc1.64002a")
                put("acodec", "mp4a.40.2")
            })
        }
    }

    private fun appendAdaptiveFormats(info: StreamInfo, out: JSONArray) {
        for (audio in info.audioStreams) {
            if (!audio.isUrl) continue
            val contentUrl = audio.content
            if (!contentUrl.contains("googlevideo.com/videoplayback")) continue
            val suffix = formatExt(audio.format, fallback = "m4a")
            val codec = audio.codec ?: "mp4a.40.2"
            out.put(JSONObject().apply {
                put("format_id", if (audio.itag > 0) audio.itag.toString() else audio.id)
                put("url", contentUrl)
                put("protocol", "https")
                put("height", 0)
                put("fps", 0)
                put("tbr", (audio.bitrate.takeIf { it > 0 } ?: 128000) / 1000.0)
                put("vcodec", "none")
                put("acodec", codec)
                put("ext", suffix)
            })
        }
        for (video in info.videoOnlyStreams) {
            if (!video.isUrl || video.height <= 0) continue
            val contentUrl = video.content
            if (!contentUrl.contains("googlevideo.com/videoplayback")) continue
            val suffix = formatExt(video.format, fallback = "webm")
            val codec = video.codec ?: if (suffix == "mp4") "av01.0.08M.08" else "vp09.00.40.08"
            out.put(JSONObject().apply {
                put("format_id", if (video.itag > 0) video.itag.toString() else video.id)
                put("url", contentUrl)
                put("protocol", "https")
                put("height", video.height)
                put("fps", video.fps.takeIf { it > 0 } ?: 30)
                put("tbr", (video.bitrate.takeIf { it > 0 } ?: video.height * 3000) / 1000.0)
                put("vcodec", codec)
                put("acodec", "none")
                put("ext", suffix)
            })
        }
    }

    private fun formatExt(format: MediaFormat?, fallback: String): String {
        val raw = format?.suffix?.lowercase() ?: return fallback
        return when (raw) {
            "m4a", "mp4" -> raw
            "webm" -> "webm"
            else -> fallback
        }
    }

    private fun pickVideoCodec(codecs: String): String {
        val parts = codecs.split(',').map { it.trim() }
        return parts.firstOrNull {
            it.startsWith("avc1", ignoreCase = true) ||
                it.startsWith("vp09", ignoreCase = true) ||
                it.startsWith("vp9", ignoreCase = true) ||
                it.startsWith("av01", ignoreCase = true)
        } ?: "avc1.64002a"
    }

    private fun pickAudioCodec(codecs: String): String {
        val parts = codecs.split(',').map { it.trim() }
        return parts.firstOrNull {
            it.startsWith("mp4a", ignoreCase = true) ||
                it.startsWith("opus", ignoreCase = true) ||
                it.startsWith("aac", ignoreCase = true)
        } ?: "mp4a.40.2"
    }

    private fun attrValue(line: String, key: String): String? {
        val regex = Regex("(?:^|[:,])$key=(?:\"([^\"]*)\"|([^,]*))")
        val match = regex.find(line) ?: return null
        return match.groupValues[1].ifEmpty { match.groupValues[2] }.trim().takeIf { it.isNotEmpty() }
    }

    private fun fetchText(url: String): String? {
        return runCatching {
            val req = Request.Builder()
                .url(url)
                .header("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36")
                .build()
            client.newCall(req).execute().use { resp ->
                if (resp.isSuccessful) resp.body?.string() else null
            }
        }.getOrNull()
    }

    private fun mapExtractorFailure(err: Throwable): Pair<Int, String> {
        val msg = err.message ?: ""
        return when (err) {
            is ReCaptchaException -> 403 to errorJson("Sign in to confirm you're not a bot")
            is AgeRestrictedContentException -> 403 to errorJson("This video is age-restricted")
            is GeographicRestrictionException -> 403 to errorJson("This video is not available in your country")
            is PaidContentException -> 403 to errorJson("Members only")
            is PrivateContentException -> 403 to errorJson("Private video")
            is ContentNotAvailableException -> {
                if (msg.contains("live", ignoreCase = true)) {
                    422 to errorJson("Video is not live")
                } else {
                    404 to errorJson("Not currently live: $msg")
                }
            }
            else -> {
                val mapped = when {
                    msg.contains("not a bot", ignoreCase = true) -> "Sign in to confirm you're not a bot"
                    msg.contains("age", ignoreCase = true) -> "This video is age-restricted"
                    msg.contains("live", ignoreCase = true) -> "Video is not live"
                    else -> "YouTube extraction failed: ${err.javaClass.simpleName}: $msg"
                }
                502 to errorJson(mapped)
            }
        }
    }

    private fun errorJson(message: String): String =
        JSONObject().apply {
            put("ok", false)
            put("message", message)
        }.toString()

    private class OkHttpDownloader(private val okHttp: OkHttpClient) : Downloader() {
        @Throws(IOException::class, ReCaptchaException::class)
        override fun execute(request: NpRequest): NpResponse {
            val builder = Request.Builder().url(request.url())
            for ((k, values) in request.headers()) {
                for (v in values) {
                    builder.addHeader(k, v)
                }
            }
            val data = request.dataToSend()
            val body = data?.toRequestBody(null)
            when (request.httpMethod().uppercase()) {
                "GET" -> builder.get()
                "HEAD" -> builder.head()
                "POST" -> builder.post(body ?: ByteArray(0).toRequestBody(null))
                else -> builder.method(request.httpMethod(), body)
            }
            okHttp.newCall(builder.build()).execute().use { resp ->
                val code = resp.code
                val respBody = resp.body?.string() ?: ""
                val latestUrl = resp.request.url.toString()
                if (code == 429) {
                    throw ReCaptchaException("reCaptcha Challenge requested", latestUrl)
                }
                return NpResponse(code, resp.message, resp.headers.toMultimap(), respBody, latestUrl)
            }
        }
    }
}
