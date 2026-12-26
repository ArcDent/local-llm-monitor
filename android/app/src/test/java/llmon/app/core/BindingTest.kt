package llmon.app.core

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.util.Base64

class BindingTest {
    private fun ok(input: String) = (Address.parse(input) as Parsed.Ok).address

    @Test fun privateAndVpnBoundaries() {
        val lan = listOf("10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.0.1", "192.168.255.255")
        for (ip in lan) assertEquals(Address.Direct(ip, 1, Via.LAN), ok("http://$ip:1/"))
        for (ip in listOf("100.64.0.0", "100.127.255.255", "[fd7a:115c:a1e0::]", "[fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff]")) {
            val a = ok("http://$ip:65535/")
            assertEquals(Via.TAILSCALE, a.via)
            assertEquals("http://$ip:65535", a.url)
        }
        for (ip in listOf("203.0.113.8", "127.0.0.1", "172.15.255.255", "172.32.0.0", "100.63.255.255", "100.128.0.0",
            "[fd7a:115c:a1e1::1]", "[2001:db8::1]", "[::ffff:192:168]")) {
            assertEquals(ip, Parsed.Error.PUBLIC_IP, Address.parse("http://$ip:8766"))
        }
    }

    @Test fun onlyTwoAddressForms() {
        assertEquals(Address.Domain("llm.example.com"), ok("https://LLM.example.com/"))
        assertEquals("https://llm.example.com", ok("https://llm.example.com:443/").url)
        assertEquals(Address.Domain("llm.example.com", 8443), ok("https://llm.example.com:8443"))
        assertEquals(Parsed.Error.HTTPS_REQUIRED, Address.parse("http://llm.example.com"))
        for (bad in listOf("http://192.168.1.20:80//", "https://llm.example.com/path")) {
            assertEquals(Parsed.Error.PATH, Address.parse(bad))
        }
        for (bad in listOf("https://10.0.0.1", "https://10.0.0.1:443", "http://10.0.0.1", "http://10.0.0.1:0",
            "http://10.0.0.1:65536", "http://10.0.256.2:80", "http://10.01.2.3:80", "http://[fd7a:115c:a1e0:::]:80",
            "https://user@llm.example.com", "https://x.y?z", "https://x.y#x", "https://a..com", "x.y", "ftp://x.y")) {
            assertEquals(bad, Parsed.Error.FORMAT, Address.parse(bad))
        }
    }

    @Test fun reachableByActualSubnetNotJustOnline() {
        val home = ok("http://192.168.1.20:8766")
        val wifi = Networks(true, false, listOf(Subnet("10.8.0.0", 16)))
        assertFalse(home.reachable(wifi))
        assertTrue(home.reachable(wifi.copy(online = false, lan = wifi.lan + Subnet("192.168.1.30", 28))))
        assertFalse(home.reachable(wifi.copy(lan = listOf(Subnet("192.168.1.32", 28)))))
        assertTrue(home.reachable(wifi.copy(lan = listOf(Subnet("192.168.1.20", 32)))))
        for (ip in listOf("100.64.0.10", "[fd7a:115c:a1e0::2]")) {
            val vpn = ok("http://$ip:8766")
            assertFalse(vpn.reachable(wifi))
            assertTrue(vpn.reachable(wifi.copy(vpn = true)))
        }
        val domain = ok("https://llm.example.com")
        assertTrue(domain.reachable(wifi))
        assertFalse(domain.reachable(wifi.copy(online = false)))
    }

    private val code = """{"t":"llmon-bind","v":1,"id":"<machine_id>","addr":["http://192.168.1.20:8766","http://100.64.0.10:8766","https://llm.example.com"],"key":"llmon_k3f9a2bc_…"}"""

