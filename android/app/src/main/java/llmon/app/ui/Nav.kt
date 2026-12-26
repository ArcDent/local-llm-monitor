package llmon.app.ui

/** 走到哪个画面了。只有界面自己关心，不存盘。 */
enum class Tab { DASH, GPU, SET }

sealed interface Sub {
    data class MachinePage(val machineId: String) : Sub
    data object NoticePage : Sub
}

data class Place(val tab: Tab = Tab.DASH, val detail: String? = null, val sub: Sub? = null, val machinesMenu: Boolean = false)
