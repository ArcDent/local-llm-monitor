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
            Spacer(Modifier.height(16.dp))
            Field("管理 API 地址", "https://llm.example.com", {}, modifier = Modifier.k("field.0"),
                labelModifier = Modifier.k("field.0.label"))
            Spacer(Modifier.height(16.dp))
            Field("管理密钥", "", {}, password = true, placeholder = "llmon_ 开头",
                modifier = Modifier.k("field.1"), labelModifier = Modifier.k("field.1.label"))
            Spacer(Modifier.height(24.dp))
            Btn("连接", BtnKind.MAIN, {}, wide = true, modifier = Modifier.offset(x = shift.dp).k("act.0"))
        }
    }

    @Test fun controlsMatch() {
        var maxError = 0f
        for (width in listOf(360, 390, 430)) for (scale in listOf(1f, 1.3f)) for (dark in listOf(false, true)) {
            val field = Baseline.check("manual", width, scale, dark) { manual() }
            val note = Baseline.check("key", width, scale, dark, only = listOf("note.")) {
                Column(Modifier.padding(horizontal = 20.dp).padding(top = LocalInsets.current.top + 96.dp)) {
                    Note(Tone.BAD, "管理密钥不对或已吊销。请在网页新建一把。", Modifier.k("note.0")) {
                        Pill("更换管理密钥", onClick = {}, modifier = Modifier.k("note.0.act.0"),
                            textModifier = Modifier.k("note.0.act.0.text"))
                    }
                }
            }
            maxError = maxOf(maxError, field, note)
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
