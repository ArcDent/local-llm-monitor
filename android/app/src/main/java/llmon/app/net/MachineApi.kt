package llmon.app.net

import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.*
import llmon.app.core.*
import llmon.app.core.Address
import okhttp3.*
import okio.BufferedSink
import java.io.IOException
import java.io.InterruptedIOException
import java.security.cert.CertificateException
import java.util.concurrent.TimeUnit.SECONDS
import javax.net.ssl.SSLException
import javax.net.ssl.SSLPeerUnverifiedException
import kotlin.coroutines.resume

sealed interface Reply<out T> {
    data class Ok<T>(val value: T) : Reply<T> {
        override fun toString() = "Ok"
    }
    data class Err(val failure: Failure, val error: String = "", val retryAfterMs: Long = 0,
                   val details: JsonObject? = null) : Reply<Nothing> {
        override fun toString() = "Err($failure)"
        // 启停提交后遇到这两种情况只能查状态，不能当成明确拒绝。
        val noReply get() = failure == Failure.Closed || failure == Failure.Timeout
    }
}

data class Logs(val lines: List<String>, val truncated: Boolean, val invocationId: String)

// 服务端只会要求等 1 秒。设上限是防止同一个地址上的别的设备让手机一直等下去。
internal fun Response.retryAfterMs(): Long {
    val value = header("Retry-After") ?: return 0
    val ms = value.toIntOrNull()?.times(1000L) ?: headers.getDate("Retry-After")?.let { it.time - receivedResponseAtMillis } ?: 0
    return ms.coerceIn(0, 60_000)
}

private fun Response.rejection(text: String): Reply.Err {
    val fields = try { Json.parseToJsonElement(text) as? JsonObject } catch (_: IllegalArgumentException) { null }
    fun field(name: String) = (fields?.get(name) as? JsonPrimitive)?.takeIf { it.isString }?.content.orEmpty()
    val reason = field("code")
    // 服务端报错都写明原因，没写的来自中间的代理或隧道，等于没连上推理机器。
    // 401、404、429 另有含义：密钥不对、版本太旧、要等一等。
    if (reason.isBlank() && code !in setOf(401, 404, 429)) return Reply.Err(Failure.Closed)
    return Reply.Err(Failure.Http(code, reason), field("error"), retryAfterMs(), fields?.get("details") as? JsonObject)
}

internal suspend fun <T> OkHttpClient.exchange(request: Request, address: Address, bound: Boolean,
                                              malformed: Failure = Failure.UnsupportedApi,
                                              decode: (String) -> T): Reply<T> {
    return suspendCancellableCoroutine { pending ->
        val call = newCall(request)
        pending.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                val failure = when {
                    e is Limited -> return pending.resume(Reply.Err(Failure.Http(429, "too_many_failures"), retryAfterMs = e.ms))
                    e is InterruptedIOException -> Failure.Timeout
                    e is SSLPeerUnverifiedException || generateSequence<Throwable>(e) { it.cause }.any { it is CertificateException } ->
                        Failure.UntrustedCertificate
                    e is SSLException && address is Address.Direct && request.body !is Command -> Failure.NoEncryption(bound)
                    else -> Failure.Closed
                }
                pending.resume(Reply.Err(failure))
            }

            override fun onResponse(call: Call, response: Response) {
                val result = try {
                    response.use {
                        // 核对身份之前也会读到这里，不能让对方用一大段内容把内存占满。
                        val source = it.body.source()
                        if (source.request(4L shl 20)) throw IOException()
                        val text = source.buffer.readUtf8()
                        if (it.code !in 200..299) it.rejection(text) else Reply.Ok(decode(text))
                    }
                } catch (e: IOException) {
                    return onFailure(call, e)
                } catch (_: RuntimeException) {
                    // 解析异常可能带有回应原文，不能交给日志或画面。
                    Reply.Err(malformed)
                }
                pending.resume(result)
            }
        })
    }
}

