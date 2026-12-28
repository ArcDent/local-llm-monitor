package llmon.app.ui.board

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.zIndex
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.launch
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.bind.scanStep
import llmon.app.ui.draw.Lane
import llmon.app.ui.draw.Pour
import llmon.app.ui.draw.Stream
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.anchor
import llmon.app.ui.frame.speedScale
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

@Composable
fun BoardPage(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val machine = state.machine
    var focusModelId by remember(machine?.id) { mutableStateOf<String?>(null) }
    var pickerOpen by remember(machine?.id) { mutableStateOf(false) }
    var expandedMetric by remember(machine?.id) { mutableStateOf<MetricId?>(null) }
    var modelsMenuOpen by remember(machine?.id) { mutableStateOf(false) }
    var modelsMenuAnchorY by remember(machine?.id) { mutableFloatStateOf(0f) }

    LaunchedEffect(nav.openMetricPicker) {
        if (nav.openMetricPicker) {
            pickerOpen = true
            nav.openMetricPicker = false
        }
    }

    val running = remember(machine?.instances) { machine?.running.orEmpty() }
    if (focusModelId != null && running.none { it.id == focusModelId }) {
        focusModelId = null
    }
    if (expandedMetric != null && expandedMetric !in state.prefs.metrics) {
        expandedMetric = null
    }
    if (modelsMenuOpen && running.size < 4) {
        modelsMenuOpen = false
    }

    BackHandler(
        enabled = nav.place == Place(Tab.DASH) && state.ask == null && !nav.place.machinesMenu &&
            !modelsMenuOpen && (expandedMetric != null || pickerOpen),
    ) {
        expandedMetric = null
        pickerOpen = false
    }

    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.Dash, onRefresh = { send(Action.Retry) }) {
            if (machine == null) return@PageColumn
            val c = LocalColors.current
            val now = LocalClock.current.millis()
            val bigFont = LocalDensity.current.fontScale > 1.15f
            var addrsOpen by remember(machine.id) { mutableStateOf(false) }
            var pastOpen by remember(machine.id) { mutableStateOf(false) }
            var query by remember(machine.id) { mutableStateOf("") }
            var onlyAlerts by remember(machine.id) { mutableStateOf(false) }

            MachineHead(
                machine = machine,
                many = state.machines.size > 1,
                addrsOpen = addrsOpen,
                onToggleAddrs = { addrsOpen = !addrsOpen },
                onOpenMachines = { nav.machinesMenu(true) },
            )
            if (machine.loading) {
                BasicText(
                    "正在连接 ${machine.name}",
                    Modifier.padding(vertical = 48.dp).k("empty.0"),
                    style = type(14, 450, c.soft),
                )
                return@PageColumn
            }

            val board = remember(machine, now, state.machines) { Board.of(machine, now, state.machines) }
            val late = machine.isOffline()
            val dimInk = if (late) c.soft else c.ink
            val visibleAlerts = machine.alerts.filter { a ->
                if (a.kind == AlertKind.HOT) {
                    val temp = machine.gpus.find { it.index == a.gpuIndex }?.temperature
                    temp != null && temp >= state.prefs.hotAt
                } else true
            }
            val streamHeight = when {
                running.size >= 4 -> 108.dp
                running.isEmpty() && visibleAlerts.isNotEmpty() -> 108.dp
                bigFont -> 176.dp
                else -> 160.dp
            }

            LostSection(machine, onShowAddrs = { addrsOpen = true }, send = send)
            TodoSection(machine.id, visibleAlerts, board, nav::show, nav::openDetail) {
                nav.machinesMenu(true)
            }
            // 启动就连不上且没有上次数据时，不把空列表误写成「还没有生产实例」或 0。
            if (machine.neverRead()) return@PageColumn

            PastSection(machine.id, machine.past, pastOpen, onToggle = { pastOpen = !pastOpen }) { send(Action.DismissPast(it)) }
            TaskStripSection(machine.id, machine.tasks) { rect -> nav.openSub(Sub.Tasks, rect) }
            FiguresSection(board, machine, dimInk)
            FlowSection(
                machine = machine,
                range = state.prefs.metricRange,
                height = streamHeight,
                focusModelId = focusModelId,
                late = late,
                onToggleFocus = { id -> focusModelId = if (focusModelId == id) null else id },
                onOpenPackMenu = { rect ->
                    modelsMenuAnchorY = rect.bottom
                    modelsMenuOpen = true
                },
            )
            MetricsSection(
                machine = machine,
                prefs = state.prefs,
                focusModelId = focusModelId,
                late = late,
                pickerOpen = pickerOpen,
                expandedMetric = expandedMetric,
                onTogglePicker = { pickerOpen = !pickerOpen },
                onClearFocus = { focusModelId = null },
                onExpand = { expandedMetric = it },
                onOpenDetail = nav::openDetail,
                send = send,
            )
            GlanceSection(machine, state.prefs.hotAt, dimInk) { nav.show(Tab.GPU) }

            InstancesHeader(
                count = machine.instances.size,
                canLaunch = machine.scope == Scope.FULL,
                onLaunch = { rect -> nav.openSub(Sub.Launch, rect) },
            )

            val find = machine.instances.size > 8
            if (find) {
                SearchRow(query, onlyAlerts, onQuery = { query = it }, onToggleOnly = { onlyAlerts = !onlyAlerts })
            }

            val activeQuery = if (find) query else ""
            val activeOnly = find && onlyAlerts
            val alertInstanceIds = remember(visibleAlerts) { visibleAlerts.mapNotNullTo(HashSet()) { it.instanceId } }
            val liveFiltered = board.rows.filter { row ->
                val inst = row.instance
                (activeQuery.isEmpty() || inst.name.contains(activeQuery, ignoreCase = true)) &&
                    (!activeOnly || inst.state in setOf(RunState.FAILED, RunState.DISCONNECTED, RunState.UNAVAILABLE) ||
                        inst.queueAlert || inst.id in alertInstanceIds)
            }

            // 手指按在列表上时固定可见行位置（含被删除的占位），读数仍随最新状态更新；松手时目标行变了就不触发。
            var frozenRows by remember(machine.id) { mutableStateOf<List<Board.Row>?>(null) }
            var pressedAt by remember(machine.id) { mutableStateOf<Pair<Int, String>?>(null) }
            val shownRows = if (frozenRows == null) {
                liveFiltered
            } else {
                val byId = board.rows.associateBy { it.instance.id }
                val kept = frozenRows!!.map { old -> byId[old.instance.id] ?: old }
                val seen = kept.mapTo(HashSet()) { it.instance.id }
                kept + liveFiltered.filter { it.instance.id !in seen }
            }
            val latestShown by rememberUpdatedState(shownRows)
            val latestLiveFiltered by rememberUpdatedState(liveFiltered)
            val currentIds = remember(machine.instances) { machine.instances.mapTo(HashSet()) { it.id } }
            val latestCurrentIds by rememberUpdatedState(currentIds)

            if (machine.instances.isEmpty() && frozenRows == null) {
                if (machine.scope == Scope.FULL) {
                    Column(Modifier.fillMaxWidth().padding(vertical = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        BasicText("还没有生产实例", Modifier.k("empty.text"), style = type(14, 450, c.soft))
                        var launchBounds by remember { mutableStateOf<Rect?>(null) }
                        var takeoverBounds by remember { mutableStateOf<Rect?>(null) }
                        Btn(
                            "开启生产",
                            BtnKind.MAIN,
                            onClick = { nav.openSub(Sub.Launch, launchBounds) },
                            wide = true,
                            modifier = Modifier.trackBounds { launchBounds = it }.k("empty.act.0"),
                        )
                        Btn(
                            "接管已有服务",
                            BtnKind.NORMAL,
                            onClick = { nav.openSub(Sub.Takeover, takeoverBounds) },
                            wide = true,
                            modifier = Modifier.trackBounds { takeoverBounds = it }.k("empty.act.1"),
                        )
                    }
                } else {
                    BasicText(
                        "还没有生产实例，需要完全权限的管理密钥才能在手机上开启生产。",
                        Modifier.padding(vertical = 24.dp).k("empty.0"),
                        style = type(14, 450, c.soft),
                    )
                }
            } else if (shownRows.isEmpty()) {
                BasicText(
                    "没有符合的实例",
                    Modifier.padding(vertical = 48.dp).k("empty.0"),
                    style = type(14, 450, c.soft),
                )
            } else {
                val scope = rememberCoroutineScope()
                val pin = remember(machine.id) { Progress() }
                val tops = remember(machine.id) { mutableMapOf<String, Int>() }
                val held = remember(machine.id) { mutableMapOf<String, Int>() }
                Column(
                    Modifier.fillMaxWidth()
                        .pointerInput(machine.id) {
                            awaitEachGesture {
                                awaitFirstDown(false, PointerEventPass.Initial)
                                frozenRows = latestShown
                                held.clear()
                                held.putAll(tops)
                                pin.set(1f)
                                // 等子控件判定点击，滚动手势一旦接手就不再固定行。
                                while (true) {
                                    val end = awaitPointerEvent(PointerEventPass.Final)
                                    val scrolling = end.changes.any { it.isConsumed && it.position.y != it.previousPosition.y }
                                    if (!scrolling && end.changes.any { it.pressed }) continue
                                    if (scrolling || (tops == held && latestShown == latestLiveFiltered)) pin.set(0f)
                                    else pin.go(scope, 0f)
                                    frozenRows = null
                                    pressedAt = null
                                    break
                                }
                            }
                        },
                ) {
                    shownRows.forEachIndexed { index, row ->
                        key(row.instance.id) {
                            val id = row.instance.id
                            // 用屏幕坐标抵消上方内容高度和列表顺序的变化，松手再让位。
                            Box(Modifier.layout { child, limits ->
                                val p = child.measure(limits)
                                layout(p.width, p.height) {
                                    val y = coordinates?.positionInRoot()?.y?.roundToInt() ?: 0
                                    val dy = (((held[id] ?: y) - y) * pin.now).roundToInt()
                                    tops[id] = if (frozenRows == null) y + dy else y
                                    p.place(0, dy)
                                }
                            }.background(c.page)) {
                                InstanceRow(
                                    row = row,
                                    machine = machine,
                                    state = state,
                                    dimInk = dimInk,
                                    onPress = { if (pressedAt == null) pressedAt = index to row.instance.id },
                                    allowTap = {
                                        if (id !in latestCurrentIds) false
                                        else pressedAt.let { hit ->
                                            hit == null || (hit.second == id && latestLiveFiltered.getOrNull(hit.first)?.instance?.id == id)
                                        }
                                    },
                                    onOpen = { rect -> nav.openDetail(row.instance.id, rect) },
                                    send = send,
                                )
                            }
                        }
                    }
                }
            }
        }
        RunningModelsMenu(
            open = modelsMenuOpen && running.isNotEmpty(),
            running = running,
            focusModelId = focusModelId,
            anchorBottomPx = modelsMenuAnchorY,
            onDismiss = { modelsMenuOpen = false },
            onSelectFocus = { id ->
                modelsMenuOpen = false
                focusModelId = id
            },
            onOpenDetail = { id ->
                modelsMenuOpen = false
                nav.openDetail(id)
            },
        )
    }
}

