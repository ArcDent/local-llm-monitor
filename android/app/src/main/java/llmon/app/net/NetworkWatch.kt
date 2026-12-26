package llmon.app.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network as Handle
import android.net.NetworkCapabilities
import android.net.NetworkCapabilities.*
import android.net.NetworkRequest
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import llmon.app.core.Network
import llmon.app.core.Networks
import llmon.app.core.Subnet
import java.net.Inet4Address
import java.util.concurrent.atomic.AtomicLong

data class NetworkState(val id: Long, val networks: Networks, val network: Network)

private val generation = AtomicLong()

private fun LinkProperties.subnets() = linkAddresses.mapNotNull {
    val address = it.address as? Inet4Address ?: return@mapNotNull null
    Subnet(address.hostAddress ?: return@mapNotNull null, it.prefixLength)
}

class NetworkWatch(context: Context) : AutoCloseable {
    private val manager = requireNotNull(context.getSystemService(ConnectivityManager::class.java))
    private val lan = attached().toMutableMap()
    private var current = manager.activeNetwork
    private var capabilities = current?.let(manager::getNetworkCapabilities)
    private val changes = MutableStateFlow(snapshot())
    val state = changes.asStateFlow()

    // 回调要过一会儿才来。后台检查一启动就要选地址，等不到就会把局域网地址都当成够不着。
    @Suppress("DEPRECATION")
    private fun attached(): Map<Handle, List<Subnet>> = manager.allNetworks.filter {
        val caps = manager.getNetworkCapabilities(it) ?: return@filter false
        caps.hasCapability(NET_CAPABILITY_NOT_VPN) && (caps.hasTransport(TRANSPORT_WIFI) || caps.hasTransport(TRANSPORT_ETHERNET))
    }.associateWith { manager.getLinkProperties(it)?.subnets().orEmpty() }

    private fun snapshot(): NetworkState {
        val caps = capabilities
        val network = when {
            current == null -> Network.NONE
            caps?.hasTransport(TRANSPORT_CELLULAR) == true -> Network.CELLULAR
            else -> Network.WIFI
        }
        val networks = Networks(current != null, caps?.hasTransport(TRANSPORT_VPN) == true, lan.values.flatten())
        return NetworkState(generation.incrementAndGet(), networks, network)
    }

    private val default = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Handle, caps: NetworkCapabilities) {
            val changed = current != network
            current = network
            capabilities = caps
            val next = snapshot()
            val previous = changes.value
            // 信号强弱的变化不应该让已停用的地址重新参与选择。
            if (changed || next.networks != previous.networks || next.network != previous.network) changes.value = next
        }

        override fun onLost(network: Handle) {
            if (network != current) return
            current = null
            capabilities = null
            changes.value = snapshot()
        }
    }

    private val physical = object : ConnectivityManager.NetworkCallback() {
        override fun onLinkPropertiesChanged(network: Handle, properties: LinkProperties) {
            val subnets = properties.subnets()
            if (lan.put(network, subnets) != subnets) changes.value = snapshot()
        }

        override fun onLost(network: Handle) {
            if (lan.remove(network) != null) changes.value = snapshot()
        }
    }

    init {
        manager.registerDefaultNetworkCallback(default)
        // VPN 是默认网络时，它的地址不是 Wi-Fi 网卡所在的局域网网段。
        val request = NetworkRequest.Builder().addTransportType(TRANSPORT_WIFI)
            .addTransportType(TRANSPORT_ETHERNET).addCapability(NET_CAPABILITY_NOT_VPN).build()
        manager.registerNetworkCallback(request, physical)
    }

    override fun close() {
        manager.unregisterNetworkCallback(physical)
        manager.unregisterNetworkCallback(default)
    }
}
