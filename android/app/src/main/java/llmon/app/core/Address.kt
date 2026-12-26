package llmon.app.core

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.net.Inet6Address
import java.net.InetAddress

data class Networks(val online: Boolean, val vpn: Boolean, val lan: List<Subnet>)

data class Subnet(val ip: String, val prefix: Int) {
    internal fun contains(address: Int): Boolean {
        val local = ipv4(ip) ?: return false
        return prefix == 0 || (local xor address) ushr (32 - prefix) == 0
    }
}

private fun ipv4(ip: String): Int? {
    val parts = ip.split('.')
    if (parts.size != 4) return null
    var value = 0
    for (part in parts) {
        val octet = part.toIntOrNull() ?: return null
        if (octet !in 0..255 || part != octet.toString()) return null
        value = (value shl 8) or octet
    }
    return value
}

sealed interface Parsed {
    data class Ok(val address: Address) : Parsed
    enum class Error : Parsed { FORMAT, PUBLIC_IP, HTTPS_REQUIRED, PATH }
}

sealed interface Address {
    val port: Int
    val via: Via
    val url: String

    data class Direct(val ip: String, override val port: Int, override val via: Via) : Address {
        override val url = if (':' in ip) "http://[$ip]:$port" else "http://$ip:$port"
    }

    data class Domain(val host: String, override val port: Int = 443) : Address {
        override val via = Via.DOMAIN
        override val url = if (port == 443) "https://$host" else "https://$host:$port"
    }

    fun reachable(networks: Networks): Boolean = when (this) {
        is Domain -> networks.online
        is Direct -> if (via == Via.TAILSCALE) networks.vpn else networks.lan.any { it.contains(ipv4(ip)!!) }
    }

    companion object {
        private val address = Regex("""(https?)://(\[[0-9a-f:]+]|[a-z0-9.-]+)(?::([0-9]+))?(/.*)?""")
        private val domain = Regex("""([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?""")
        private val lan = listOf(Subnet("10.0.0.0", 8), Subnet("172.16.0.0", 12), Subnet("192.168.0.0", 16))
        private val vpnPrefix = byteArrayOf(0xfd.toByte(), 0x7a, 0x11, 0x5c, 0xa1.toByte(), 0xe0.toByte())
        private val tailscale = Subnet("100.64.0.0", 10)

        fun parse(text: String): Parsed {
            val match = address.matchEntire(text.trim().lowercase()) ?: return Parsed.Error.FORMAT
            val (scheme, host, digits, path) = match.destructured
            if (path.isNotEmpty() && path != "/") return Parsed.Error.PATH
            val port = digits.ifEmpty { "443" }.toIntOrNull()?.takeIf { it in 1..65535 } ?: return Parsed.Error.FORMAT
            if (host.length <= 253 && domain.matches(host)) {
                return if (scheme == "https") Parsed.Ok(Domain(host, port)) else Parsed.Error.HTTPS_REQUIRED
            }
            if (scheme != "http" || digits.isEmpty()) return Parsed.Error.FORMAT
            if (host.startsWith('[')) {
                val ip = host.drop(1).dropLast(1)
                // 安卓会把写错的数字地址拿去查域名，在主线程上直接闪退，所以先由 OkHttp 判断写法。
                val valid = "http://$host/".toHttpUrlOrNull() ?: return Parsed.Error.FORMAT
                val literal = InetAddress.getByName(valid.host)
                if (literal !is Inet6Address || !literal.address.copyOf(6).contentEquals(vpnPrefix)) return Parsed.Error.PUBLIC_IP
                return Parsed.Ok(Direct(ip, port, Via.TAILSCALE))
            }
            val ip = ipv4(host) ?: return Parsed.Error.FORMAT
            val via = when {
                tailscale.contains(ip) -> Via.TAILSCALE
                lan.any { it.contains(ip) } -> Via.LAN
                else -> return Parsed.Error.PUBLIC_IP
            }
            return Parsed.Ok(Direct(host, port, via))
        }
    }
}