private class LostNote(
    val tag: Int,
    val tone: Tone,
    val text: String,
    val actions: List<Pair<String, () -> Unit>>,
)

@Composable
internal fun LostSection(
    machine: Machine,
    onShowAddrs: (() -> Unit)?,
    send: (Action) -> Unit,
    showCheckLag: Boolean = true,
) {
    val context = LocalContext.current
    val clock = LocalClock.current
    val now = clock.millis()
    val late = machine.isOffline()

    val specific = troubleDetail(machine)
    val troubleNote = specific?.let { (tone, text) ->
        val acts = when (machine.trouble) {
            Trouble.KEY -> listOf("更换管理密钥" to { send(Action.StartBinding(scanStep(context), rekey = machine.id)) })
            Trouble.DOMAIN -> listOf("重试" to { send(Action.Retry) })
            Trouble.OTHER_MACHINE -> buildList {
                if (onShowAddrs != null) add("检查地址" to onShowAddrs)
                add("绑定另一台" to { send(Action.StartBinding(BindStep.HOME)) })
            }
            else -> emptyList()
        }
        LostNote(0, tone, text, acts)
    }

    val offlineNote = if (specific == null && late) {
        val away = machine.trouble == Trouble.AWAY
        val staleAt = machine.staleSince ?: machine.checkedAt.takeIf { it > 0L }
        val text = when {
            away -> "当前网络到不了 ${machine.name}。请连接局域网或开启 Tailscale。"
            staleAt != null -> "所有地址都连不上 ${machine.name}。上次连接成功是 ${Words.clock(staleAt, clock.zone)}。"
            else -> "所有地址都连不上 ${machine.name}。"
        }
        val acts = buildList {
            add("重试" to { send(Action.Retry) })
            if (!away && onShowAddrs != null) add("查看地址" to onShowAddrs)
        }
        LostNote(0, if (away) Tone.WARN else Tone.BAD, text, acts)
    } else null

    val lagNote = if (showCheckLag && machine.checkedAt > 0L && now - machine.checkedAt > 45 * 60_000L) {
        LostNote(
            tag = if (specific != null || late) 1 else 0,
            tone = Tone.WARN,
            text = "上次检查是 ${Words.ago(machine.checkedAt, now)}前，提醒可能不及时。",
            actions = listOf(
                "立即检查" to { send(Action.CheckNow) },
                "查看系统设置" to { send(Action.OpenSystemSettings(SystemPage.BATTERY)) },
            ),
        )
    } else null

    @Composable
    fun slot(note: LostNote?) {
        Held(note, Modifier.fillMaxWidth(), arrive = Arrive.NOW) { n ->
            Column(Modifier.fillMaxWidth()) {
                Note(n.tone, n.text, Modifier.k("note.${n.tag}"), if (n.actions.isEmpty()) null else {
                    {
                        n.actions.forEachIndexed { k, (label, fn) ->
                            Pill(label, onClick = fn, modifier = Modifier.k("note.${n.tag}.act.$k"), textModifier = Modifier.k("note.${n.tag}.act.$k.text"))
                        }
                    }
                })
                Spacer(Modifier.height(14.dp))
            }
        }
    }

    key(machine.id) {
        slot(troubleNote)
        slot(offlineNote)
        slot(lagNote)
    }
}

