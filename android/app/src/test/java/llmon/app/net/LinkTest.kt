package llmon.app.net

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import llmon.app.core.*
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.*
import org.junit.Test
import java.io.*
import java.net.*
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.logging.*
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.SSLSocket

private fun response(body: String, code: Int = 200, header: String = "") =
    "HTTP/1.1 $code Test\r\nConnection: close\r\nContent-Length: ${body.toByteArray().size}\r\n$header\r\n$body"

private fun info(id: String = "m") = response("""{"machine_id":"$id","api_version":"v1","key":{"scope":"operate","id":"testkey0"}}""")
private fun HeldCertificate.fp() = fingerprint(certificate.publicKey.encoded)

private fun verify(request: String, fp: String, id: String = "m"): String {
    val data = Json.parseToJsonElement(request.substringAfter("\r\n\r\n")).jsonObject
    val nonce = data.getValue("nonce").jsonPrimitive.content
    val proof = data.getValue("proof").jsonPrimitive.content
    assertEquals(secret.keyId, data.getValue("key_id").jsonPrimitive.content)
    if (proof != Proof.client(secret.digest, secret.keyId, fp, nonce)) return response("{}", 401)
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(secret.digest, "HmacSHA256"))
    val input = "llmon-verify-v1:s\n${secret.keyId}\n$fp\n$nonce\n$id"
    val signed = Base64.getUrlEncoder().withoutPadding().encodeToString(mac.doFinal(input.toByteArray()))
    return response("""{"machine_id":"$id","proof":"$signed"}""")
}

private fun assertSafe(bytes: String) {
    val key = secret.bearer()
    assertFalse(bytes.contains(key))
    for (encoder in listOf(Base64.getEncoder(), Base64.getUrlEncoder())) {
        assertFalse(bytes.contains(encoder.withoutPadding().encodeToString(key.toByteArray())))
    }
}

// 同时记录套接字收到的字节和解密后的字节，不能只看解析成功的请求头。
private class Tap(val bytes: ByteArrayOutputStream, stream: InputStream) : FilterInputStream(stream) {
    override fun read() = super.read().also { if (it != -1) bytes.write(it) }
    override fun read(b: ByteArray, off: Int, len: Int) = super.read(b, off, len).also { if (it > 0) bytes.write(b, off, it) }
}

private class Listener : ServerSocket(0, 10, InetAddress.getByName("127.0.0.1")) {
    fun take(wire: ByteArrayOutputStream): Socket {
        val socket = object : Socket() { override fun getInputStream() = Tap(wire, super.getInputStream()) }
        implAccept(socket)
        socket.soTimeout = 4000
        return socket
    }
}

private class Local(
    val cert: HeldCertificate = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build(),
    val replacement: HeldCertificate? = null, val tls: String? = "TLSv1.3", val allowKey: Boolean = false,
    val reply: Local.(String) -> String? = { error("不应收到请求") },
) : AutoCloseable {
    private val listener = Listener()
    val address = Address.Direct("127.0.0.1", listener.localPort, Via.LAN)
    val requests = CopyOnWriteArrayList<String>()
    private val wire = ByteArrayOutputStream()
    private val clear = ByteArrayOutputStream()
    private fun factory(c: HeldCertificate) = HandshakeCertificates.Builder().heldCertificate(c).build().sslSocketFactory()
    private val original = factory(cert)
    private val server = FutureTask {
        var count = 0
        while (!listener.isClosed) {
            val socket = try { listener.take(wire) } catch (e: SocketException) { if (listener.isClosed) break else throw e }
            socket.use {
                if (tls == null) {
                    val input = socket.getInputStream()
                    val header = input.readNBytes(5)
                    assertEquals(0x16, header.first().toInt())
                    input.readNBytes((header[3].toInt() and 255) * 256 + (header[4].toInt() and 255))
                    socket.getOutputStream().write(response("", 400).toByteArray())
                } else {
                    val factory = if (++count > 1 && replacement != null) factory(replacement) else original
                    val ssl = factory.createSocket(socket, "localhost", address.port, false) as SSLSocket
                    ssl.use {
                        ssl.useClientMode = false
                        ssl.enabledProtocols = arrayOf(tls)
                        try { ssl.startHandshake() } catch (_: IOException) { return@use }
                        assertEquals("TLSv1.3", ssl.session.protocol)
                        val input = Tap(clear, ssl.inputStream)
                        val start = clear.size()
                        var last = 0
                        while (last != 0x0d0a0d0a) {
                            val b = input.read()
                            if (b == -1) return@use
                            last = (last shl 8) or b
                        }
                        val headers = clear.toString(Charsets.ISO_8859_1).substring(start)
                        val length = Regex("(?i)Content-Length: (\\d+)").find(headers)?.groupValues?.get(1)?.toInt() ?: 0
                        input.readNBytes(length)
                        val request = clear.toString(Charsets.ISO_8859_1).substring(start)
                        requests.add(request)
                        reply(request)?.let { body -> ssl.outputStream.write(body.toByteArray()) }
                    }
                }
            }
        }
    }.also { Thread(it).start() }

    fun api(link: Link = Link()) = link.open(address, secret, cert.fp(), "m")
    suspend fun pick(pin: String? = null) = Router(Link()).pick(listOf(address), secret, local, "m", pin, bound = pin != null)

    override fun close() {
        listener.close()
        server.get(5, TimeUnit.SECONDS)
        assertTrue(wire.size() > 0)
        assertSafe(wire.toString(Charsets.ISO_8859_1))
        if (!allowKey) assertSafe(clear.toString(Charsets.ISO_8859_1))
        requests.filter { it.startsWith("POST /api/v1/verify ") }.forEach {
            assertSafe(it)
            assertFalse(it.contains("Authorization", ignoreCase = true))
        }
    }
}

