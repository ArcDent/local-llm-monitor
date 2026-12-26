package llmon.app

import android.app.Application
import androidx.compose.runtime.Composable

/** 测试默认用它：不登记后台检查，窗口里的内容由测试自己放。 */
class BlankApp : Application(), AppHost {
    @Composable override fun Content() {}
}
