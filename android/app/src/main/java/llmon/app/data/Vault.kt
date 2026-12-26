package llmon.app.data

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties.*
import kotlinx.serialization.Serializable
import llmon.app.core.Secret
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val alias = "llmon.management"

@Synchronized private fun androidKey(create: Boolean): SecretKey? {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val existing = store.getKey(alias, null) as SecretKey?
    if (existing != null || !create) return existing
    val params = KeyGenParameterSpec.Builder(alias, PURPOSE_ENCRYPT or PURPOSE_DECRYPT)
        .setKeySize(256).setBlockModes(BLOCK_MODE_GCM).setEncryptionPaddings(ENCRYPTION_PADDING_NONE).build()
    return KeyGenerator.getInstance(KEY_ALGORITHM_AES, "AndroidKeyStore").run { init(params); generateKey() }
}

@Serializable
class Ciphertext internal constructor(internal val value: String)

class Vault(private val key: (create: Boolean) -> SecretKey? = ::androidKey) {
    fun encrypt(machineId: String, secret: Secret): Ciphertext? {
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            // 每次由密钥库生成新的随机数，不允许调用方指定。
            cipher.init(Cipher.ENCRYPT_MODE, key(true) ?: return null)
            cipher.updateAAD(machineId.encodeToByteArray())
            val bytes = cipher.iv + cipher.doFinal(secret.bearer().encodeToByteArray())
            Ciphertext(Base64.getEncoder().encodeToString(bytes))
        } catch (_: Exception) { null }
    }

    fun decrypt(machineId: String, ciphertext: Ciphertext): Secret? {
        return try {
            val bytes = Base64.getDecoder().decode(ciphertext.value)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(false) ?: return null, GCMParameterSpec(128, bytes, 0, 12))
            cipher.updateAAD(machineId.encodeToByteArray())
            Secret(cipher.doFinal(bytes, 12, bytes.size - 12).decodeToString())
        } catch (_: Exception) { null }
    }
}