/** 每个方向都晚 [ms] 毫秒送到。 */
private class Relay(private val target: Int, private val ms: Long) : AutoCloseable {
    private val listener = ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))
    val port get() = listener.localPort

    private fun pump(from: Socket, to: Socket) = Thread {
        try {
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = from.getInputStream().read(buffer)
                if (count == -1) break
                Thread.sleep(ms)
                to.getOutputStream().write(buffer, 0, count)
            }
            to.shutdownOutput()
        } catch (_: IOException) {}
    }.start()

    init {
        Thread {
            while (true) {
                val near = try { listener.accept() } catch (_: SocketException) { break }
                // 建立连接也要来回一次。
                Thread.sleep(2 * ms)
                val far = Socket("127.0.0.1", target)
                pump(near, far)
                pump(far, near)
            }
        }.start()
    }

    override fun close() = listener.close()
}

class LinkTest {
    @Test fun falseProofIsNotAnInvalidKey() = runBlocking {
        Local { response("""{"machine_id":"m","proof":"invalid"}""") }.use {
            val pick = it.pick()
            assertEquals(Failure.Unverified(false), pick.failure!!.failure)
            assertEquals(Failure.Unverified(false).bindingMessage, pick.bindingMessage)
            assertEquals(1, it.requests.size)
        }
    }

    @Test fun changedBetweenProofAndInfo() = runBlocking {
        Local(replacement = HeldCertificate.Builder().build()) { verify(it, cert.fp()) }.use {
            assertEquals(Failure.Unverified(false), it.pick().failure!!.failure)
            assertEquals(1, it.requests.size)
        }
    }

    @Test fun probeSessionCannotAuthorizeAnotherPin() = runBlocking {
        Local { verify(it, cert.fp()) }.use {
            val link = Link()
            assertTrue(link.verify(it.address, secret.keyId, secret.digest) is Reply.Ok)
            val other = HeldCertificate.Builder().build().fp()
            val result = link.open(it.address, secret, other, "m").info()
            assertEquals(Failure.UntrustedCertificate, (result as Reply.Err).failure)
            assertEquals(1, it.requests.size)
        }
    }

    @Test fun forwardingTheExactRequestCannotProveIdentity() = runBlocking {
        Local { verify(it, cert.fp()) }.use { real ->
            val trusted = HandshakeCertificates.Builder().addTrustedCertificate(real.cert.certificate).build()
            Local { request ->
                trusted.sslSocketFactory().createSocket("127.0.0.1", real.address.port).use { socket ->
                    socket.getOutputStream().write(request.toByteArray())
                    socket.getInputStream().readBytes().decodeToString()
                }
            }.use { middle ->
                assertEquals(Failure.Unverified(false), middle.pick().failure!!.failure)
                assertEquals(real.requests.single(), middle.requests.single())
            }
        }
    }

    @Test fun noPlaintextOrTls12Fallback() = runBlocking {
        for (tls in listOf(null, "TLSv1.2")) Local(tls = tls).use {
            assertEquals(Trouble.OLD, it.pick().trouble)
            assertEquals(Trouble.UNREACHABLE, it.pick(it.cert.fp()).trouble)
        }
    }

