package llmon.app.ui.board

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.node.DrawModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.zIndex
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlinx.coroutines.launch
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.bind.scanStep
import llmon.app.ui.draw.HistoryAxis
import llmon.app.ui.draw.Lane
import llmon.app.ui.draw.Stream
import llmon.app.ui.frame.LocalDockController
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.frame.Page
import llmon.app.ui.frame.PageColumn
import llmon.app.ui.frame.Progress
import llmon.app.ui.frame.TURN
import llmon.app.ui.frame.anchor
import llmon.app.ui.frame.locked
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

@Composable
fun BoardPage(state: AppState, send: (Action) -> Unit) {
    key(state.machine?.id) { BoardContent(state, send) }
}

@Composable
private fun BoardContent(state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val machine = state.machine
    val dock = LocalDockController.current
    fun cancelAsk() {
        if (state.ask != null || state.checking.isNotEmpty() || dock.handoff != null) {
            dock.handoff = null
            send(Action.CancelAsk)
        }
    }
    var focusModelId by remember(machine?.id) { mutableStateOf<String?>(null) }
    var expandedMetric by remember(machine?.id) { mutableStateOf<MetricId?>(null) }
    var modelsMenuOpen by remember(machine?.id) { mutableStateOf(false) }
    var modelsMenuAnchorY by remember(machine?.id) { mutableFloatStateOf(0f) }

    val running = remember(machine?.instances) { machine?.running.orEmpty() }
    if (focusModelId != null && machine != null && !machine.loading && !machine.isOffline() && running.none { it.id == focusModelId }) {
        focusModelId = null
        SideEffect { send(Action.ShowSnack("该生产实例已停止，已显示全部模型")) }
    }
    if (expandedMetric != null && expandedMetric !in state.prefs.metrics) {
        expandedMetric = null
    }
    if (modelsMenuOpen && running.size < 4) {
        modelsMenuOpen = false
    }

    DisposableEffect(nav, expandedMetric) {
        nav.setPanel(BackPanel.metricsDetail, expandedMetric != null, Page.Dash) { expandedMetric = null }
        onDispose { nav.setPanel(BackPanel.metricsDetail, false, Page.Dash) }
    }

    Box(Modifier.fillMaxSize()) {
        PageColumn(Page.Dash, onRefresh = { send(Action.Retry) }) {
            if (machine == null) return@PageColumn
            val c = LocalColors.current
            val now = LocalClock.current.millis()
            var pastOpen by remember(machine.id) { mutableStateOf(false) }
            var query by remember(machine.id) { mutableStateOf("") }
            var onlyAlerts by remember(machine.id) { mutableStateOf(false) }

            MachineHead(
                machine = machine,
                many = state.machines.size > 1,
                onOpenMachines = { nav.machinesMenu(true) },
            )
            if (machine.loading && machine.woes().isEmpty()) {
                BasicText(
                    "正在连接 ${machine.name}",
                    Modifier.align(Alignment.CenterHorizontally).padding(vertical = 35.dp).k("empty.0"),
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
            LostSection(machine, onShowAddrs = { nav.openSub(Sub.MachinePage(machine.id)) }, send = send)
            var group = 0
            val hasAlerts = visibleAlerts.isNotEmpty() || board.otherAlerts > 0
            TodoSection(machine.id, visibleAlerts, board, "group.$group", nav::show, nav::openDetail) {
                nav.machinesMenu(true)
            }
            // 启动就连不上且没有上次数据时，不把空列表误写成「还没有生产实例」或 0。
            if (machine.neverRead()) return@PageColumn

            if (hasAlerts) group++
            TaskStripSection(machine.id, machine.tasks, "group.$group") { rect -> nav.openSub(Sub.Tasks, rect) }
            if (machine.tasks.any { it.isActive }) group++
            FiguresSection(board, machine, dimInk)
            RangeSection(machine, state.prefs.metricRange, send, running.find { it.id == focusModelId }) {
                cancelAsk(); focusModelId = null
            }
            FlowSection(
                machine = machine,
                range = state.prefs.metricRange,
                focusModelId = focusModelId,
                late = late,
                onToggleFocus = { id -> cancelAsk(); focusModelId = if (focusModelId == id) null else id },
                onOpenMenu = { rect ->
                    modelsMenuAnchorY = rect.bottom
                    modelsMenuOpen = true
                },
            )
            val find = machine.instances.size > 8
            var jump by remember(find) { mutableStateOf<Pair<Boolean, Int>?>(null) }
            fun reveal(metrics: Boolean) { jump = metrics to ((jump?.second ?: 0) + 1) }
            InstancesHeader(machine.instances.size, machine.scope == Scope.FULL && machine.instances.isNotEmpty(), !late,
                Modifier.revealOnBoard(jump?.takeUnless { it.first }), if (find) ({ reveal(true) }) else null) { rect ->
                nav.openSub(Sub.Launch, rect)
            }
            Fold(find) {
                SearchRow(query, onlyAlerts, onFocus = ::cancelAsk,
                    onQuery = { cancelAsk(); query = it }, onToggleOnly = { cancelAsk(); onlyAlerts = !onlyAlerts })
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
            val shownRows = frozenRows?.let { order ->
                val live = board.rows.associateBy { it.instance.id }
                order.map { live[it.instance.id] ?: it }
            } ?: liveFiltered
            val ask = state.ask
            if (ask != null && nav.activation(Page.Dash) != null && (activeQuery.isNotEmpty() || activeOnly || focusModelId != null) &&
                shownRows.none { it.instance.id == ask.instanceId }) {
                LaunchedEffect(ask) { cancelAsk() }
            }
            val latestShown by rememberUpdatedState(shownRows)
            val latestLiveFiltered by rememberUpdatedState(liveFiltered)
            val currentIds = remember(machine.instances) { machine.instances.mapTo(HashSet()) { it.id } }
            val latestCurrentIds by rememberUpdatedState(currentIds)

            if (machine.instances.isEmpty() && frozenRows == null) {
                if (machine.scope == Scope.FULL) {
                    Column(Modifier.fillMaxWidth().padding(4.dp, 20.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        BasicText("这台推理机器还没有生产实例。", Modifier.padding(bottom = 10.dp).k("empty.text"), style = type(14, 450, c.soft))
                        var launchBounds by remember { mutableStateOf<Rect?>(null) }
                        var takeoverBounds by remember { mutableStateOf<Rect?>(null) }
                        Btn(
                            "开启生产",
                            BtnKind.MAIN,
                            onClick = { nav.openSub(Sub.Launch, launchBounds) },
                            wide = true, enabled = !late,
                            modifier = Modifier.trackBounds { launchBounds = it }.k("empty.act.0"),
                        )
                        Btn(
                            "接管已有服务",
                            BtnKind.NORMAL,
                            onClick = { nav.openSub(Sub.Takeover, takeoverBounds) },
                            wide = true, enabled = !late,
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
                Column(Modifier.fillMaxWidth().padding(vertical = 32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    BasicText("没有符合的实例", Modifier.k("empty.0"), style = type(14, 450, c.soft))
                    Pill("清除条件", onClick = { cancelAsk(); query = ""; onlyAlerts = false })
                }
            } else {
                val scope = rememberCoroutineScope()
                val pin = remember(machine.id) { Progress() }
                val tops = remember(machine.id) { mutableMapOf<String, Int>() }
                val held = remember(machine.id) { mutableMapOf<String, Int>() }
                val rail = running.take(if (running.size > 3) 2 else 3).map { it.id }
                val instanceGroup = "group.$group"
                BoxWithConstraints(
                    Modifier.fillMaxWidth()
                        .pointerInput(machine.id) {
                            awaitEachGesture {
                                awaitFirstDown(false, PointerEventPass.Initial)
                                frozenRows = latestShown
                                held.clear()
                                held.putAll(tops)
                                pin.set(1f)
                                // 等子控件判定点击，滚动手势一旦接手就不再固定行。
                                var scrolling = false
                                try {
                                    do {
                                        val end = awaitPointerEvent(PointerEventPass.Final)
                                        scrolling = end.changes.any { it.isConsumed && it.position.y != it.previousPosition.y }
                                    } while (!scrolling && end.changes.any { it.pressed })
                                } finally {
                                    if (scrolling || (tops == held && latestShown == latestLiveFiltered)) pin.set(0f)
                                    else pin.go(scope, 0f)
                                    frozenRows = null
                                    pressedAt = null
                                }
                            }
                        },
                ) {
                    val stacked = LocalDensity.current.fontScale > 1.15f || maxWidth < 319.5.dp
                    Group(Modifier.layout { child, limits ->
                        val p = child.measure(limits)
                        layout(p.width, p.height) {
                            val y = coordinates?.positionInRoot()?.y?.roundToInt() ?: 0
                            tops[""] = y
                            p.place(0, (((held[""] ?: y) - y) * pin.now).roundToInt())
                        }
                    }, tag = instanceGroup) {
                        Rows(shownRows, key = { it.instance.id }) { index, row ->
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
                            }) {
                                InstanceRow(
                                    row = row,
                                    onRail = id in rail || id == focusModelId,
                                    divider = index > 0,
                                    stacked = stacked,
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
            if (shownRows.isNotEmpty()) group++
            MetricsSection(machine, state.prefs, focusModelId, late, expandedMetric, nav::openMetrics,
                { expandedMetric = it }, nav::openDetail, "group.$group",
                Modifier.revealOnBoard(jump?.takeIf { it.first }), if (find) ({ reveal(false) }) else null)
            if (state.prefs.metrics.isNotEmpty()) group++
            GlanceSection(machine, state.prefs.hotAt, dimInk, "group.$group") { nav.show(Tab.GPU) }
            PastSection(machine.id, machine.past, pastOpen, "group.${group + 1}", { pastOpen = !pastOpen }) { send(Action.DismissPast(it)) }
        }
        RunningModelsMenu(
            open = modelsMenuOpen && running.size >= 4,
            running = running,
            focusModelId = focusModelId,
            anchorBottomPx = modelsMenuAnchorY,
            onDismiss = { modelsMenuOpen = false },
            onSelectFocus = { id ->
                cancelAsk()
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
    val tone: Tone?,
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

    val nav = LocalNav.current
    val specific = troubleDetail(machine)
    val troubleNote = specific?.let { (tone, text) ->
        val acts = when (machine.trouble) {
            Trouble.KEY -> listOf("更换管理密钥" to { nav.protect { send(Action.StartBinding(scanStep(context), rekey = machine.id)) } })
            Trouble.DOMAIN -> listOf("重试" to { send(Action.Retry) })
            Trouble.OTHER_MACHINE -> buildList {
                if (onShowAddrs != null) add("检查地址" to onShowAddrs)
                add("绑定另一台" to { nav.protect { send(Action.StartBinding(BindStep.HOME)) } })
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
        LostNote(0, if (away) null else Tone.BAD, text, acts)
    } else null

    val lagNote = if (showCheckLag && machine.checkedAt > 0L && now - machine.checkedAt > 45 * 60_000L) {
        LostNote(
            tag = if (specific != null || late) 1 else 0,
            tone = null,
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
            Column(Modifier.fillMaxWidth().padding(top = 12.dp)) {
                Note(n.tone, n.text, Modifier.k("note.${n.tag}"), if (n.actions.isEmpty()) null else {
                    {
                        n.actions.forEachIndexed { k, (label, fn) ->
                            Pill(label, onClick = fn, modifier = Modifier.layout { item, limits ->
                                val p = item.measure(limits)
                                layout(p.width, p.height - 6.dp.roundToPx()) { p.place(0, 0) }
                            }.k("note.${n.tag}.act.$k"), textModifier = Modifier.k("note.${n.tag}.act.$k.text"))
                        }
                    }
                })
            }
        }
    }

    key(machine.id) {
        slot(troubleNote)
        slot(offlineNote)
        slot(lagNote)
    }
}

private data class TodoEntry(val alert: Alert?, val others: String = "")

private fun urgency(alert: Alert) = when (alert.kind) {
    AlertKind.FAILED, AlertKind.CRASH_LOOP, AlertKind.EXITED, AlertKind.LOST -> 0
    AlertKind.HOT -> 1
    AlertKind.QUEUE -> 2
    AlertKind.SLOW -> 3
}

private data class AlertBorder(val color: Color) : ModifierNodeElement<AlertBorder.Node>() {
    override fun create() = Node(color)
    override fun update(node: Node) { node.color = color }
    override fun InspectorInfo.inspectableProperties() {
        name = "border"
        properties["color"] = color
        properties["width"] = 4.dp
    }
    class Node(var color: Color) : Modifier.Node(), DrawModifierNode {
        override fun ContentDrawScope.draw() {
            drawContent()
            drawRect(color, size = Size(4.dp.toPx(), size.height))
        }
    }
}

@Composable
private fun TodoSection(
    machineId: String, alerts: List<Alert>, board: Board, tag: String,
    onShowTab: (Tab) -> Unit, onOpenDetail: (String, Rect?) -> Unit, onOpenMachines: () -> Unit,
) {
    val c = LocalColors.current
    var open by remember(machineId) { mutableStateOf(false) }
    val entries = alerts.sortedBy(::urgency).map { TodoEntry(it) } +
        listOfNotNull(board.others.takeIf { it.isNotEmpty() }?.let { TodoEntry(null, it) })
    @Composable fun Item(todo: TodoEntry, index: Int) {
        val entry = todo.alert
        if (entry == null) {
            GoRow(todo.others, onOpenMachines, "todo.machines")
            return
        }
        val gpu = entry.kind == AlertKind.HOT
        val target = gpu || board.rows.any { it.instance.id == entry.instanceId }
        val press = rememberPressProgress(target, survivesClick = false, targetKey = entry.id)
        var bounds by remember { mutableStateOf<Rect?>(null) }
        val top = index == 0
        Row(Modifier.fillMaxWidth().heightIn(min = if (top) 60.dp else 56.dp).k("todo.$index")
            .trackBounds { bounds = it }
            .then(if (!target) Modifier else Modifier.pressFeedback(press) {
                if (gpu) onShowTab(Tab.GPU) else entry.instanceId?.let { onOpenDetail(it, bounds) }
            }).pressFill(press, c.ink.copy(alpha = 0f), c.ink)
            .then(if (top) Modifier.then(AlertBorder(if (urgency(entry) == 0) c.bad else c.warn)) else Modifier)
            .padding(if (top) 20.dp else 16.dp, 8.dp, 16.dp, 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                BasicText(entry.title.wrappable(), Modifier.k("todo.$index.title"), style = lineType(15, 22, 600))
                BasicText(entry.text.wrappable(), Modifier.k("todo.$index.text"), style = lineType(13, 20, color = c.soft))
            }
            if (target) Icon(Glyph.RIGHT, 16.dp, c.soft)
        }
    }
    Held(entries.takeIf { it.isNotEmpty() }, Modifier.fillMaxWidth().zIndex(1f), arrive = Arrive.NOW) { list ->
        Column(Modifier.padding(top = 4.dp)) {
            val first = list.first().alert
            val color = when {
                first == null -> c.surfaceElevated
                urgency(first) == 0 -> c.bannerBadBg
                else -> c.bannerWarnBg
            }
            Group(color = color, tag = tag) { Item(list.first(), 0) }
            Held(list.drop(1).takeIf { it.isNotEmpty() }, arrive = Arrive.NOW) { rest ->
                Column {
                    val press = rememberPressProgress()
                    val angle = animateFloatAsState(if (open) 180f else 0f, tween(TURN, easing = FLOW))
                    Row(Modifier.heightIn(min = 44.dp).k("todo.more")
                        .semantics { stateDescription = if (open) "已展开" else "已收起" }
                        .pressFeedback(press) { open = !open }.pressFill(press, c.ink.copy(alpha = 0f), c.ink, radius = 99.dp)
                        .padding(start = 20.dp, end = 8.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                        BasicText("另有 ${rest.size} 项", Modifier.k("todo.more.text"), style = lineType(13, 18, 600, c.accent))
                        Box(Modifier.graphicsLayer { rotationZ = angle.value }) { Icon(Glyph.DOWN, 16.dp, c.accent) }
                    }
                    Fold(open) {
                        Group { rest.forEachIndexed { i, entry -> Item(entry, i + 1) } }
                    }
                }
            }
        }
    }
}

@Composable
private fun PastSection(machineId: String, list: List<PastAlert>, open: Boolean, group: String,
                        onToggle: () -> Unit, onDismiss: (String) -> Unit) {
    val c = LocalColors.current
    val zone = LocalClock.current.zone
    val scope = rememberCoroutineScope()
    val entries = list.map { item -> key(machineId, item.id) { PastEntry(item, remember { DismissMotion() }) } }
    val previous = remember { arrayOf(list.size to open) }
    val before = remember(list.size, open) { previous[0] }
    SideEffect { previous[0] = list.size to open }
    // 只有跨零时由外层收高，跨单条时由 Swap 接管，同为多条时交给列表。
    Held(entries.takeIf { it.isNotEmpty() }, Modifier.fillMaxWidth().semantics { contentDescription = "已恢复的记录" }, immediate = before.first != 0) { shown ->
        Column(Modifier.padding(top = GroupGap)) {
            SectionHead("已恢复", tag = "cap.0")
            Group(tag = group) {
                Swap(shown, Modifier.fillMaxWidth(), key = { it.size > 1 }, immediate = before.first > 1 && shown.size > 1) { cur ->
                    val many = cur.size > 1
                    Column {
                        if (many) {
                            val press = rememberPressProgress()
                            val angle = animateFloatAsState(if (open) 180f else 0f, tween(TURN, easing = FLOW))
                            Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).k("past")
                                .semantics { stateDescription = if (open) "已展开" else "已收起" }
                                .pressFeedback(press, onClick = onToggle).pressFill(press, c.ink.copy(alpha = 0f), c.ink)
                                .padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                                BasicText("${cur.size} 条记录", Modifier.weight(1f).k("past.text"), style = lineType(15, 22, 500))
                                Box(Modifier.graphicsLayer { rotationZ = angle.value }) { Icon(Glyph.DOWN, 16.dp, c.soft) }
                            }
                        }
                        Fold(!many || open, immediate = !many || before.second && before.first != cur.size) {
                            Rows(cur, key = { it.record.id }) { i, (record, flight) ->
                                val tag = if (many) "past.item.$i" else "past"
                                SwipeDismissRow(record.id, flight, scope, { onDismiss(record.id) }) { dismiss ->
                                    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).k(tag).padding(16.dp, 4.dp, 8.dp, 4.dp),
                                        Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
                                        Icon(Glyph.CHECK, 14.dp, c.goodFg)
                                        val text = if (record.from > 0 && record.to >= record.from) {
                                            val from = Words.shortClock(record.from, zone)
                                            val to = Words.shortClock(record.to, zone)
                                            "${record.name} $from ${record.what}，$to 已恢复"
                                        } else record.what
                                        BasicText(text.wrappable(), Modifier.weight(1f).k("$tag.text"), style = type(14))
                                        Pill("划掉", onClick = dismiss, modifier = Modifier.k("$tag.dismiss")
                                            .semantics { contentDescription = "划掉仅隐藏手机上的记录" })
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

internal fun dismissDistance(dx: Float) = abs(dx) > 110f
internal fun dragOpacity(dx: Float) = 1f - minOf(abs(dx) / 260f, .8f)

private data class PastEntry(val record: PastAlert, val motion: DismissMotion)

private class DismissMotion {
    val dx = Animatable(0f)
    val fade = Animatable(1f)
    var dismissed by mutableStateOf(false)
}

@Composable
private fun SwipeDismissRow(id: String, motion: DismissMotion, scope: kotlinx.coroutines.CoroutineScope,
                            onDismiss: () -> Unit, content: @Composable (() -> Unit) -> Unit) {
    val density = LocalDensity.current.density
    val dx = motion.dx
    val fade = motion.fade
    var width by remember(id) { mutableFloatStateOf(0f) }
    var left by remember(id) { mutableFloatStateOf(0f) }
    val currentDismiss by rememberUpdatedState(onDismiss)
    fun dismiss() {
        if (motion.dismissed) return
        motion.dismissed = true
        val opacity = dragOpacity(dx.value / density)
        val end = if (dx.value > 0) width else -width
        scope.launch { dx.animateTo(end, tween(TURN, easing = FLOW)) }
        scope.launch { fade.snapTo(opacity); fade.animateTo(0f, tween(156, easing = LinearEasing)) }
        currentDismiss()
    }
    Box(Modifier.fillMaxWidth().clipToBounds().onGloballyPositioned {
        width = it.size.width.toFloat(); left = it.positionInRoot().x
    }.pointerInput(id) {
        awaitEachGesture {
            // 「划掉」按钮也在行内。先观察按下，确认横滑后才拦截，点按仍交给按钮。
            val down = awaitFirstDown(pass = PointerEventPass.Initial)
            if (motion.dismissed || down.position.x + left <= 24.dp.toPx()) return@awaitEachGesture
            var horizontal = false
            var distance = 0f
            var released = false
            while (true) {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                val finger = event.changes.singleOrNull() ?: break
                if (finger.id != down.id || finger.isConsumed) break
                val delta = finger.position - down.position
                if (!horizontal && abs(delta.y) > viewConfiguration.touchSlop && abs(delta.y) >= abs(delta.x)) break
                if (abs(delta.x) > viewConfiguration.touchSlop) horizontal = true
                if (horizontal) {
                    distance = delta.x
                    finger.consume()
                    scope.launch { dx.snapTo(delta.x) }
                }
                if (!finger.pressed) { released = true; break }
            }
            if (horizontal && released && dismissDistance(distance / density)) dismiss()
            else if (horizontal) scope.launch { dx.animateTo(0f, tween(TURN, easing = FLOW)) }
        }
    }) {
        Box(Modifier.fillMaxWidth().offset { IntOffset(dx.value.roundToInt(), 0) }
            .graphicsLayer { alpha = if (motion.dismissed) fade.value else dragOpacity(dx.value / density) }
            .then(if (motion.dismissed) Modifier.locked() else Modifier.semantics {
                customActions = listOf(CustomAccessibilityAction("划掉") { dismiss(); true })
            })) { content(::dismiss) }
    }
}

@Composable
private fun FiguresSection(board: Board, machine: Machine, dimInk: Color) {
    val c = LocalColors.current
    val fs = LocalDensity.current.fontScale
    val measure = rememberTextMeasurer()
    val qHot = (board.queued ?: 0) > 0
    val qWarn = qHot && machine.instances.any { it.queueAlert }
    val throughput = board.throughput
    @Composable fun Generation(modifier: Modifier) {
        Column(modifier) {
            BasicText("总生成吞吐", Modifier.k("fig.gen.label"), style = lineType(13, 20, color = c.soft))
            Row(Modifier.height((54 * fs).dp).wrapContentSize(Alignment.CenterStart, unbounded = true)
                .offset(x = (-2.7f * fs).dp).k("fig.gen")) {
                BasicText(throughput, Modifier.alignByBaseline(),
                    style = type(if (board.generation == null) 24 else 54, 240, dimInk, leading = 1f).copy(letterSpacing = (-0.035).em),
                    maxLines = 1, softWrap = false)
                if (board.generation != null) {
                    Spacer(Modifier.width((6f - 1.89f * fs).dp))
                    BasicText("tok/s", Modifier.alignByBaseline(), style = type(13, 500, c.soft, leading = 1f), softWrap = false)
                }
            }
        }
    }
    @Composable fun Count(queue: Boolean, left: Boolean) {
        val tag = if (queue) "fig.queue" else "fig.proc"
        val value = if (queue) board.queued else board.processing
        val warn = queue && qWarn
        Column(Modifier.padding(bottom = 4.dp), horizontalAlignment = if (left) Alignment.Start else Alignment.End) {
            BasicText(if (queue) "排队" else "处理中", Modifier.k("$tag.label"), style = lineType(13, 20, color = if (warn) c.warnFg else c.soft))
            BasicText(value?.toString() ?: "不可用", Modifier.k(tag), style = lineType(if (value == null) 17 else 24, 28,
                if (queue && qHot) 600 else 360, if (warn) c.warnFg else dimInk), softWrap = false)
        }
    }
    BoxWithConstraints(Modifier.fillMaxWidth().padding(top = 8.dp)) {
        val grade = remember(fs, maxWidth) { ReadingGrade() }
        val text = if (board.generation == null) measure.measure(throughput, type(24, 240)).size.width
            else measure.measure(throughput, type(54, 240)).size.width + measure.measure("tok/s", type(13, 500)).size.width
        val room = with(LocalDensity.current) { maxWidth - 158.dp - text.toDp() - 6.dp }
        val level = grade.update((machine.liveSeq to machine.requestId) to (machine.historyEnd ?: throughput), if (room < 0.dp) 1 else 0,
            if (room < 4.dp) 1 else 0, board.generation != null)
        Tall(level, modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp)) {
            if (level == 1) {
                Column(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp)) {
                    Generation(Modifier.fillMaxWidth())
                    Row(horizontalArrangement = Arrangement.spacedBy(20.dp)) { Count(false, true); Count(true, true) }
                }
            } else Row(Modifier.fillMaxWidth().heightIn(min = 78.dp), Arrangement.spacedBy(20.dp), Alignment.Bottom) {
                Generation(Modifier.weight(1f))
                Count(false, false)
                Count(true, false)
            }
        }
    }
}

@Composable
internal fun UsageLine(amount: Float, tag: String, modifier: Modifier = Modifier) {
    val c = LocalColors.current
    val value = animateFloatAsState(amount, tween(TURN, easing = FLOW))
    Box(modifier.fillMaxWidth().height(3.dp).k(tag).clip(RoundedCornerShape(2.dp)).background(c.line, RoundedCornerShape(2.dp))
        .drawBehind { drawRect(c.accent, size = Size(size.width * value.value, size.height)) })
}

@Composable
private fun TaskStripSection(machineId: String, tasks: List<BgTask>, tag: String, onOpenTasks: (Rect?) -> Unit) {
    val active = tasks.filter { it.isActive }
    val last = remember(machineId) { arrayOf(active.firstOrNull()?.id) }
    val replacing = remember(active.firstOrNull()?.id) { last[0] != null }
    SideEffect { last[0] = active.firstOrNull()?.id }
    Held(active.takeIf { it.isNotEmpty() }, Modifier.fillMaxWidth(), immediate = replacing) { shown ->
        Group(Modifier.padding(top = 8.dp), tag = tag) {
            Swap(shown, Modifier.fillMaxWidth(), key = { it.first().id }) { group ->
                TaskLine(group, onOpenTasks)
            }
        }
    }
}

@Composable
internal fun TaskLine(group: List<BgTask>, onOpenTasks: (Rect?) -> Unit) {
    val c = LocalColors.current
    val task = group.first()
    val press = rememberPressProgress(survivesClick = false, targetKey = task.id)
    var bounds by remember { mutableStateOf<Rect?>(null) }
    val progress = if (task.totalBytes > 0) (task.doneBytes.toDouble() / task.totalBytes).coerceIn(0.0, 1.0) else 0.0
    val right = when {
        group.size > 1 -> "共 ${group.size} 项"
        progress > 0 -> Words.percent(progress)
        else -> "进行中"
    }
    Box(Modifier.fillMaxWidth().heightIn(min = 48.dp).k("task.line").trackBounds { bounds = it }
        .semantics { contentDescription = "后台任务，${task.title}，${task.step}，$right" }
        .pressFeedback(press) { onOpenTasks(bounds) }.pressFill(press, c.ink.copy(alpha = 0f), c.ink)
        .padding(horizontal = 16.dp), Alignment.Center) {
        Row(Modifier.fillMaxWidth().padding(vertical = 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
            BasicText(task.title.wrappable(), Modifier.weight(1f).k("task.line.name"), style = lineType(15, 22, 500))
            BasicText(right, Modifier.k("task.line.right"), style = lineType(13, 18, 600))
            Icon(Glyph.RIGHT, 16.dp, c.soft)
        }
        if (progress > 0) UsageLine(progress.toFloat(), "task.line.bar", Modifier.align(Alignment.BottomCenter).padding(bottom = 4.dp))
    }
}

@Composable
private fun InstancesHeader(count: Int, canLaunch: Boolean, enabled: Boolean, modifier: Modifier,
                            jump: (() -> Unit)?, onLaunch: (Rect?) -> Unit) {
    var bounds by remember { mutableStateOf<Rect?>(null) }
    val fs = LocalDensity.current.fontScale
    val action: @Composable () -> Unit = {
        if (jump != null) Pill("看指标", onClick = jump, modifier = Modifier.k("insts.metrics"), textModifier = Modifier.k("insts.metrics.text"))
        if (canLaunch) Pill("开启生产", enabled = enabled, glyph = Glyph.PLUS, onClick = { onLaunch(bounds) },
            modifier = Modifier.trackBounds { bounds = it }.k("insts.launch"), textModifier = Modifier.k("insts.launch.text"))
    }
    BoxWithConstraints(modifier.fillMaxWidth().padding(top = 12.dp)) {
        val measure = rememberTextMeasurer()
        val title = lineType(17, 24, 600)
        val countStyle = lineType(15, 24, color = LocalColors.current.soft)
        val button = lineType(13, 18, 600)
        val wrap = canLaunch && jump != null && with(LocalDensity.current) {
            val actions = measure.measure("看指标开启生产", button).size.width + (2 * 28 + 16 + 5 + 2 * 8).dp.roundToPx()
            val heading = measure.measure("生产实例", title).size.width + measure.measure("$count", countStyle).size.width + 10.dp.roundToPx()
            heading + actions > constraints.maxWidth
        }
        if (wrap) {
            Row(Modifier.fillMaxWidth().padding(start = 4.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    BasicText("生产实例", Modifier.height(ceil(24 * fs).dp).k("insts.title"), style = title)
                    BasicText("$count", Modifier.padding(start = 6.dp).height(ceil(24 * fs).dp).k("insts.count"), style = countStyle)
                }
                action()
            }
        } else TitleHead("生产实例", count.takeIf { it > 0 }, tag = "insts", action = action,
            modifier = if (canLaunch || jump != null) Modifier else Modifier.offset(y = (-2).dp))
    }
}

private data class FlowData(
    val shown: List<Instance>, val running: List<Instance>, val range: MetricRange, val end: Long?, val ticks: List<Long>,
) {
    val sum get() = shown.size > 8
}

private fun List<Instance>.combine(pick: (Instance) -> List<Double?>): List<Double?> {
    val n = maxOf { pick(it).size }
    return List(n) { k ->
        val values = mapNotNull { item ->
            val points = pick(item)
            points.getOrNull(k - n + points.size)?.takeIf { it.isFinite() }
        }
        if (values.isEmpty()) null else values.sum()
    }
}

@Composable
private fun FlowSection(
    machine: Machine, range: MetricRange, focusModelId: String?, late: Boolean,
    onToggleFocus: (String) -> Unit, onOpenMenu: (Rect) -> Unit,
) {
    val c = LocalColors.current
    val fs = LocalDensity.current.fontScale
    val shown = machine.instances.filter { inst -> inst.series.any { it?.isFinite() == true } }
    val running = machine.running
    val data = if (shown.isEmpty() && running.isEmpty()) null else
        FlowData(shown, running, machine.cachedRange ?: range, machine.historyEnd, machine.historyTicks)
    val alreadyVisible = remember { booleanArrayOf(data != null) }
    val resizing = remember(data != null) { alreadyVisible[0] }
    SideEffect { alreadyVisible[0] = data != null }
    Held(data, Modifier.fillMaxWidth(), immediate = resizing) { cur ->
        val height = flowHeight(fs)
        val direction = rangeDirection(cur.range)
        val room = animateFloatAsState(if (cur.running.isEmpty()) 0f else 1f, tween(TURN, easing = FLOW))
        val kept = remember { arrayOf(cur.running) }
        if (cur.running.isNotEmpty()) SideEffect { kept[0] = cur.running }
        Row(Modifier.fillMaxWidth().padding(top = 12.dp).anchor(), verticalAlignment = Alignment.Top) {
            Swap(cur, Modifier.weight(1f).bleedStart(PageEdge), key = { Triple(it.range, it.sum, it.shown.isEmpty()) },
                direction = direction, immediate = late) { plot ->
                Column(Modifier.fillMaxWidth()) {
                    Box(Modifier.fillMaxWidth().height(height)) {
                        if (plot.shown.isEmpty()) {
                            BasicText("等待采样", Modifier.align(Alignment.Center).k("stream.wait"), style = lineType(13, 20, color = c.soft))
                        } else {
                            FlowPlot(plot, focusModelId, height, late)
                            if (plot.sum) BasicText("${plot.shown.size} 个实例合计", Modifier.padding(start = 20.dp).k("stream.sum"),
                                style = lineType(12, 20, color = c.soft))
                        }
                    }
                    if (plot.shown.isNotEmpty()) HistoryAxis(plot.range, plot.end, late, "stream")
                }
            }
            val list = cur.running.ifEmpty { kept[0] }
            val visible by remember(room) { derivedStateOf { room.value > 0f } }
            if (list.isNotEmpty() && (visible || cur.running.isNotEmpty())) Box(Modifier.clipToBounds().layout { item, limits ->
                val p = item.measure(limits)
                layout((p.width * room.value).roundToInt(), p.height) { p.place(0, 0) }
            }.then(if (cur.running.isEmpty()) Modifier.locked() else Modifier).padding(start = 8.dp)) {
                ModelRail(list, focusModelId, late, onToggleFocus, onOpenMenu)
            }
        }
    }
}

@Composable
private fun FlowPlot(plot: FlowData, focus: String?, height: Dp, late: Boolean) {
    val c = LocalColors.current
    val items = plot.shown
    fun Instance.lane() = Lane(if (late) c.soft else c.lanes[color - 1], series, past, focus?.let { it == id }, id)
    val lanes = remember(items, c, focus, late) {
        if (plot.sum) listOf(Lane(if (late) c.soft else c.ink, items.combine { it.series }, items.combine { it.past },
            focus?.let { false }, "total")) else items.map { it.lane() }
    }
    val overlay = if (plot.sum) items.find { it.id == focus }?.lane() else null
    // 移出左边的点只在同一时间窗前移时使用，聚焦、重复刷新不触发横移。
    val previous = remember { arrayOf(plot) }
    val step = remember { intArrayOf(0) }
    val old = previous[0]
    val newStart = plot.ticks.firstOrNull()
    val oldStart = old.ticks.firstOrNull()
    // 时间格合并了所有指标，其他指标的旧采样可能让首格不动。
    val advanced = plot.range == old.range && when {
        newStart != null && oldStart != null && newStart != oldStart -> newStart > oldStart
        else -> items.any { item -> item.past.isNotEmpty() && old.shown.any { it.id == item.id && it.past != item.past } }
    }
    val shift = step[0] + if (advanced) 1 else 0
    SideEffect { previous[0] = plot; step[0] = shift }
    Stream(lanes, height, shift, Modifier.k("stream"), overlay, "最近 ${plot.range.label} 的生成吞吐")
}

@Composable
private fun GlanceSection(machine: Machine, hotAt: Int, dimInk: Color, tag: String, onOpenGpu: () -> Unit) {
    val c = LocalColors.current
    Group(Modifier.padding(top = GroupGap), tag = tag) {
        val top = machine.gpus.maxByOrNull { it.temperature ?: -1.0 }
        if (top == null) {
            Box(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = PageEdge), Alignment.CenterStart) {
                BasicText("没有读到显卡", Modifier.k("glance.text"), style = lineType(15, 22, color = c.soft))
            }
        } else {
            val hot = top.temperature != null && top.temperature >= hotAt
            val temp = top.temperature?.let { "${it.roundToInt()}°C" } ?: "温度不可用"
            val free = if (top.usedBytes != null && top.totalBytes != null) Words.gib(maxOf(0L, top.totalBytes - top.usedBytes)) else "不可用"
            val many = machine.gpus.size > 1
            val name = when {
                many -> "最热的是显卡 ${top.index}，$temp"
                hot -> "显卡 ${top.index} 已到 $temp"
                else -> "显卡 ${top.index} 剩余显存"
            }
            val press = rememberPressProgress(survivesClick = false, targetKey = top.id)
            Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).k("glance")
                .semantics { contentDescription = "显卡 ${top.index}，$temp，剩余显存 $free，查看显卡" }
                .pressFeedback(press, onClick = onOpenGpu).pressFill(press, c.ink.copy(alpha = 0f), c.ink)
                .padding(16.dp, 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                BasicText(name, Modifier.weight(1f).k("glance.name"), style = lineType(15, 22, 500, if (hot) c.warnFg else dimInk))
                BasicText(if (many || hot) "还剩 $free" else free, Modifier.k("glance.right"), style = lineType(13, 18, 600))
                Icon(Glyph.RIGHT, 16.dp, c.soft)
            }
        }
    }
}

@Composable
private fun SearchRow(query: String, only: Boolean, onFocus: () -> Unit, onQuery: (String) -> Unit, onToggleOnly: () -> Unit) {
    val c = LocalColors.current
    val shape = RoundedCornerShape(12.dp)
    val style = lineType(15, 22, color = if (query.isEmpty()) c.muted else c.ink)
    Row(
        Modifier.fillMaxWidth().padding(bottom = 10.dp),
        Arrangement.spacedBy(8.dp),
        Alignment.CenterVertically,
    ) {
        Box(Modifier.weight(1f).k("find"), contentAlignment = Alignment.CenterStart) {
            BasicTextField(
                value = query,
                onValueChange = onQuery,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .onFocusChanged { if (it.isFocused) onFocus() }
                    .semantics { contentDescription = "查找实例" }
                    .k("find.input")
                    .background(c.surfaceElevated, shape).border(1.dp, c.controlLine, shape)
                    .padding(start = 38.dp, end = 12.dp),
                singleLine = true,
                textStyle = style,
                cursorBrush = SolidColor(c.ink),
                decorationBox = { inner ->
                    Box(contentAlignment = Alignment.CenterStart) {
                        if (query.isEmpty()) BasicText("查找实例", style = style)
                        inner()
                    }
                },
            )
            Box(Modifier.padding(start = 14.dp)) { Icon(Glyph.FIND, 16.dp, c.soft) }
        }
        Choice("只看异常", only, onToggleOnly, check = true, tag = "find.only")
    }
}
