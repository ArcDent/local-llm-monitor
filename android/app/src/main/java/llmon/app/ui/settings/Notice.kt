package llmon.app.ui.settings

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import llmon.app.core.AlertKind
import llmon.app.core.Prefs
import llmon.app.ui.Action
import llmon.app.ui.SystemPage
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.k
import llmon.app.ui.ops.editFocus
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private val noticeKinds = listOf(
    Triple(AlertKind.FAILED, "failed", "启动失败"),
    Triple(AlertKind.CRASH_LOOP, "crash", "反复崩溃"),
    Triple(AlertKind.EXITED, "exited", "意外退出"),
    Triple(AlertKind.QUEUE, "queue", "排队"),
    Triple(AlertKind.SLOW, "slow", "首 token 延迟变慢"),
    Triple(AlertKind.HOT, "hot", "显卡过热"),
    Triple(AlertKind.LOST, "lost", "连不上推理机器"),
)

private sealed interface TempSlot {
    data class View(val hotAt: Int, val on: Boolean) : TempSlot
    data class Edit(val text: String, val error: String) : TempSlot
}

@Composable
fun NoticePage(prefs: Prefs, noticesAllowed: Boolean, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val c = LocalColors.current
    var editingTemp by remember { mutableStateOf(false) }
    var tempText by remember { mutableStateOf("") }
    var tempError by remember { mutableStateOf("") }

    val isDirty = editingTemp && tempText != prefs.hotAt.toString()
    DisposableEffect(editingTemp, isDirty) {
        nav.dirty = isDirty
        if (editingTemp) nav.setEditor { editingTemp = false; tempError = "" }
        onDispose { nav.dirty = false; nav.setEditor(null) }
    }

    fun saveTemp() {
        val trimmed = tempText.trim()
        val n = trimmed.toIntOrNull()
        if (n == null || n !in 50..110) {
            tempError = "填 50 到 110 之间的数"
            return
        }
        if (n != prefs.hotAt) send(Action.HotAt(n))
        editingTemp = false
        tempError = ""
    }

    PageColumn(Page.NoticePage) {
        BackBar("返回设置", "通知") { nav.back() }
        Spacer(Modifier.height(8.dp))
        if (!noticesAllowed) {
            Note(Tone.WARN, "系统没有允许这个软件发通知，下面的开关暂时不起作用。", Modifier.k("note.0")) {
                Pill(
                    "去系统设置",
                    onClick = { send(Action.OpenSystemSettings(SystemPage.NOTICES)) },
                    modifier = Modifier.k("note.0.act.0"),
                    textModifier = Modifier.k("note.0.act.0.text"),
                )
            }
            Spacer(Modifier.height(14.dp))
        }

        Group(tag = "group.0") {
            for ((kind, key, label) in noticeKinds) {
                val on = kind !in prefs.muted
                SwitchRow(label, on, {
                    if (kind == AlertKind.HOT && on) nav.protect { editingTemp = false; send(Action.Mute(kind, on)) }
                    else send(Action.Mute(kind, on))
                }, "switch.$key")
                if (kind == AlertKind.HOT) {
                    val slot: TempSlot = if (editingTemp) TempSlot.Edit(tempText, tempError) else TempSlot.View(prefs.hotAt, on)
                    Swap(slot, Modifier.fillMaxWidth(), key = { it is TempSlot.Edit }, immediate = tempError.isNotEmpty()) { s ->
                        val requester = remember { FocusRequester() }
                        when (s) {
                            is TempSlot.Edit -> InlineEdit(
                                modifier = Modifier.padding(horizontal = 16.dp),
                                focusRequester = requester,
                                inputModifier = Modifier.editFocus(requester, editingTemp),
                                value = s.text,
                                label = "提醒温度，°C",
                                error = s.error,
                                onChange = { if (editingTemp) { tempText = it; tempError = "" } },
                                onCancel = { if (editingTemp) { editingTemp = false; tempError = "" } },
                                onSave = { if (editingTemp) saveTemp() },
                                numeric = true,
                                topDivider = false,
                            )
                            is TempSlot.View -> {
                                val tempPress = rememberPressProgress(s.on && !editingTemp, survivesClick = false)
                                val fg = if (s.on) c.ink else c.soft
                                Row(
                                    Modifier.fillMaxWidth().heightIn(min = 56.dp)
                                        .semantics { contentDescription = "提醒温度 ${s.hotAt}°C" }
                                        .pressFeedback(tempPress) {
                                            tempText = prefs.hotAt.toString()
                                            tempError = ""
                                            editingTemp = true
                                        }
                                        .pressFill(tempPress, c.ink.copy(alpha = 0f), c.ink).k("temp").padding(horizontal = 16.dp),
                                    Arrangement.spacedBy(12.dp),
                                    Alignment.CenterVertically,
                                ) {
                                    Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
                                        BasicText("提醒温度", Modifier.k("temp.name"), style = lineType(15, 22, 500, fg))
                                        Fold(!s.on) {
                                            BasicText("打开「显卡过热」后才能改", style = lineType(13, 20, color = c.soft))
                                        }
                                    }
                                    BasicText("${s.hotAt}°C", Modifier.k("temp.value"), style = lineType(13, 18, color = c.soft))
                                    if (s.on) Icon(Glyph.EDIT, 16.dp, c.soft)
                                }
                            }
                        }
                    }
                }
            }
        }
        BasicText("所有推理机器共用", Modifier.padding(top = 6.dp, start = 4.dp).k("sub"), style = lineType(13, 20, color = c.soft))
    }
}
