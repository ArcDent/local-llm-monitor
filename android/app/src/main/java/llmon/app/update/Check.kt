package llmon.app.update

import android.content.Context
import android.content.pm.PackageManager
import llmon.app.ui.UpdateStep
import llmon.app.ui.UpdateStep.*
import java.io.File
import java.io.IOException
import java.security.MessageDigest

internal object Check {
    private val entry = Regex("""([a-fA-F0-9]{64}) [ *]${Regex.escape(apkName)}""")

    fun sum(sums: String): String? = sums.lineSequence().mapNotNull { entry.matchEntire(it) }
        .singleOrNull()?.groupValues?.get(1)?.lowercase()

    fun matches(file: File, expected: String?): Boolean {
        if (expected == null) return false
        val digest = MessageDigest.getInstance("SHA-256")
        return try {
            file.forEachBlock { bytes, count -> digest.update(bytes, 0, count) }
            digest.digest().toHexString() == expected
        } catch (_: IOException) {
            false
        }
    }

    fun apk(context: Context, file: File, expected: String?): UpdateStep {
        val result = if (!matches(file, expected)) BAD_SUM else identity(context, file)
        if (result != READY) file.delete()
        return result
    }

    private fun identity(context: Context, file: File): UpdateStep {
        val pm = context.packageManager
        val flags = PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES.toLong())
        val candidate = pm.getPackageArchiveInfo(file.path, flags) ?: return BAD_SUM
        val installed = try {
            pm.getPackageInfo(context.packageName, flags)
        } catch (_: PackageManager.NameNotFoundException) {
            return BAD_SIGNATURE
        }
        if (candidate.packageName != context.packageName || candidate.longVersionCode <= installed.longVersionCode) return BAD_SUM
        // 只比较当前签名，不能拿签名轮换前的旧证书替代。
        val signers = installed.signingInfo?.apkContentsSigners?.toSet()
        return if (!signers.isNullOrEmpty() && signers == candidate.signingInfo?.apkContentsSigners?.toSet()) READY
        else BAD_SIGNATURE
    }
}
