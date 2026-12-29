package llmon.app.ui.settings

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.semantics.*
import androidx.compose.ui.state.ToggleableState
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
import llmon.app.ui.ops.rowPress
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
        BackBar("返回设置") { nav.back() }
            BasicText("通知", Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            BasicText("所有推理机器共用", Modifier.padding(top = 4.dp).k("sub"), style = type(13, 450, c.soft, leading = 1.54f))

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

            Column(Modifier.fillMaxWidth().padding(top = 20.dp)) {
                noticeKinds.forEachIndexed { idx, (kind, key, label) ->
                    val on = kind !in prefs.muted
                    val press = rememberPressProgress(targetKey = kind)
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 52.dp)
                            .let { if (idx > 0) it.edgeLine(c.line, top = true) else it }
                            .semantics(mergeDescendants = false) {
                                role = Role.Switch
                                toggleableState = ToggleableState(on)
                                contentDescription = "$label，${if (on) "已开启" else "已关闭"}"
                            }
                            .rowPress(press, Role.Switch) {
                                if (kind == AlertKind.HOT && on) nav.protect { editingTemp = false; send(Action.Mute(kind, on)) }
                                else send(Action.Mute(kind, on))
                            }
                            .k("switch.$key"),
                        Arrangement.spacedBy(12.dp),
                        Alignment.CenterVertically,
                    ) {
                        BasicText(label, Modifier.weight(1f).k("switch.$key.name"), style = type(14, 450, c.ink))
                        Toggle(on, Modifier.k("switch.$key.knob"))
                    }

                    if (kind == AlertKind.HOT) {
                        val slot: TempSlot = if (editingTemp) TempSlot.Edit(tempText, tempError) else TempSlot.View(prefs.hotAt, on)
                        Swap(slot, Modifier.fillMaxWidth(), key = { it is TempSlot.Edit }, immediate = tempError.isNotEmpty()) { s ->
                            val requester = remember { FocusRequester() }
                            when (s) {
                                is TempSlot.Edit -> InlineEdit(
                                    focusRequester = requester,
                                    inputModifier = Modifier.editFocus(requester, editingTemp),
                                    value = s.text,
                                    label = "提醒温度，°C",
                                    error = s.error,
                                    onChange = { if (editingTemp) { tempText = it; tempError = "" } },
                                    onCancel = { if (editingTemp) { editingTemp = false; tempError = "" } },
                                    onSave = { if (editingTemp) saveTemp() },
                                    numeric = true,
                                    topDivider = true,
                                )
                                is TempSlot.View -> {
                                    val tempPress = rememberPressProgress(s.on && !editingTemp, survivesClick = false)
                                    val fg = if (s.on) c.ink else c.soft
                                    Row(
                                        Modifier.fillMaxWidth().heightIn(min = 52.dp)
                                            .edgeLine(c.line, top = true)
                                            .semantics { contentDescription = "提醒温度 ${s.hotAt}°C" }
                                            .rowPress(tempPress) {
                                                tempText = prefs.hotAt.toString()
                                                tempError = ""
                                                editingTemp = true
                                            }
                                            .k("temp")
                                            .padding(start = 16.dp),
                                        Arrangement.spacedBy(12.dp),
                                        Alignment.CenterVertically,
                                    ) {
                                        Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
                                            BasicText("提醒温度", Modifier.k("temp.name"), style = type(14, 450, fg))
                                            Fold(!s.on) {
                                                BasicText("打开「显卡过热」后才能改", style = type(13, 450, c.soft, leading = 1.5f))
                                            }
                                        }
                                        BasicText("${s.hotAt}°C", Modifier.k("temp.value"), style = type(14, 450, fg))
                                        if (s.on) Icon(Glyph.EDIT)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
}
