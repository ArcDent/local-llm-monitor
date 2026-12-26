package llmon.app.ui.settings

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import llmon.app.core.Address
import llmon.app.core.Machine
import llmon.app.core.Parsed
import llmon.app.core.Scope
import llmon.app.core.Words
import llmon.app.ui.Action
import llmon.app.ui.bind.scanStep
import llmon.app.ui.board.isOffline
import llmon.app.ui.board.troubleDetail
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.k
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private sealed interface AddrEdit {
    val text: String
    val original: String
    val error: String
    /** 认原来的地址，不认第几个：编辑期间撤销上一步，顺序会变。 */
    data class Existing(override val text: String, override val original: String, override val error: String = "") : AddrEdit
    data class New(override val text: String = "https://", override val original: String = "https://", override val error: String = "") : AddrEdit
}

private fun scopeLabel(scope: Scope): String = when (scope) {
    Scope.READ -> "只读"
    Scope.FULL -> "完全"
    Scope.OPERATE -> "看和启停"
}

@Composable
fun MachinePage(machine: Machine, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val c = LocalColors.current
    val clock = LocalClock.current
    val context = LocalContext.current
    val now = clock.millis()
    val lateCheck = now - machine.checkedAt > 45 * 60_000L
    val offline = machine.isOffline()

    var edit by remember(machine.id) { mutableStateOf<AddrEdit?>(null) }
    var menuFor by remember(machine.id) { mutableStateOf<String?>(null) }
    var lastMenuFor by remember(machine.id) { mutableStateOf("") }
    var menuAnchor by remember { mutableStateOf(Rect.Zero) }
    var askUnbind by remember(machine.id) { mutableStateOf(false) }

    val isDirty = edit != null && edit!!.text != edit!!.original
    DisposableEffect(isDirty) {
        nav.dirty = isDirty
        onDispose { nav.dirty = false }
    }

    // 撤销掉的正好是在编辑的那个，编辑框也跟着收起。
    val gone = (edit as? AddrEdit.Existing)?.let { e -> machine.addresses.none { it.url == e.original } } == true
    LaunchedEffect(gone) { if (gone) edit = null }

    // 没改动时系统返回先收起编辑框；有未保存改动时交给 Frame 弹「放弃改动」。
    BackHandler(enabled = edit != null && !isDirty && menuFor == null && !askUnbind) { edit = null }

    fun saveEdit() {
        val current = edit ?: return
        if (current is AddrEdit.Existing && !isDirty) {
            edit = null
            return
        }
        val raw = current.text.trim()
        val parsed = if (raw.isEmpty()) null else Address.parse(raw)
        val normalized = (parsed as? Parsed.Ok)?.address?.url
        fun canonical(url: String) = (Address.parse(url) as? Parsed.Ok)?.address?.url ?: url
        val err = when {
            raw.isEmpty() -> "请填写地址"
            parsed == Parsed.Error.PUBLIC_IP -> "不能用公网 IP，请改用域名"
            normalized == null -> "要写成 http://地址:端口 或 https://域名"
            machine.addresses.any { canonical(it.url) == normalized && !(current is AddrEdit.Existing && it.url == current.original) } -> "已经有这个地址了"
            else -> ""
        }
        if (err.isNotEmpty()) {
            edit = when (current) {
                is AddrEdit.Existing -> current.copy(error = err)
                is AddrEdit.New -> current.copy(error = err)
            }
            return
        }
        val url = normalized!!
        val urls = machine.addresses.map { it.url }
        when (current) {
            is AddrEdit.Existing -> send(Action.SaveAddresses(machine.id, urls.map { if (it == current.original) url else it }, "已改地址"))
            is AddrEdit.New -> send(Action.SaveAddresses(machine.id, urls + url, "已添加地址"))
        }
        edit = null
    }

    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.MachinePage(machine.id)) {
            BackBar("返回设置") { nav.back() }
            BasicText(machine.name.wrappable(), Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
            BasicText(
                buildAnnotatedString {
                    append("${scopeLabel(machine.scope)} · ${machine.version}")
                    if (lateCheck) {
                        withStyle(SpanStyle(color = c.warnFg)) { append("，${Words.ago(machine.checkedAt, now)}没检查") }
                    }
                },
                Modifier.padding(top = 4.dp).k("sub"),
                style = type(13, 450, c.soft, leading = 1.54f),
            )

            val specific = troubleDetail(machine)
            if (specific != null) {
                Note(specific.first, specific.second, Modifier.k("note.0"))
                Spacer(Modifier.height(14.dp))
            } else if (offline) {
                Note(
                    Tone.BAD,
                    "所有地址都连不上 ${machine.name}。上次连接成功是 ${Words.clock(machine.staleSince ?: machine.checkedAt, clock.zone)}。",
                    Modifier.k("note.0"),
                )
                Spacer(Modifier.height(14.dp))
            }

            Column(Modifier.fillMaxWidth().padding(top = 32.dp)) {
                BasicText("地址", Modifier.padding(bottom = 4.dp).k("cap.0"), style = type(13, 500, c.soft, leading = 1.54f))
                Column(Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 12.dp)) {
                    machine.addresses.forEachIndexed { i, addr ->
                        val cur = edit
                        if (cur is AddrEdit.Existing && cur.original == addr.url) {
                            InlineEdit(
                                value = cur.text,
                                label = "地址",
                                error = cur.error,
                                onChange = { edit = cur.copy(text = it, error = "") },
                                onCancel = { edit = null },
                                onSave = ::saveEdit,
                                topDivider = i > 0,
                            )
                        } else {
                            AddrRow(
                                addr = addr,
                                using = !offline && i == machine.route,
                                index = i,
                                topDivider = i > 0,
                                editable = true,
                                showMore = machine.addresses.size > 1,
                                onEdit = { if (!isDirty) edit = AddrEdit.Existing(addr.url, addr.url) },
                                onMore = { rect -> menuAnchor = rect; lastMenuFor = addr.url; menuFor = addr.url },
                            )
                        }
                    }
                    val adding = edit as? AddrEdit.New
                    if (adding != null) {
                        InlineEdit(
                            value = adding.text,
                            label = "新地址",
                            error = adding.error,
                            onChange = { edit = adding.copy(text = it, error = "") },
                            onCancel = { edit = null },
                            onSave = ::saveEdit,
                            topDivider = machine.addresses.isNotEmpty(),
                        )
                    }
                }
                if (edit !is AddrEdit.New && machine.addresses.size < 5) {
                    Pill(
                        "添加地址",
                        onClick = { if (!isDirty) edit = AddrEdit.New() },
                        modifier = Modifier.k("addr.add"),
                        textModifier = Modifier.k("addr.add.text"),
                    )
                }
            }

            Column(Modifier.fillMaxWidth().padding(top = 32.dp)) {
                val rekeySource = remember { MutableInteractionSource() }
                val rekeyPressed by rekeySource.collectIsPressedAsState()
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp)
                        .background(if (rekeyPressed) c.wash else Color.Transparent)
                        .semantics { contentDescription = "更换管理密钥" }
                        .clickable(rekeySource, null, role = Role.Button) { send(Action.StartBinding(scanStep(context), rekey = machine.id)) }
                        .k("rekey"),
                    Arrangement.SpaceBetween,
                    Alignment.CenterVertically,
                ) {
                    BasicText("更换管理密钥", Modifier.k("rekey.name"), style = type(14, 450, c.ink))
                    Box(Modifier.padding(end = 2.dp)) { Icon(Glyph.RIGHT, 16.dp, c.soft) }
                }

                val unbindSource = remember { MutableInteractionSource() }
                val unbindPressed by unbindSource.collectIsPressedAsState()
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp)
                        .edgeLine(c.line, top = true)
                        .background(if (unbindPressed) c.wash else Color.Transparent)
                        .semantics { contentDescription = "解除绑定" }
                        .clickable(unbindSource, null, role = Role.Button) { askUnbind = true }
                        .k("unbind"),
                    Arrangement.Start,
                    Alignment.CenterVertically,
                ) {
                    BasicText("解除绑定", Modifier.k("unbind.name"), style = type(14, 450, c.badFg))
                }
            }
        }

        // 也认地址，不认第几个。菜单收起的动画里还要画原来那几项。
        val idx = machine.addresses.indexOfFirst { it.url == (menuFor ?: lastMenuFor) }
        val menuOpen = menuFor != null && idx >= 0
        val density = LocalDensity.current
        val topPx = (menuAnchor.bottom + with(density) { 6.dp.toPx() }).roundToInt()
        AnimatedPopMenu(
            open = menuOpen,
            onDismiss = { menuFor = null },
            modifier = Modifier.align(Alignment.TopEnd)
                .padding(end = 12.dp)
                .offset { IntOffset(0, topPx) },
        ) {
            if (idx in machine.addresses.indices) {
                val urls = machine.addresses.map { it.url }
                fun move(to: Int, said: String) {
                    val next = urls.toMutableList()
                    val item = next.removeAt(idx)
                    next.add(to, item)
                    menuFor = null
                    send(Action.SaveAddresses(machine.id, next, said))
                }
                if (idx > 0) MenuItem({ move(0, "已移到最前") }) { BasicText("移到最前", style = type(14, 450, c.ink)) }
                if (idx > 1) MenuItem({ move(idx - 1, "已上移") }) { BasicText("上移", style = type(14, 450, c.ink)) }
                if (urls.size > 1) {
                    MenuItem({
                        menuFor = null
                        send(Action.SaveAddresses(machine.id, urls.filterIndexed { k, _ -> k != idx }, "已删除地址"))
                    }) { BasicText("删除", style = type(14, 450, c.badFg)) }
                }
            }
        }

        if (askUnbind) {
            SureSheet(
                label = "解除绑定",
                title = "解除与 ${machine.name} 的绑定？",
                text = "手机会删除保存的地址和管理密钥，不再检查这台推理机器。生产实例继续运行，管理密钥不会被吊销。",
                confirmLabel = "解除绑定",
                onDismiss = { askUnbind = false },
                onConfirm = {
                    askUnbind = false
                    // 没保存的地址跟着一起不要了，不用再问。
                    edit = null
                    nav.dirty = false
                    send(Action.Unbind(machine.id))
                    nav.back()
                },
            )
        }
    }
}
