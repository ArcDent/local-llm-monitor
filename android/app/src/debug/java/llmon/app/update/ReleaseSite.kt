package llmon.app.update

import android.content.Context
import android.provider.Settings

/** tools/update_test.sh 用它把发布页换成本机的小服务器，没设时照样用 GitHub。这个文件只进 debug 构建。 */
internal fun releaseSite(context: Context): ReleaseSite {
    val local = Settings.Global.getString(context.contentResolver, "llmon_test_releases") ?: return github
    return ReleaseSite("$local/releases") { false }
}