private sealed interface TodoEntry {
    val key: String
    val warn: Boolean
    data class Item(val alert: Alert, override val warn: Boolean) : TodoEntry {
        override val key: String get() = alert.id
    }
    data class More(val text: String) : TodoEntry {
        override val key: String get() = "more"
        override val warn: Boolean get() = false
    }
}

@Composable
private fun TodoSection(
    machineId: String,
    alerts: List<Alert>,
    board: Board,
    onShowTab: (Tab) -> Unit,
    onOpenDetail: (String, Rect?) -> Unit,
    onOpenMachines: () -> Unit,
) {
    val c = LocalColors.current
    val entries = buildList<TodoEntry> {
        for (a in alerts) {
            val warn = a.kind in setOf(AlertKind.QUEUE, AlertKind.HOT, AlertKind.SLOW)
            add(TodoEntry.Item(a, warn))
        }
        if (board.otherAlerts > 0) add(TodoEntry.More(board.others))
    }
    key(machineId) {
        val warnOnly = entries.isNotEmpty() && entries.all { it.warn }
        // 整块用 Held 托住：首条不急告警连同外层 14dp 留白与底线一起让位，末条恢复时整块一起收起。
        Held(
            value = entries.takeIf { it.isNotEmpty() },
            modifier = Modifier.fillMaxWidth().zIndex(1f),
            arrive = if (warnOnly) Arrive.COVER else Arrive.NOW,
        ) { shown ->
            Column(Modifier.fillMaxWidth().padding(bottom = 14.dp)) {
                Rows(
                    items = shown,
                    key = { it.key },
                    modifier = Modifier.zIndex(1f),
                    arrive = { if (it.warn) Arrive.COVER else Arrive.NOW },
                ) { i, entry ->
                    Column(Modifier.fillMaxWidth()) {
                        Box(Modifier.fillMaxWidth().height(1.dp).background(c.line))
                        when (entry) {
                            is TodoEntry.Item -> {
                                val a = entry.alert
                                val warn = entry.warn
                                val bar = if (warn) c.warn else c.bad
                                val iconTint = if (warn) c.warnFg else c.badFg
                                val source = remember { MutableInteractionSource() }
                                val pressed by source.collectIsPressedAsState()
                                var bounds by remember { mutableStateOf<Rect?>(null) }
                                Row(
                                    Modifier.fillMaxWidth().heightIn(min = 52.dp)
                                        .trackBounds { bounds = it }
                                        .background(if (pressed) c.wash else Color.Transparent)
                                        .drawBehind {
                                            drawRoundRect(bar, Offset(0f, 11.dp.toPx()), Size(3.dp.toPx(), size.height - 22.dp.toPx()), CornerRadius(2.dp.toPx()))
                                        }
                                        .semantics { contentDescription = "${a.title}，${a.text}" }
                                        .clickable(source, null, role = Role.Button) {
                                            if (a.kind == AlertKind.HOT) onShowTab(Tab.GPU)
                                            else if (a.instanceId != null) onOpenDetail(a.instanceId, bounds)
                                        }
                                        .k("todo.$i")
                                        .padding(start = 15.dp, top = 8.dp, bottom = 8.dp),
                                    Arrangement.spacedBy(10.dp),
                                    Alignment.CenterVertically,
                                ) {
                                    Icon(if (warn) Glyph.ALERT else Glyph.CROSS, 16.dp, iconTint)
                                    Column(Modifier.weight(1f)) {
                                        BasicText(a.title.wrappable(), Modifier.k("todo.$i.title"), style = type(14, 600, c.ink, leading = 1.45f))
                                        BasicText(a.text.wrappable(), Modifier.k("todo.$i.text"), style = type(13, 450, c.soft, leading = 1.54f))
                                    }
                                    Icon(Glyph.RIGHT, 16.dp, c.soft)
                                }
                            }
                            is TodoEntry.More -> {
                                val source = remember { MutableInteractionSource() }
                                val pressed by source.collectIsPressedAsState()
                                Row(
                                    Modifier.fillMaxWidth().heightIn(min = 52.dp)
                                        .background(if (pressed) c.wash else Color.Transparent)
                                        .semantics { contentDescription = entry.text }
                                        .clickable(source, null, role = Role.Button, onClick = onOpenMachines)
                                        .k("todo.more")
                                        .padding(vertical = 8.dp),
                                    Arrangement.spacedBy(10.dp),
                                    Alignment.CenterVertically,
                                ) {
                                    BasicText(entry.text, Modifier.weight(1f).k("todo.more.text"), style = type(14, 450, c.ink, leading = 1.45f))
                                    Icon(Glyph.RIGHT, 16.dp, c.soft)
                                }
                            }
                        }
                    }
                }
                Box(Modifier.fillMaxWidth().height(1.dp).background(c.line))
            }
        }
    }
}

