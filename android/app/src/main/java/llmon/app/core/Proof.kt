package llmon.app.core

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

private fun sha256(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)
private fun encode(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

class Secret(private val value: String) {
    val keyId: String = requireNotNull(format.matchEntire(value)).groupValues[1]
    val digest: ByteArray get() = sha256(value.encodeToByteArray())
    fun bearer(): String = value
    override fun toString(): String = keyId

    internal companion object {
        val format = Regex("""llmon_([a-zA-Z0-9_-]{8})_\S+""")
    }
}

fun fingerprint(spki: ByteArray): String = encode(sha256(spki))
private val random = SecureRandom()
fun nonce(): String = encode(ByteArray(32).also(random::nextBytes))

object Proof {
    private fun sign(digest: ByteArray, message: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(digest, "HmacSHA256"))
        return encode(mac.doFinal(message.encodeToByteArray()))
    }

    fun client(digest: ByteArray, keyId: String, fingerprint: String, nonce: String): String =
        sign(digest, "llmon-verify-v1:c\n$keyId\n$fingerprint\n$nonce")

    fun accepts(digest: ByteArray, keyId: String, fingerprint: String, nonce: String, machineId: String, proof: String): Boolean {
        val expected = sign(digest, "llmon-verify-v1:s\n$keyId\n$fingerprint\n$nonce\n$machineId")
        return MessageDigest.isEqual(expected.encodeToByteArray(), proof.encodeToByteArray())
    }
}
