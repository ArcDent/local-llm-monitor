package llmon.app.net

import kotlinx.serialization.json.*
import llmon.app.core.*
import llmon.app.core.Address
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit.MILLISECONDS
import javax.net.ssl.*

internal val Address.connectMs get() = if (this is Address.Direct) 2_000L else 4_000L
internal val Address.baseUrl get() = HttpUrl.Builder().scheme("https").port(port)
    .host(when (this) { is Address.Direct -> ip; is Address.Domain -> host })
    .addPathSegments("api/v1").build()
internal val jsonType = "application/json".toMediaType()

private fun SSLSession.fp() = fingerprint(peerCertificates.first().publicKey.encoded)

private class DirectTrust(private val pin: String?) : X509TrustManager {
    override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String): Unit = throw CertificateException()
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        if (pin != null && fingerprint(chain.first().publicKey.encoded) != pin) throw CertificateException()
    }
}

internal class Limited(val ms: Long) : IOException()

data class Verified(val machineId: String, val fingerprint: String)

class Link(private val now: () -> Long = { System.nanoTime() / 1_000_000 }) {
    companion object { val shared = Link() }

    /** address 不为空时只停这一个地址。 */
    private data class Pause(val machineId: String?, val keyId: String, val until: Long, val address: Address?)
    private val pauses = mutableListOf<Pause>()

    @Synchronized private fun pause(machineId: String?, keyId: String, ms: Long, address: Address?) {
        pauses.add(Pause(machineId, keyId, now() + ms, address))
    }

    @Synchronized private fun checkLimit(machineId: String?, keyId: String, address: Address) {
        val time = now()
        pauses.removeAll { it.until <= time }
        // 只有手填还不知道机器编号时才按密钥编号判断，不能把两台机器的限速合并。
        val end = pauses.filter {
            (it.address == null || it.address == address) &&
                if (machineId == null || it.machineId == null) it.keyId == keyId else it.machineId == machineId
        }.maxOfOrNull { it.until } ?: return
        throw Limited(end - time)
    }

    private fun client(address: Address, pin: String?, machineId: String?, keyId: String, proven: Boolean): OkHttpClient.Builder {
        val builder = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
            .retryOnConnectionFailure(false).fastFallback(false)
            .connectTimeout(address.connectMs, MILLISECONDS).readTimeout(10_000, MILLISECONDS)
            .callTimeout(10_000, MILLISECONDS).connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
            .addInterceptor { chain ->
                checkLimit(machineId, keyId, address)
                chain.proceed(chain.request())
            }
            .addNetworkInterceptor { chain ->
                // 同一台机器的另一个地址可能在这次握手期间收到了 429。
                checkLimit(machineId, keyId, address)
                val response = chain.proceed(chain.request())
                // 还没核对身份的设备只能让手机停用它自己这个地址。
                if (response.code == 429) pause(machineId, keyId, response.retryAfterMs(), address.takeUnless { proven })
                // OkHttp 即使关闭了断线重试，看到 503 和 Retry-After: 0 也会重发。
                if (response.code == 503 && response.header("Retry-After")?.toIntOrNull() == 0)
                    response.newBuilder().removeHeader("Retry-After").build() else response
            }
        if (address is Address.Domain) return builder

        // 每次核对和每把公钥都从空的会话缓存、空的连接池开始。
        val trust = DirectTrust(pin)
        val context = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        val tls13 = ConnectionSpec.Builder(ConnectionSpec.MODERN_TLS).tlsVersions(TlsVersion.TLS_1_3).build()
        return builder.connectionSpecs(listOf(tls13)).sslSocketFactory(context.socketFactory, trust)
            // 会话恢复不一定再调用信任管理器，仍要核对这次会话的公钥。
            .hostnameVerifier { _, session -> pin == null || session.fp() == pin }
    }

    suspend fun verify(address: Address.Direct, keyId: String, digest: ByteArray,
                       machineId: String? = null, bound: Boolean = false): Reply<Verified> {
        lateinit var fp: String
        lateinit var challenge: String
        val probe = client(address, null, machineId, keyId, false).addNetworkInterceptor { chain ->
            // 到这里才确定实际发请求的连接。不能拿上一次握手的证书或随机数。
            val socket = chain.connection()?.socket() as? SSLSocket ?: throw SSLPeerUnverifiedException("")
            fp = socket.session.fp()
            challenge = nonce()
            val body = buildJsonObject {
                put("key_id", keyId)
                put("nonce", challenge)
                put("proof", Proof.client(digest, keyId, fp, challenge))
            }.toString().toRequestBody(jsonType)
            chain.proceed(chain.request().newBuilder().post(body)
                .header("Content-Length", body.contentLength().toString()).build())
        }.build()
        val request = Request.Builder().url(address.baseUrl.newBuilder().addPathSegment("verify").build())
            .post("".toRequestBody(jsonType)).header("Connection", "close").build()
        val result = probe.exchange(request, address, bound, Failure.Unverified(bound)) { text ->
            val data = Json.parseToJsonElement(text).jsonObject
            val id = data.getValue("machine_id").jsonPrimitive.content
            val proof = data.getValue("proof").jsonPrimitive.content
            require(id.isNotBlank() && Proof.accepts(digest, keyId, fp, challenge, id, proof))
            Verified(id, fp)
        }
        return when (result) {
            is Reply.Ok -> if (machineId != null && result.value.machineId != machineId)
                Reply.Err(Failure.WrongMachine) else result
            is Reply.Err -> {
                val http = result.failure as? Failure.Http
                // 绑定过的机器一定认识这个接口，没写明原因的拒绝来自占了这个地址的别的设备。
                if (http?.status == 401 || bound && http?.code == "" && http.status != 429) result.copy(failure = Failure.Unverified(bound)) else result
            }
        }
    }

    fun open(address: Address, secret: Secret, fingerprint: String?, machineId: String?,
             bound: Boolean = machineId != null): MachineApi {
        if (address is Address.Direct) require(!fingerprint.isNullOrBlank())
        val formal = client(address, fingerprint, machineId, secret.keyId, true).addNetworkInterceptor { chain ->
            if (chain.connection()?.handshake() == null) throw SSLPeerUnverifiedException("")
            val key = secret.bearer()
            if (key.any { it !in '!'..'~' }) throw IOException()
            chain.proceed(chain.request().newBuilder().header("Authorization", "Bearer $key").build())
        }.build()
        return MachineApi(formal, address, machineId, bound)
    }
}
