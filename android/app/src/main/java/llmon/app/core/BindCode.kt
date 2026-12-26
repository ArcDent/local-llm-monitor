package llmon.app.core

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.*

sealed interface BindCode {
    data class Ok(val machineId: String, val addresses: List<Address>, val secret: Secret) : BindCode
    enum class Error : BindCode { NOT_BINDING, NEWER, INCOMPLETE }

    companion object {
        private fun JsonElement?.string() = (this as? JsonPrimitive)?.takeIf { it.isString }?.content

        fun parse(text: String): BindCode {
            if (text.encodeToByteArray().size > 400) return Error.INCOMPLETE
            val json = try {
                Json.parseToJsonElement(text) as? JsonObject ?: return Error.NOT_BINDING
            } catch (_: SerializationException) {
                // 解析异常可能带着二维码原文，不能传给界面。
                return if (text.trimStart().startsWith('{')) Error.INCOMPLETE else Error.NOT_BINDING
            }
            if ("t" !in json) return Error.INCOMPLETE
            if (json["t"].string() != "llmon-bind") return Error.NOT_BINDING
            val version = (json["v"] as? JsonPrimitive)?.takeUnless { it.isString }?.intOrNull ?: return Error.INCOMPLETE
            if (version > 1) return Error.NEWER
            val id = json["id"].string() ?: return Error.INCOMPLETE
            if (version != 1 || id.isBlank() || id.length > 64) return Error.INCOMPLETE
            val list = json["addr"] as? JsonArray ?: return Error.INCOMPLETE
            if (list.size !in 1..5) return Error.INCOMPLETE
            val addresses = list.map {
                val parsed = Address.parse(it.string() ?: return Error.INCOMPLETE)
                (parsed as? Parsed.Ok)?.address ?: return Error.INCOMPLETE
            }
            val key = json["key"].string()?.takeIf(Secret.format::matches) ?: return Error.INCOMPLETE
            return Ok(id, addresses, Secret(key))
        }
    }
}