private class Command(text: String) : RequestBody() {
    private val bytes = text.encodeToByteArray()
    override fun isOneShot() = true
    override fun contentType() = jsonType
    override fun contentLength() = bytes.size.toLong()
    override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
}

class MachineApi internal constructor(
    private val client: OkHttpClient, private val address: Address,
    private val machineId: String?, private val bound: Boolean,
) : AutoCloseable {
    private val base = address.baseUrl
    private val commands = client.newBuilder().readTimeout(30, SECONDS).writeTimeout(30, SECONDS)
        .callTimeout(30, SECONDS).build()

    // 离开画面时只关空闲连接，不中断已经发出的启停请求。
    // 关加密连接要先发一段告别数据，在主线程上做会被系统直接结束软件。
    override fun close() { client.dispatcher.executorService.execute { client.connectionPool.evictAll() } }

    internal suspend fun <T> get(url: HttpUrl.Builder, decode: (String) -> T) =
        client.exchange(Request.Builder().url(url.build()).build(), address, bound, decode = decode)

    private suspend fun <T> send(method: String, url: HttpUrl.Builder, body: JsonObject?, decode: (String) -> T): Reply<T> {
        val request = Request.Builder().url(url.build()).method(method, body?.let { Command(it.toString()) }).build()
        return commands.exchange(request, address, bound, Failure.Closed, decode)
    }

    internal suspend fun <T> post(url: HttpUrl.Builder, body: JsonObject = buildJsonObject {}, decode: (String) -> T) =
        send("POST", url, body, decode)
    internal suspend fun <T> put(url: HttpUrl.Builder, body: JsonObject, decode: (String) -> T) = send("PUT", url, body, decode)
    internal suspend fun <T> patch(url: HttpUrl.Builder, body: JsonObject, decode: (String) -> T) = send("PATCH", url, body, decode)
    internal suspend fun delete(url: HttpUrl.Builder) = send("DELETE", url, null) { Unit }

    internal fun path(path: String) = base.newBuilder().addPathSegments(path)
    internal fun item(id: String) = path("instances").addPathSegment(id)

    suspend fun info(): Reply<Wire.Info> {
        val result = get(path("info"), Wire::info)
        if (result is Reply.Err) return result
        val info = (result as Reply.Ok).value
        return when {
            info.machineId.isBlank() || info.trouble == Trouble.OLD -> Reply.Err(Failure.UnsupportedApi)
            machineId != null && machineId != info.machineId -> Reply.Err(Failure.WrongMachine)
            else -> result
        }
    }

    suspend fun instances() = get(path("instances"), Wire::instances)
    suspend fun instance(id: String) = get(item(id), Wire::instance)
    suspend fun alerts() = get(path("alerts"), Wire::alerts)
    suspend fun latest() = get(path("metrics/latest"), Wire::latest)
    suspend fun range(window: MetricRange = MetricRange.M15) = get(path("metrics/range")
        .addQueryParameter("range", window.apiValue).addQueryParameter("max_points", window.maxPoints.toString()), Wire::range)

    suspend fun logs(id: String, lines: Int) = get(item(id).addPathSegment("logs")
        .addQueryParameter("lines", lines.toString())) { text ->
        val json = Json.parseToJsonElement(text).jsonObject
        Logs(json.getValue("lines").jsonArray.map { it.jsonPrimitive.content },
            json.getValue("truncated").jsonPrimitive.boolean, json["invocation_id"]?.jsonPrimitive?.content.orEmpty())
    }

    suspend fun operate(id: String, op: Op, invocationId: String, revisionId: String): Reply<Wire.Item> {
        val verb = if (op == Op.ABORT) "stop" else op.name.lowercase()
        val body = buildJsonObject {
            put("invocation_id", invocationId)
            put("base_revision_id", revisionId)
        }
        return post(item(id).addPathSegment(verb), body) { text ->
            Wire.instance(text).also { require(it.id.isNotBlank()) }
        }
    }
}