    @Test fun rotatedKeyWithValidProof() = runBlocking {
        val expired = HeldCertificate.Builder().commonName("wrong.name").validityInterval(1000, 2000).build()
        Local(expired, allowKey = true) { if (it.startsWith("POST")) verify(it, cert.fp()) else info() }.use {
            val picked = it.pick(HeldCertificate.Builder().build().fp())
            assertEquals(it.cert.fp(), picked.newFingerprint)
            assertEquals("m", picked.route!!.info.machineId)
            assertTrue(it.requests.first().startsWith("POST /api/v1/verify "))
            assertTrue(it.requests.last().startsWith("GET /api/v1/info "))
            assertTrue(it.requests.last().contains("Authorization: Bearer ${secret.bearer()}"))
        }
    }

    @Test fun rotatedKeyWithInvalidProof() = runBlocking {
        Local { response("{}", 401) }.use {
            val pick = it.pick(HeldCertificate.Builder().build().fp())
            assertEquals(Failure.Unverified(true), pick.failure!!.failure)
            assertEquals(AddressState.OTHER, pick.attempts.single().state)
            assertNull(pick.newFingerprint)
            assertEquals(1, it.requests.size)
        }
    }

    @Test fun untrustedDomain() = runBlocking {
        Local().use {
            val api = Link().open(Address.Domain("localhost", it.address.port), secret, it.cert.fp(), "m")
            assertEquals(Failure.UntrustedCertificate, (api.info() as Reply.Err).failure)
        }
    }

    @Test fun wrongMachineBeforeAndAfterAuthorization() = runBlocking {
        Local { verify(it, cert.fp(), "other") }.use {
            assertEquals(Failure.WrongMachine, it.pick().failure!!.failure)
            assertEquals(1, it.requests.size)
        }
        Local(allowKey = true) { info("other") }.use {
            assertEquals(Failure.WrongMachine, (it.api().info() as Reply.Err).failure)
        }
    }

    @Test fun redirectsNotFollowed() = runBlocking {
        for (formal in listOf(false, true)) Local(allowKey = formal) {
            response("", 307, "Location: https://127.0.0.1:${address.port}/next\r\n")
        }.use {
            assertEquals(Failure.Closed, it.pick(if (formal) it.cert.fp() else null).failure!!.failure)
            assertEquals(1, it.requests.size)
        }
    }

    @Test fun retryAfterAcrossAddressesAndVerification() = runBlocking {
        var time = 0L
        val link = Link { time }
        Local(allowKey = true) { response("{}", 429, "Retry-After: 3\r\n") }.use { first ->
            Local(allowKey = true) { info() }.use { second ->
                assertEquals(3000L, (first.api(link).info() as Reply.Err).retryAfterMs)
                time = 2999
                assertEquals(1L, (second.api(link).instances() as Reply.Err).retryAfterMs)
                val result = Router(link).pick(listOf(second.address), secret, local, "m")
                assertEquals(Trouble.NONE, result.trouble)
                assertEquals(1L, result.failure!!.retryAfterMs)
                Local(allowKey = true) { info("other") }.use { other ->
                    assertTrue(link.open(other.address, secret, other.cert.fp(), "other").info() is Reply.Ok)
                }
                time++
                assertTrue(second.api(link).info() is Reply.Ok)
                assertEquals(1, second.requests.size)
            }
        }
    }

    @Test fun manualVerificationAndInfoShareCooldown() = runBlocking {
        Local(allowKey = true) {
            if (it.startsWith("POST")) verify(it, cert.fp()) else response("{}", 429, "Retry-After: 1\r\n")
        }.use { server ->
            val router = Router(Link { 0L })
            repeat(2) {
                val result = router.pick(listOf(server.address), secret, local)
                assertEquals(1000L, result.failure!!.retryAfterMs)
            }
            assertEquals(2, server.requests.size)
        }
    }

    @Test fun noResubmitOrHeadersInLogs() = runBlocking {
        val messages = mutableListOf<String>()
        val capture = object : Handler() {
            override fun publish(record: LogRecord) { messages.add("${record.message} ${record.thrown}") }
            override fun flush() = Unit
            override fun close() = Unit
        }
        val logger = Logger.getLogger("")
        logger.addHandler(capture)
        try {
            for (status in listOf(0, 400, 502, 503, 504, 409)) Local(allowKey = true) {
                when (status) {
                    0 -> null
                    400, 409 -> response("""{"code":"rejected","error":"no"}""", status)
                    else -> response("<html>", status, "Retry-After: 0\r\n")
                }
            }.use {
                val err = it.api().operate("i", Op.ABORT, "batch", "r1") as Reply.Err
                assertEquals(status !in listOf(400, 409), err.noReply)
                if (!err.noReply) assertEquals(Reply.Err(Failure.Http(status, "rejected"), "no"), err)
                val request = it.requests.single()
                assertTrue(request.startsWith("POST /api/v1/instances/i/stop "))
                assertEquals("""{"invocation_id":"batch","base_revision_id":"r1"}""", request.substringAfter("\r\n\r\n"))
            }
        } finally { logger.removeHandler(capture) }
        assertSafe(messages.joinToString())
        assertFalse(messages.any { it.contains("Authorization") })
    }