    @Test fun exampleExtraFieldsAndByteLimit() {
        val extended = code.dropLast(1) + """, "extra":{"嵌套":true}}"""
        val exact = extended.padEnd(extended.length + 400 - extended.encodeToByteArray().size)
        for (text in listOf(code, extended, exact)) {
            val parsed = BindCode.parse(text) as BindCode.Ok
            assertEquals("<machine_id>", parsed.machineId)
            assertEquals(listOf(Via.LAN, Via.TAILSCALE, Via.DOMAIN), parsed.addresses.map { it.via })
            assertEquals("k3f9a2bc", parsed.secret.toString())
            assertEquals("llmon_k3f9a2bc_…", parsed.secret.bearer())
            assertFalse(parsed.toString().contains("llmon_"))
        }
        assertEquals(BindCode.Error.INCOMPLETE, BindCode.parse("$exact "))
    }

    @Test fun rejectWrongCodesWithoutEchoingInput() {
        for (text in listOf("https://example.org", code.replace("llmon-bind", "other"))) {
            assertEquals(BindCode.Error.NOT_BINDING, BindCode.parse(text))
        }
        assertEquals(BindCode.Error.NEWER, BindCode.parse(code.replace("1,", "2,")))
        val obj = Json.parseToJsonElement(code).jsonObject
        fun withCount(n: Int) = code.replace(Regex("\\[.*]"), List(n) { "\"https://llm$it.test\"" }.joinToString(",", "[", "]"))
        assertEquals(5, (BindCode.parse(withCount(5)) as BindCode.Ok).addresses.size)
        val bad = obj.keys.map { JsonObject(obj - it).toString() } + listOf(withCount(0), withCount(6), code.dropLast(1),
            code.replace("1,", "\"1\","), code.replace("1,", "0,"), code.replace("k3f9a2bc", "fake"),
            code.replace("192.168", "203.0"), code.replace("<machine_id>", "x".repeat(65)), code.replace("<machine_id>", ""))
        for (text in bad) {
            val result = BindCode.parse(text)
            assertEquals(BindCode.Error.INCOMPLETE, result)
            assertFalse(result.toString().contains("llmon_"))
        }
    }

    @Test fun sharedProofVectors() {
        val data = File("../../internal/api/testdata/verify_vectors.json").readText()
        val vectors = Json.parseToJsonElement(data).jsonObject.getValue("vectors").jsonArray
        assertEquals(5, vectors.size)
        for (row in vectors) {
            fun field(key: String) = row.jsonObject.getValue(key).jsonPrimitive.content
            fun bytes(key: String) = field(key).chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            fun flip(s: String) = (s.first().code xor 1).toChar() + s.drop(1)
            val secret = Secret(field("key"))
            val keyId = field("key_id")
            val digest = secret.digest
            val fp = fingerprint(bytes("spki_hex"))
            val nonce = field("nonce")
            val id = field("machine_id")
            val proof = field("server_proof")
            assertArrayEquals(bytes("key_hash_hex"), digest)
            assertEquals(field("fp"), fp)
            assertEquals(field("client_proof"), Proof.client(digest, keyId, fp, nonce))
            assertTrue(Proof.accepts(digest, keyId, fp, nonce, id, proof))
            assertFalse(Proof.accepts(digest, keyId, flip(fp), nonce, id, proof))
            assertFalse(Proof.accepts(digest, keyId, fp, flip(nonce), id, proof))
            assertFalse(Proof.accepts(digest, keyId, fp, nonce, flip(id), proof))
            assertFalse(Proof.accepts(digest, keyId, fp, nonce, id, flip(proof)))
        }
    }

    @Test fun nonceAndSecret() {
        val n = nonce()
        assertEquals(32, Base64.getUrlDecoder().decode(n).size)
        assertFalse('=' in n)
        assertNotEquals(n, nonce())
        assertEquals("testkey0", Secret("llmon_testkey0_NOT-A-REAL-KEY").keyId)
        val failure = assertThrows(IllegalArgumentException::class.java) { Secret("llmon_fake_NOT-A-REAL-KEY") }
        assertFalse(failure.toString().contains("NOT-A-REAL-KEY"))
    }
}
