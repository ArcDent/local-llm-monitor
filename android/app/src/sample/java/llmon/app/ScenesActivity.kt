package llmon.app

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import llmon.app.ui.parts.BackBar
import llmon.app.ui.parts.edgeLine
import llmon.app.ui.theme.*

class ScenesActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val app = application as? SampleApp ?: run { finish(); return }
        val scenes = app.source.listScenes()
        val active = app.source.currentScene
        val grouped = scenes.groupBy { it.group }

        setContent {
            val state by app.source.state.collectAsState()
            val dark = lookIsDark(state.prefs.look, isSystemInDarkTheme())
            val topInset = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
            val bottomInset = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
            LlmonTheme(dark) {
                val c = LocalColors.current
                Column(
                    Modifier.fillMaxSize().background(c.page)
                        .verticalScroll(rememberScrollState())
                        .padding(start = 20.dp, end = 20.dp, top = topInset, bottom = bottomInset + 24.dp),
                ) {
                    BackBar("返回") { finish() }
                    BasicText("换场景", style = type(26, 550, c.ink, leading = 1.31f))
                    grouped.forEach { (group, items) ->
                        BasicText(
                            group.ifEmpty { "其他" },
                            Modifier.padding(top = 24.dp, bottom = 4.dp),
                            style = type(13, 500, c.soft, leading = 1.54f),
                        )
                        items.forEachIndexed { idx, meta ->
                            val selected = meta.id == active
                            val source = remember { MutableInteractionSource() }
                            val pressed by source.collectIsPressedAsState()
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 52.dp)
                                    .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                                    .background(if (pressed) c.wash else Color.Transparent)
                                    .semantics { contentDescription = "${meta.name}，${meta.id}" }
                                    .clickable(source, null, role = Role.Button) {
                                        app.selectScene(meta.id)
                                        startActivity(
                                            Intent(this@ScenesActivity, MainActivity::class.java)
                                                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                                        )
                                        finish()
                                    }
                                    .padding(vertical = 8.dp),
                                Arrangement.spacedBy(12.dp),
                                Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    BasicText(meta.name, style = type(15, 600, c.ink))
                                    BasicText(meta.id, style = type(13, 450, c.soft, leading = 1.45f))
                                }
                                if (selected) Icon(Glyph.CHECK, 16.dp, c.ink)
                            }
                        }
                    }
                }
            }
        }
    }
}
