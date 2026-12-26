package llmon.app.update

import android.content.Context
import android.content.SharedPreferences
import android.os.SystemClock
import android.system.ErrnoException
import android.system.OsConstants
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import llmon.app.core.Network
import llmon.app.ui.UpdateStep
import llmon.app.ui.UpdateStep.*
import okhttp3.Call
import okhttp3.Response
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

class Download(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        // 只有本进程中用户点过的那次请求才有权读网络。进程重建时磁盘记录已是 CUT。
        withContext(Dispatchers.Main.immediate) { Updater.current?.runDownload(id, runAttemptCount) }
        return Result.success()
    }
}

internal fun IOException.noSpace() = (cause as? ErrnoException)?.errno == OsConstants.ENOSPC ||
    message?.contains("ENOSPC") == true

internal class Transfer(
    private val source: Releases, private val release: Release, private val file: File,
    private val prefs: SharedPreferences, private val cellular: Boolean,
) {
    @Volatile private var stopped: UpdateStep? = null
    private var call: Call? = null

    fun network(now: Network) {
        if (now == Network.NONE) stop(CUT)
        if (now == Network.CELLULAR && !cellular) stop(PAUSED)
    }

    @Synchronized fun stop(step: UpdateStep) {
        if (stopped == null) stopped = step
        call?.cancel()
    }

    @Synchronized private fun watch(next: Call) {
        call = next
        if (stopped != null) next.cancel()
    }

    suspend fun fetch(progress: (Long) -> Unit): UpdateStep {
        stopped?.let { return it }
        val offset = file.length()
        if (offset == release.size) return VERIFYING
        val validator = prefs.getString("validator", null)
        try {
            source.apk(release.tag, offset, validator, ::watch).use {
                when {
                    it.code == 200 -> return save(it, 0, progress)
                    it.code == 206 && offset > 0 && validator != null &&
                        it.header("Content-Range") == "bytes $offset-${release.size - 1}/${release.size}" &&
                        (it.validator() ?: validator) == validator -> return save(it, offset, progress)
                    it.code != 416 && it.code != 206 -> return CUT
                }
            }
            // 旧断点无效时重新请求整个文件，不把两份内容拼在一起。
            source.apk(release.tag, 0, null, ::watch).use {
                return if (it.code == 200) save(it, 0, progress) else CUT
            }
        } catch (e: IOException) {
            return stopped ?: if (e.noSpace()) NO_SPACE else CUT
        }
    }

    private fun Response.validator() = header("ETag")?.takeUnless { it.startsWith("W/") } ?: header("Last-Modified")

    private suspend fun save(response: Response, offset: Long, progress: (Long) -> Unit): UpdateStep {
        val length = response.body.contentLength()
        val total = if (length >= 0) offset + length else release.size
        if (file.parentFile!!.usableSpace < total - offset) return NO_SPACE
        // 和取消共用锁，避免取消删掉文件后，迟到的响应又创建它。
        val out = synchronized(this) {
            stopped?.let { return it }
            val stream = FileOutputStream(file, offset > 0)
            if (offset == 0L) prefs.edit().putString("validator", response.validator()).apply()
            stream
        }
        var got = offset
        var last = 0L
        out.use {
            val input = response.body.byteStream()
            val buffer = ByteArray(64 * 1024)
            while (true) {
                currentCoroutineContext().ensureActive()
                stopped?.let { return it }
                val count = input.read(buffer)
                if (count == -1) break
                out.write(buffer, 0, count)
                got += count
                val now = SystemClock.elapsedRealtime()
                if (now - last >= 100) {
                    progress(got)
                    last = now
                }
            }
        }
        return stopped ?: if (got == total) VERIFYING else CUT
    }
}
