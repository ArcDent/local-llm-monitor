package llmon.app.ui

import llmon.app.ui.frame.Nav

/** 走到哪个画面了。只有界面自己关心，不存盘。 */
enum class Tab { DASH, OPS, GPU, SET }

sealed interface Sub {
    data class MachinePage(val machineId: String) : Sub
    data object NoticePage : Sub
    data object Launch : Sub
    data object Forward : Sub
    data class Models(val initialSegment: String = "weights") : Sub
    data class Frameworks(val initialSegment: String = "reg") : Sub
    data object Takeover : Sub
    data object Autostart : Sub
    data object Tasks : Sub
}

data class Place(
    val tab: Tab = Tab.DASH,
    val detail: String? = null,
    val detailTab: String = "over",
    val sub: Sub? = null,
    val machinesMenu: Boolean = false,
) {
    // 共享场景仍按原来的四个位置参数恢复画面。
    constructor(tab: Tab, detail: String?, sub: Sub?, machinesMenu: Boolean) : this(tab, detail, "over", sub, machinesMenu)
}

/** 只纳入能用系统返回关闭的面板；名称和页面内的状态一一对应。 */
enum class BackPanel { metricsDetail, metricsPicker, instanceLog }

data class PortLocateIntent(
    val machineId: String, val instanceId: String, val pageGeneration: Long, val requestId: Long,
    val segment: String = "cfg",
)

internal interface NavigationOwner { var visibleNav: Nav? }
