package llmon.app

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class BaselineTest {
    @Composable
    private fun manual(shift: Int = 0) {
        Column(Modifier.padding(horizontal = 20.dp).padding(top = LocalInsets.current.top)) {
            Box(Modifier.height(48.dp), contentAlignment = Alignment.CenterStart) {
                IconBtn(Glyph.LEFT, "返回", {}, size = 20.dp, modifier = Modifier.offset(x = (-12).dp).k("back"))
            }
            Spacer(Modifier.height(4.dp))
            BasicText("手动填写", Modifier.k("title"), style = type(26, 550, leading = 1.31f))
            Spacer(Modifier.height(14.dp))
            Field("管理 API 地址", "https://llm.example.com", {}, modifier = Modifier.k("field.0"),
                labelModifier = Modifier.k("field.0.label"))
            Spacer(Modifier.height(14.dp))
            Field("管理密钥", "", {}, password = true, placeholder = "llmon_ 开头",
                modifier = Modifier.k("field.1"), labelModifier = Modifier.k("field.1.label"))
            Spacer(Modifier.height(20.dp))
            Btn("连接", BtnKind.MAIN, {}, wide = true, modifier = Modifier.offset(x = shift.dp).k("act.0"))
        }
    }

    @Test fun controlsMatch() {
        var maxError = 0f
        for (width in listOf(360, 390, 430)) for (scale in listOf(1f, 1.3f)) for (dark in listOf(false, true)) {
            val field = Baseline.check("manual", width, scale, dark) { manual() }
            val noteTop = if (scale == 1f) 202.dp else 214.5.dp
            val note = Baseline.check("verify", width, scale, dark, only = listOf("note.")) {
                Column(Modifier.padding(horizontal = 20.dp).padding(top = LocalInsets.current.top + noteTop)) {
                    Note(Tone.WARN, "这把管理密钥可以看状态和启停；改端口、开启生产和模型管理需要「完全」权限。", Modifier.k("note.0"))
                }
            }
            val readonlyNote = Baseline.check("readonly", width, scale, dark, only = listOf("note.")) {
                Column(Modifier.padding(horizontal = 20.dp).padding(top = LocalInsets.current.top + noteTop)) {
                    Note(Tone.WARN, "这把管理密钥只能查看状态和日志，不能启停或修改配置。", Modifier.k("note.0"))
                }
            }
            maxError = maxOf(maxError, field, note, readonlyNote)
        }
        println("文字宽度最大绝对误差 ${maxError}dp")
    }

    @Test fun shiftIsReported() {
        val failure = assertThrows(AssertionError::class.java) {
            Baseline.check("manual", 390, 1f, only = listOf("act.")) { manual(3) }
        }
        val report = failure.message!!
        assertTrue(report, report.contains("manual 390x1 act.0 x") && report.contains("差 3"))
    }
}
