package llmon.app.watch

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.io.IOException
import java.util.concurrent.TimeUnit
import llmon.app.llmon

private const val name = "check"

internal fun schedule(context: Context, enabled: Boolean) {
    val work = WorkManager.getInstance(context)
    if (enabled) {
        // 没网也要执行，让连续失败次数归零。
        val request = PeriodicWorkRequestBuilder<CheckWorker>(15, TimeUnit.MINUTES).build()
        work.enqueueUniquePeriodicWork(name, ExistingPeriodicWorkPolicy.KEEP, request)
    } else {
        work.cancelUniqueWork(name)
    }
}

class CheckWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = try {
        applicationContext.llmon.checkAll()
        Result.success()
    } catch (_: IOException) {
        Result.failure()
    }
}