    @Test fun tunnelDownIsNotAServiceError() = runBlocking {
        // 隧道断了，Cloudflare 回 530 和网页内容。没有写明原因的都算没连上，才会去试别的地址。
        for (code in listOf(530, 500, 403, 302)) Local(allowKey = true) { response("error code: 1033", code) }.use {
            assertEquals(Failure.Closed, (it.api().info() as Reply.Err).failure)
        }
    }

    @Test fun strangerCannotPauseForLong() = runBlocking {
        var time = 0L
        val link = Link { time }
        Local { response("{}", 429, "Retry-After: 99999999\r\n") }.use { stranger ->
            Local(allowKey = true) { info() }.use { mine ->
                link.verify(stranger.address, secret.keyId, secret.digest, "m", true)
                time = 60_000
                assertTrue(mine.api(link).info() is Reply.Ok)
            }
        }
    }

    // 走 Tailscale 中继时来回一次可能要三四百毫秒，第一次绑定要来回六次。
    @Test fun slowRelayCanStillBind() = runBlocking {
        Local(allowKey = true) { if (it.startsWith("POST")) verify(it, cert.fp()) else info() }.use { mine ->
            Relay(mine.address.port, 175).use { relay ->
                val slow = Address.Direct("127.0.0.1", relay.port, Via.LAN)
                val pick = Router(Link()).pick(listOf(slow), secret, local, "m", bound = false)
                assertEquals(null, pick.failure)
                assertEquals(slow, pick.route!!.address)
            }
        }
    }

    @Test fun silentAddressTimesOut() = runBlocking {
        Local { null.also { Thread.sleep(4000) } }.use {
            val start = System.nanoTime()
            assertEquals(Failure.Timeout, it.pick().failure!!.failure)
            assertTrue((System.nanoTime() - start) / 1_000_000 in 1900L..3500L)
        }
    }

    @Test fun strangerDoesNotBlockTheOtherAddresses() = runBlocking {
        Local { response("{}", 429, "Retry-After: 60\r\n") }.use { stranger ->
            Local(allowKey = true) { if (it.startsWith("POST")) verify(it, cert.fp()) else info() }.use { mine ->
                val pick = Router(Link()).pick(listOf(stranger.address, mine.address), secret, local, "m", bound = false)
                assertEquals(mine.address, pick.route?.address)
            }
        }
    }

    @Test fun busyVerificationIsNotAnotherMachine() = runBlocking {
        Local { response("slow down", 429, "Retry-After: 1\r\n") }.use {
            val pick = it.pick(HeldCertificate.Builder().build().fp())
            assertEquals(429, (pick.failure!!.failure as Failure.Http).status)
            assertEquals(AddressState.FAILED, pick.attempts.single().state)
        }
    }

    @Test fun oversizedReplyIsDropped() = runBlocking {
        Local { response("x".repeat(5_000_000)) }.use {
            assertEquals(Failure.Closed, it.pick().failure!!.failure)
        }
    }

    @Test fun otherDeviceAtTheSameAddress() = runBlocking {
        // 地址归了别的设备，它不认识核对接口。不是推理机器版本太旧。
        Local { response("<h1>Not Found</h1>", 404) }.use {
            val pick = it.pick(HeldCertificate.Builder().build().fp())
            assertEquals(Failure.Unverified(true), pick.failure!!.failure)
            assertEquals(AddressState.OTHER, pick.attempts.single().state)
        }
        Local { response("<h1>Not Found</h1>", 404) }.use { assertEquals(Trouble.OLD, it.pick().trouble) }
    }

    @Test fun proxyFailureVsServiceErrorAndLogs() = runBlocking {
        Local(allowKey = true) {
            when (requests.size) {
                1 -> response("bad gateway", 503, "Retry-After: 0\r\n")
                2 -> response("""{"code":"unavailable"}""", 503)
                else -> response("""{"lines":["last"],"truncated":true,"invocation_id":"abc"}""")
            }
        }.use {
            val api = it.api()
            assertEquals(Failure.Closed, (api.info() as Reply.Err).failure)
            assertEquals(Failure.Http(503, "unavailable"), (api.info() as Reply.Err).failure)
            assertEquals(Reply.Ok(Logs(listOf("last"), true, "abc")), api.logs("i", 5))
            assertTrue(it.requests.last().startsWith("GET /api/v1/instances/i/logs?lines=5 "))
        }
    }
}
