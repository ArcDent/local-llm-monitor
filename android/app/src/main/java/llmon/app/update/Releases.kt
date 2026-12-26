package llmon.app.update

import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException

internal const val apkName = "local-llm-monitor-android.apk"

/** 发布页的地址，以及下载时可以跳去哪里。除了测试更新用的构建，都是 [github]。 */
internal class ReleaseSite(val releases: String, val allows: (HttpUrl) -> Boolean)

internal val github = ReleaseSite("https://github.com/ArcDent/local-llm-monitor/releases") {
    it.isHttps && it.host.endsWith(".githubusercontent.com") && it.port == 443 && it.username.isEmpty() && it.password.isEmpty()
}

internal data class Release(val tag: String, val size: Long, val sum: String)

internal fun versionCode(tag: String): Long? {
    val (_, major, minor, patch) = Regex("""v([0-9]+)\.0*([0-9]{1,3})\.0*([0-9]{1,3})""")
        .matchEntire(tag)?.groupValues ?: return null
    return (major + minor.padStart(3, '0') + patch.padStart(3, '0')).toLongOrNull()
}

internal class Releases(client: OkHttpClient = OkHttpClient(), private val site: ReleaseSite = github) {
    private val releases = site.releases

    // 不能让客户端先跟随跳转再检查域名，也不能复用推理机器的客户端。
    private val http = client.newBuilder().followRedirects(false).build()

    private fun request(url: String) = Request.Builder().url(url)
        .header("User-Agent", "arcLLMon").header("Accept-Encoding", "identity")

    fun latest(current: Long): Release? {
        // GitHub 不允许把预发布设为 latest。
        val tag = http.newCall(request("$releases/latest").head().build()).execute().use {
            if (it.code == 404) return null
            val target = it.header("Location") ?: throw IOException()
            val prefix = "$releases/tag/"
            if (!it.isRedirect || !target.startsWith(prefix)) throw IOException()
            target.removePrefix(prefix)
        }
        if ((versionCode(tag) ?: return null) <= current) return null
        val size = asset(request("$releases/download/$tag/$apkName").head().build()).use {
            if (it.code == 404) return null
            if (it.code != 200) throw IOException()
            it.header("Content-Length")?.toLongOrNull()?.takeIf { n -> n > 0 } ?: throw IOException()
        }
        val sum = asset(request("$releases/download/$tag/SHA256SUMS").build()).use {
            if (it.code == 404) return null
            if (it.code != 200) throw IOException()
            Check.sum(it.body.string()) ?: return null
        }
        return Release(tag, size, sum)
    }

    fun apk(tag: String, offset: Long, validator: String?, watch: (Call) -> Unit): Response {
        val request = request("$releases/download/$tag/$apkName")
        if (offset > 0 && validator != null) {
            request.header("Range", "bytes=$offset-").header("If-Range", validator)
        }
        return asset(request.build(), watch)
    }

    private fun asset(request: Request, watch: (Call) -> Unit = {}): Response {
        val response = http.newCall(request).also(watch).execute()
        if (!response.isRedirect) return response
        val target = response.use { it.header("Location")?.toHttpUrlOrNull() } ?: throw IOException()
        if (!site.allows(target)) throw IOException()
        return http.newCall(request.newBuilder().url(target).build()).also(watch).execute()
    }
}
