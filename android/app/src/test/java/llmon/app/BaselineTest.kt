package llmon.app

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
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
        Column(Modifier.padding(horizontal = PageEdge).padding(top = LocalInsets.current.top)) {
            BackBar("返回") {}
            BasicText("手动填写", Modifier.padding(4.dp).k("title"), style = lineType(22, 28, 600))
            Spacer(Modifier.height(12.dp))
            Field("管理 API 地址", "", {}, placeholder = "https://llm.example.com", modifier = Modifier.k("field.0"),
                labelModifier = Modifier.k("field.0.label"))
            Spacer(Modifier.height(14.dp))
            Field("管理密钥", "", {}, password = true, placeholder = "llmon_ 开头",
                modifier = Modifier.k("field.1"), labelModifier = Modifier.k("field.1.label"))
            Spacer(Modifier.height(20.dp))
            Btn("连接", BtnKind.MAIN, {}, wide = true, modifier = Modifier.offset(x = shift.dp).k("act.0"))
        }
    }

    @Test fun toleranceIsOnlyForMixedColors() {
        val c = Colors.light
        val oneOff = c.ink.copy(red = c.ink.red + 1f / 255)
        assertFalse(matchesColor("ink", oneOff, c))
        val mixed = "rgb(10, 20, 30)|rgb(40, 50, 60)"
        assertTrue(matchesColor(mixed, css("rgb(9, 21, 29)"), c))
        assertTrue(matchesColor(mixed, css("rgb(41, 49, 61)"), Colors.dark))
        assertFalse(matchesColor(mixed, css("rgb(10, 22, 30)"), c))
    }

    @Test fun controlsMatch() {
        var maxError = 0f
        for (width in listOf(360, 390, 430)) for (scale in listOf(1f, 1.3f)) for (dark in listOf(false, true)) {
            val field = Baseline.check("manual", width, scale, dark) { manual() }
            // 核对页标题有上下各 4dp 内距，提示和两行核对信息相隔 12dp。
            val row = 14 * 1.571f * scale + 20
            val noteTop = (52 + 8 + kotlin.math.ceil(28 * scale) + 20 + 2 * maxOf(48f, row) + 12).dp
            val note = Baseline.check("verify", width, scale, dark, only = listOf("note.")) {
                Column(Modifier.padding(horizontal = PageEdge).padding(top = LocalInsets.current.top + noteTop)) {
                    Note(null, "这把管理密钥可以看状态和启停；改端口、开启生产和模型管理需要「完全」权限。", Modifier.k("note.0"))
                }
            }
            val readonlyNote = Baseline.check("readonly", width, scale, dark, only = listOf("note.")) {
                Column(Modifier.padding(horizontal = PageEdge).padding(top = LocalInsets.current.top + noteTop)) {
                    Note(null, "这把管理密钥只能查看状态和日志，不能启停或修改配置。", Modifier.k("note.0"))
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
