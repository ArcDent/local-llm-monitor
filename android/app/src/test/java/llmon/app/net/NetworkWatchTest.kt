package llmon.app.net

import android.net.ConnectivityManager
import android.net.LinkAddress
import android.net.LinkProperties
import android.net.NetworkCapabilities
import java.net.InetAddress
import llmon.app.core.Subnet
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowNetwork
import org.robolectric.shadows.ShadowNetworkCapabilities
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter

@RunWith(RobolectricTestRunner::class)
class NetworkWatchTest {
    // 后台检查刚启动时还没有收到任何系统回调。
    @Test fun knowsTheLanBeforeAnyCallback() {
        val app = RuntimeEnvironment.getApplication()
        val shadow = shadowOf(app.getSystemService(ConnectivityManager::class.java))
        shadow.clearAllNetworks()
        val wifi = ShadowNetwork.newInstance(7)
        val caps = ShadowNetworkCapabilities.newInstance()
        shadowOf(caps).addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
        shadowOf(caps).addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
        val link = ReflectionHelpers.callConstructor(LinkAddress::class.java,
            ClassParameter.from(InetAddress::class.java, InetAddress.getByName("192.168.1.8")), ClassParameter.from(Int::class.java, 24))
        val properties = LinkProperties().apply { setLinkAddresses(listOf(link)) }
        shadow.addNetwork(wifi, null)
        shadow.setNetworkCapabilities(wifi, caps)
        shadow.setLinkProperties(wifi, properties)
        NetworkWatch(app).use { assertEquals(listOf(Subnet("192.168.1.8", 24)), it.state.value.networks.lan) }
    }
}