@Composable
private fun PastSection(machineId: String, list: List<PastAlert>, open: Boolean, onToggle: () -> Unit, onDismiss: (String) -> Unit) {
    val c = LocalColors.current
    val zone = LocalClock.current.zone
    key(machineId) {
        Held(list.takeIf { it.isNotEmpty() }, Modifier.fillMaxWidth()) { shown ->
            Column(Modifier.fillMaxWidth().padding(bottom = 14.dp)) {
                Swap(shown, Modifier.fillMaxWidth(), key = { it.size > 1 }) { cur ->
                    if (cur.size == 1) {
                        val r = cur.first()
                        key(r.id) {
                            SwipeDismissRow(r.id, onDismiss = { onDismiss(r.id) }) {
                                Row(
                                    Modifier.fillMaxWidth().heightIn(min = 48.dp).k("past"),
                                    Arrangement.spacedBy(8.dp),
                                    Alignment.CenterVertically,
                                ) {
                                    Icon(Glyph.CHECK, 16.dp, c.soft)
                                    BasicText(
                                        "${r.name} ${Words.shortClock(r.from, zone)} ${r.what}，${Words.shortClock(r.to, zone)} 已恢复".wrappable(),
                                        Modifier.weight(1f).k("past.text"),
                                        style = type(14, 450, c.soft),
                                    )
                                }
                            }
                        }
                    } else {
                        Column(Modifier.fillMaxWidth()) {
                            val angle by animateFloatAsState(if (open) 180f else 0f, tween(TURN, easing = flow))
                            val source = remember { MutableInteractionSource() }
                            val summary = "24 小时内有 ${cur.size} 次异常，都已恢复"
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                    .semantics {
                                        contentDescription = summary
                                        stateDescription = if (open) "已展开" else "已收起"
                                    }
                                    .clickable(source, null, role = Role.Button, onClick = onToggle)
                                    .k("past"),
                                Arrangement.spacedBy(8.dp),
                                Alignment.CenterVertically,
                            ) {
                                Icon(Glyph.CHECK, 16.dp, c.soft)
                                BasicText(summary, Modifier.weight(1f).k("past.text"), style = type(14, 450, c.soft))
                                Box(Modifier.rotate(angle)) { Icon(Glyph.DOWN, 16.dp, c.soft) }
                            }
                            Fold(open = open) {
                                Rows(cur, key = { it.id }) { i, r ->
                                    SwipeDismissRow(r.id, onDismiss = { onDismiss(r.id) }) {
                                        Column(
                                            Modifier.fillMaxWidth().heightIn(min = 52.dp)
                                                .edgeLine(c.line, top = true)
                                                .padding(start = 24.dp, top = 8.dp, bottom = 8.dp)
                                                .k("past.item.$i"),
                                            verticalArrangement = Arrangement.Center,
                                        ) {
                                            BasicText("${r.name} ${r.what}".wrappable(), style = type(14, 450, c.ink, leading = 1.45f))
                                            BasicText(
                                                "${Words.shortClock(r.from, zone)} 开始，${Words.shortClock(r.to, zone)} 恢复",
                                                style = type(13, 450, c.soft, leading = 1.45f),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SwipeDismissRow(id: String, onDismiss: () -> Unit, content: @Composable () -> Unit) {
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val dx = remember(id) { Animatable(0f) }
    val flyAlpha = remember(id) { Animatable(1f) }
    var dismissed by remember(id) { mutableStateOf(false) }
    var widthPx by remember(id) { mutableFloatStateOf(0f) }
    val currentDismiss by rememberUpdatedState(onDismiss)
    val threshold = with(density) { 110.dp.toPx() }
    val fadeRange = with(density) { 260.dp.toPx() }
    val dragAlpha = 1f - (abs(dx.value) / fadeRange).coerceAtMost(0.8f)
    Box(
        Modifier.fillMaxWidth()
            .onSizeChanged { if (it.width > 0) widthPx = it.width.toFloat() }
            .semantics {
                customActions = listOf(CustomAccessibilityAction("划掉") { currentDismiss(); true })
            }
            .offset { IntOffset(dx.value.roundToInt(), 0) }
            .alpha(if (dismissed) flyAlpha.value else dragAlpha)
            .pointerInput(id) {
                detectHorizontalDragGestures(
                    onHorizontalDrag = { _, drag ->
                        if (!dismissed) scope.launch { dx.snapTo(dx.value + drag) }
                    },
                    onDragEnd = {
                        if (dismissed) return@detectHorizontalDragGestures
                        if (abs(dx.value) > threshold) {
                            dismissed = true
                            val startAlpha = 1f - (abs(dx.value) / fadeRange).coerceAtMost(0.8f)
                            val targetX = (if (dx.value < 0f) -1f else 1f) * (if (widthPx > 0f) widthPx else fadeRange)
                            // 松手后同向滑出并淡完，与外层 Rows / Swap / Held 的 260ms 收高度并行。
                            if (scope.speedScale > 0f) {
                                scope.launch { dx.animateTo(targetX, tween(TURN, easing = flow)) }
                                scope.launch {
                                    flyAlpha.snapTo(startAlpha)
                                    flyAlpha.animateTo(0f, tween(156, easing = LinearEasing))
                                }
                            }
                            currentDismiss()
                        } else {
                            scope.launch {
                                if (scope.speedScale == 0f) dx.snapTo(0f)
                                else dx.animateTo(0f, tween(TURN, easing = flow))
                            }
                        }
                    },
                    onDragCancel = {
                        if (!dismissed) {
                            scope.launch {
                                if (scope.speedScale == 0f) dx.snapTo(0f)
                                else dx.animateTo(0f, tween(TURN, easing = flow))
                            }
                        }
                    },
                )
            },
    ) { content() }
}

@Composable
private fun FiguresSection(board: Board, machine: Machine, dimInk: Color) {
    val c = LocalColors.current
    val fs = LocalDensity.current.fontScale
    val bigFont = fs > 1.15f
    val qHot = (board.queued ?: 0) > 0
    val qWarn = qHot && machine.instances.any { it.queueAlert }

    val genBlock: @Composable (Modifier) -> Unit = { mod ->
        Column(mod) {
            BasicText("总生成吞吐", Modifier.k("fig.gen.label"), style = type(13, 500, c.soft, leading = 1.54f), maxLines = 1, softWrap = false)
            Spacer(Modifier.height(4.dp))
            if (board.generation == null) {
                BasicText(board.throughput, Modifier.k("fig.gen"), style = type(24, 360, dimInk, leading = 1.17f))
            } else {
                // CSS letter-spacing: -.035em 也缩掉最后一个数字后的间距，且大数允许向右贴近下一列而不裁切。
                Row(
                    Modifier.wrapContentWidth(Alignment.Start, unbounded = true)
                        .offset(x = (-2.8f * fs).dp)
                        .k("fig.gen"),
                ) {
                    BasicText(
                        board.throughput,
                        Modifier.alignByBaseline(),
                        style = type(54, 240, dimInk, leading = 1f).copy(letterSpacing = (-0.035).em),
                        maxLines = 1,
                        softWrap = false,
                    )
                    Spacer(Modifier.width((6f - 1.89f * fs).dp))
                    BasicText(
                        "tok/s",
                        Modifier.alignByBaseline(),
                        style = type(13, 500, dimInk, leading = 1f),
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }
        }
    }
    val procBlock: @Composable (Modifier) -> Unit = { mod ->
        Column(mod) {
            BasicText("处理中", Modifier.k("fig.proc.label"), style = type(13, 500, c.soft, leading = 1.54f), maxLines = 1, softWrap = false)
            BasicText(
                board.processing?.toString() ?: "不可用",
                Modifier.k("fig.proc"),
                style = type(if (board.processing == null) 17 else 24, 360, dimInk, leading = 1.17f),
                maxLines = 1,
                softWrap = false,
            )
        }
    }
    val queueBlock: @Composable (Modifier) -> Unit = { mod ->
        Column(mod) {
            BasicText("排队", Modifier.k("fig.queue.label"), style = type(13, 500, if (qWarn) c.warnFg else c.soft, leading = 1.54f), maxLines = 1, softWrap = false)
            BasicText(
                board.queued?.toString() ?: "不可用",
                Modifier.k("fig.queue"),
                style = type(if (board.queued == null) 17 else 24, if (qHot) 600 else 360, if (qWarn) c.warnFg else dimInk, leading = 1.17f),
                maxLines = 1,
                softWrap = false,
            )
        }
    }

    if (bigFont) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            genBlock(Modifier.fillMaxWidth())
            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.Bottom) {
                procBlock(Modifier.weight(1f))
                queueBlock(Modifier.weight(1f))
            }
        }
    } else {
        Row(Modifier.fillMaxWidth().heightIn(min = 78.dp), Arrangement.spacedBy(12.dp), Alignment.Bottom) {
            genBlock(Modifier.weight(1f))
            procBlock(Modifier.width(67.dp))
            queueBlock(Modifier.width(67.dp))
        }
    }
}

@Composable
private fun TaskStripSection(machineId: String, tasks: List<BgTask>, onOpenTasks: (Rect?) -> Unit) {
    val c = LocalColors.current
    val active = tasks.firstOrNull { it.isActive }
    key(machineId) {
        Held(active, Modifier.fillMaxWidth()) { task ->
            val source = remember { MutableInteractionSource() }
            val pressed by source.collectIsPressedAsState()
            var bounds by remember { mutableStateOf<Rect?>(null) }
            val hasTotal = task.totalBytes > 0L
            val progress = if (hasTotal) (task.doneBytes.toFloat() / task.totalBytes.toFloat()).coerceIn(0f, 1f) else 0f
            Box(Modifier.fillMaxWidth().padding(bottom = 14.dp)) {
                Column(
                    Modifier.fillMaxWidth()
                        .trackBounds { bounds = it }
                        .edgeLine(c.line, top = true, bottom = true)
                        .background(if (pressed) c.wash else Color.Transparent)
                        .drawBehind {
                            drawRoundRect(c.accent, Offset(0f, 10.dp.toPx()), Size(3.dp.toPx(), size.height - 20.dp.toPx()), CornerRadius(2.dp.toPx()))
                        }
                        .semantics { contentDescription = "${task.title}，${task.step}，查看后台任务" }
                        .clickable(source, null, role = Role.Button) { onOpenTasks(bounds) }
                        .k("task.strip")
                        .padding(start = 14.dp, top = 10.dp, bottom = 10.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        BasicText(task.title.wrappable(), Modifier.weight(1f).k("task.strip.title"), style = type(14, 600, c.ink))
                        if (task.step.isNotEmpty()) {
                            BasicText(task.step, Modifier.padding(start = 8.dp).k("task.strip.step"), style = type(13, 450, c.soft))
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth().padding(top = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Pour(
                            progress = progress,
                            calm = !hasTotal,
                            label = task.title,
                            modifier = Modifier.weight(1f).k("task.strip.pour"),
                        )
                        if (hasTotal) {
                            BasicText(
                                "${(progress * 100f).roundToInt()}%",
                                Modifier.k("task.strip.pct"),
                                style = type(13, 450, c.soft),
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun InstancesHeader(count: Int, canLaunch: Boolean, onLaunch: (Rect?) -> Unit) {
    val c = LocalColors.current
    var bounds by remember { mutableStateOf<Rect?>(null) }
    Row(
        Modifier.fillMaxWidth().padding(top = 18.dp),
        Arrangement.SpaceBetween,
        Alignment.CenterVertically,
    ) {
        BasicText(
            buildAnnotatedString {
                append("生产实例")
                if (count > 0) {
                    append(" ")
                    withStyle(SpanStyle(fontWeight = FontWeight(450), color = c.soft)) { append(count.toString()) }
                }
            },
            Modifier.k("insts.title"),
            style = type(15, 600, c.ink, leading = 1.4f),
        )
        if (canLaunch) {
            Pill(
                text = "+ 开启生产",
                main = count == 0,
                onClick = { onLaunch(bounds) },
                modifier = Modifier.trackBounds { bounds = it }.k("insts.launch"),
                textModifier = Modifier.k("insts.launch.text"),
            )
        }
    }
}

private class FlowData(
    val lanes: List<Lane>,
    val focusLane: Lane?,
    val running: List<Instance>,
    val shift: Int,
    val sum: Boolean,
    val count: Int,
    val now: Long,
    val range: MetricRange,
)

@Composable
private fun FlowSection(
    machine: Machine,
    range: MetricRange,
    height: Dp,
    focusModelId: String?,
    late: Boolean,
    onToggleFocus: (String) -> Unit,
    onOpenPackMenu: (Rect) -> Unit,
) {
    val c = LocalColors.current
    val clock = LocalClock.current
    val now = clock.millis()
    val screenWidth = LocalConfiguration.current.screenWidthDp
    val bigFont = LocalDensity.current.fontScale > 1.15f
    val railWidth = if (screenWidth <= 360 || bigFont) 96.dp else 108.dp
    val shown = machine.instances.filter { inst -> inst.series.any { it != null } }
    val running = machine.running

    // 只在有数据时更新签名，清空时 Held 带着最后一份数据收起，不触发多余位移。
    val last = remember(machine.id) { arrayOf<Pair<Any?, Int>>(null to 0) }
    val data = if (shown.isEmpty()) null else {
        val sum = shown.size > 8
        val lanes = if (sum) {
            fun combine(pick: (Instance) -> List<Double?>): List<Double?> {
                val len = shown.maxOfOrNull { pick(it).size } ?: 0
                return List(len) { k ->
                    var hasAny = false
                    var total = 0.0
                    for (inst in shown) {
                        val v = pick(inst).getOrNull(k)
                        if (v != null) { hasAny = true; total += v }
                    }
                    if (hasAny) total else null
                }
            }
            listOf(Lane(c.ink, combine { it.series }, combine { it.past }, focused = if (focusModelId != null) false else null))
        } else {
            shown.map { inst ->
                Lane(
                    color = c.lanes[(inst.color - 1).mod(c.lanes.size)],
                    series = inst.series,
                    past = inst.past,
                    focused = focusModelId?.let { inst.id == it },
                )
            }
        }
        val focusLane = if (sum && focusModelId != null) {
            shown.find { it.id == focusModelId }?.let { inst ->
                Lane(c.lanes[(inst.color - 1).mod(c.lanes.size)], inst.series, inst.past, focused = true)
            }
        } else null
        val sig = shown.map { Triple(it.id, it.past, it.series) }
        val (previous, step) = last[0]
        val shift = if (previous == null || previous == sig) step else step + 1
        SideEffect { last[0] = sig to shift }
        FlowData(lanes, focusLane, running, shift, sum, shown.size, now, range)
    }

    // 样式稿流线刻度固定 line-height: 16px，用定高容器对齐，大字号下不撑高底部留白。
    val axisStyle = type(12, 500, c.soft, leading = 1f)
    key(machine.id) {
        Held(data, Modifier.fillMaxWidth()) { cur ->
            Row(
                Modifier.fillMaxWidth().padding(top = 14.dp).anchor(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.Top,
            ) {
                Column(Modifier.weight(1f).bleedStart(20.dp)) {
                    Box(Modifier.fillMaxWidth()) {
                        Stream(
                            lanes = cur.lanes,
                            height = height,
                            shift = cur.shift,
                            focusLane = cur.focusLane,
                            label = "最近 ${cur.range.label} 的生成吞吐",
                            modifier = Modifier.k("stream"),
                        )
                        if (cur.sum) {
                            BasicText(
                                "${cur.count} 个实例合计",
                                Modifier.padding(start = 20.dp, top = 4.dp).k("stream.sum"),
                                style = type(12, 450, c.soft, leading = 1.4f),
                            )
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth().padding(start = 20.dp, top = 4.dp, end = 2.dp).height(16.dp),
                        Arrangement.SpaceBetween,
                        Alignment.CenterVertically,
                    ) {
                        BasicText(Words.clock(cur.now - cur.range.durationMs, clock.zone), Modifier.k("stream.axis.0"), style = axisStyle)
                        BasicText(Words.clock(cur.now - cur.range.durationMs / 2, clock.zone), Modifier.k("stream.axis.1"), style = axisStyle)
                        BasicText("现在", Modifier.k("stream.axis.2"), style = axisStyle)
                    }
                }
                if (cur.running.isNotEmpty()) {
                    ModelRail(
                        running = cur.running,
                        focusModelId = focusModelId,
                        height = height,
                        late = late,
                        onToggleFocus = onToggleFocus,
                        onOpenPackMenu = onOpenPackMenu,
                        modifier = Modifier.width(railWidth),
                    )
                }
            }
        }
    }
}

@Composable
private fun GlanceSection(machine: Machine, hotAt: Int, dimInk: Color, onOpenGpu: () -> Unit) {
    val c = LocalColors.current
    Spacer(Modifier.height(12.dp))
    if (machine.gpus.isEmpty()) {
        Box(
            Modifier.fillMaxWidth().heightIn(min = 56.dp).edgeLine(c.line, top = true, bottom = true),
            contentAlignment = Alignment.CenterStart,
        ) {
            BasicText("没有读到显卡", Modifier.k("glance.text"), style = type(14, 450, c.soft))
        }
        return
    }
    val top = machine.gpus.maxBy { it.temperature ?: -1.0 }
    val hot = top.temperature != null && top.temperature >= hotAt
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val tempLabel = if (top.temperature == null) "温度不可用" else "${top.temperature.roundToInt()}°C"
    val freeLabel = if (top.usedBytes != null && top.totalBytes != null) Words.gib(maxOf(0L, top.totalBytes - top.usedBytes)) else "不可用"
    val prefix = if (machine.gpus.size > 1) "最热的是显卡 ${top.index}，" else "显卡 ${top.index}　"
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp)
            .edgeLine(c.line, top = true, bottom = true)
            .background(if (pressed) c.wash else Color.Transparent)
            .semantics { contentDescription = "$prefix$tempLabel，剩 $freeLabel，查看显卡" }
            .clickable(source, null, role = Role.Button, onClick = onOpenGpu)
            .k("glance"),
        Arrangement.spacedBy(10.dp),
        Alignment.CenterVertically,
    ) {
        Row(Modifier.weight(1f).k("glance.hot"), verticalAlignment = Alignment.CenterVertically) {
            if (hot) Icon(Glyph.ALERT, 14.dp, c.warnFg)
            BasicText(
                buildAnnotatedString {
                    if (hot) append(" ")
                    append(prefix)
                    withStyle(SpanStyle(fontWeight = FontWeight(600))) { append(tempLabel) }
                },
                style = type(14, 450, if (hot) c.warnFg else dimInk),
            )
        }
        BasicText(
            buildAnnotatedString {
                append("剩 ")
                withStyle(SpanStyle(fontWeight = FontWeight(600))) { append(freeLabel) }
            },
            Modifier.k("glance.free"),
            style = type(14, 450, dimInk),
        )
        Icon(Glyph.RIGHT, 16.dp, c.soft)
    }
}

@Composable
private fun SearchRow(query: String, only: Boolean, onQuery: (String) -> Unit, onToggleOnly: () -> Unit) {
    val c = LocalColors.current
    val shape = RoundedCornerShape(6.dp)
    val style = type(16, 450, c.ink)
    Row(
        Modifier.fillMaxWidth().padding(top = 12.dp),
        Arrangement.spacedBy(10.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.weight(1f).k("find"), contentAlignment = Alignment.CenterStart) {
            BasicTextField(
                value = query,
                onValueChange = onQuery,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .semantics { contentDescription = "查找实例" }
                    .k("find.input")
                    .background(c.surface, shape).border(1.dp, c.controlLine, shape)
                    .padding(start = 36.dp, end = 12.dp),
                singleLine = true,
                textStyle = style,
                cursorBrush = SolidColor(c.ink),
                decorationBox = { inner ->
                    Box(contentAlignment = Alignment.CenterStart) {
                        if (query.isEmpty()) BasicText("查找实例", style = style.copy(color = c.muted))
                        inner()
                    }
                },
            )
            Box(Modifier.padding(start = 12.dp)) { Icon(Glyph.FIND, 16.dp, c.soft) }
        }
        Btn(
            "只看异常",
            kind = if (only) BtnKind.MAIN else BtnKind.NORMAL,
            onClick = onToggleOnly,
            small = true,
            modifier = Modifier.semantics { selected = only }.k("find.only"),
        )
    }
}
