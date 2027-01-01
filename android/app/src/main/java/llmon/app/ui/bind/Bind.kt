package llmon.app.ui.bind

import android.Manifest
import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import llmon.app.core.AddressState
import llmon.app.core.Scope
import llmon.app.ui.*
import llmon.app.ui.frame.LocalNav
import llmon.app.ui.ops.MonoField
import llmon.app.ui.ops.scopeName
import llmon.app.ui.parts.*
import llmon.app.ui.settings.MachineAddress
import llmon.app.ui.theme.*

@Composable
fun Bind(binding: Binding, state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val insets = LocalInsets.current
    val context = LocalContext.current
    val hasMachines = state.machines.isNotEmpty()
    val rekey = binding.rekey != null

    val leaves = rekey || binding.step == BindStep.HOME || binding.step == BindStep.UPDATE
    val screen = if (binding.step == BindStep.PERMISSION) BindStep.SCAN else binding.step
    var leaving by remember(screen, binding.rekey) { mutableStateOf(false) }
    fun stepBack() {
        leaving = true
        if (leaves) nav.back() else send(Action.BindTo(BindStep.HOME))
    }
    fun goScan() = send(Action.BindTo(scanStep(context)))

    // 直接离开的由 Frame 处理返回手势。其余步骤退回首屏，通知页当作「以后再说」。
    BackHandler(enabled = !leaves && binding.step != BindStep.NOTICE) {
        stepBack()
    }
    BackHandler(enabled = binding.step == BindStep.NOTICE) { send(Action.Notices(false)) }

    Column(Modifier.fillMaxSize().imePadding()) {
        val scroll = remember(screen, binding.rekey) { ScrollState(0) }
        val previous = remember { arrayOf(screen) }
        val entering = remember(scroll) { previous[0] != screen }
        SideEffect { previous[0] = screen }
        val urgent = binding.error.isNotEmpty() || binding.urlError.isNotEmpty() || binding.keyError.isNotEmpty()
        Swap(binding to scroll, key = { it.second }, immediate = urgent) { (current, position) ->
            val active = position === scroll && !leaving && nav.turn?.closing != true && state.binding != null
            // 退场的步骤保留原滚动位置，新步骤从顶端开始。
            Column(Modifier.fillMaxSize().verticalScroll(position)
                .padding(start = PageEdge, end = PageEdge, top = insets.top, bottom = insets.bottom + 24.dp)) {
                when (current.step) {
                    BindStep.HOME -> HomeStep(hasMachines || current.rekey != null, ::stepBack, ::goScan, send)
                    BindStep.PERMISSION, BindStep.SCAN -> ScanStep(current, active, entering, ::stepBack) {
                        if (active && !leaving) {
                            if (it is Action.BindTo && it.step == BindStep.MANUAL) leaving = true
                            send(it)
                        }
                    }
                    BindStep.MANUAL -> ManualStep(current, ::stepBack, send)
                    BindStep.VERIFY -> VerifyStep(current, ::stepBack, ::goScan, send)
                    BindStep.UPDATE -> UpdateStep(current, ::stepBack, { nav.back() }, send)
                    BindStep.NOTICE -> NoticeStep(send)
                }
            }
        }
    }
}

@Composable
private fun BindHeader(title: String, showBack: Boolean, onBack: () -> Unit) {
    if (showBack) BackBar("返回", onBack = onBack) else Spacer(Modifier.height(52.dp))
    BasicText(title, Modifier.padding(4.dp).k("title"), style = lineType(22, 28, 600))
}

@Composable
private fun ErrText(text: String) {
    BasicText(
        text.wrappable(),
        Modifier.k("err.0").semantics { liveRegion = LiveRegionMode.Assertive },
        style = type(14, 450, LocalColors.current.badFg),
    )
}

@Composable
private fun ActionStack(content: @Composable ColumnScope.() -> Unit) {
    Spacer(Modifier.height(20.dp))
    Column(verticalArrangement = Arrangement.spacedBy(10.dp), content = content)
}

@Composable
private fun HomeStep(canBack: Boolean, onBack: () -> Unit, onScan: () -> Unit, send: (Action) -> Unit) {
    BindHeader("绑定推理机器", canBack, onBack)
    Spacer(Modifier.height(12.dp))
    BasicText(
        "请在推理机器的网页新建管理密钥（推荐选择「完全」权限），再用手机扫描二维码。",
        Modifier.padding(horizontal = 4.dp).k("lead"),
        style = type(14, 450, LocalColors.current.soft),
    )
    ActionStack {
        Btn("扫码绑定", BtnKind.MAIN, onScan, wide = true, modifier = Modifier.k("act.0"))
        Btn("手动填写", BtnKind.NORMAL, { send(Action.BindTo(BindStep.MANUAL)) }, wide = true, onPage = true, modifier = Modifier.k("act.1"))
    }
}

@Composable
private fun CameraRequest(send: (Action) -> Unit) {
    val context = LocalContext.current
    val activity = LocalActivity.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val currentSend by rememberUpdatedState(send)
    var asked by remember { mutableLongStateOf(0) }
    var blocked by remember { mutableStateOf(false) }
    var granted by remember { mutableStateOf(false) }
    fun resumeScan() {
        // 授权回调和回到前台可能同时到达。
        if (!granted) {
            granted = true
            currentSend(Action.BindTo(BindStep.SCAN))
        }
    }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (allowed) resumeScan() else {
            blocked = activity?.shouldShowRequestPermissionRationale(Manifest.permission.CAMERA) != true
            if (blocked && SystemClock.elapsedRealtime() - asked < 400) {
                currentSend(Action.OpenSystemSettings(SystemPage.CAMERA))
            }
        }
    }
    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME && hasCameraPermission(context)) resumeScan()
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    Column(Modifier.fillMaxWidth().height(350.dp).k("finder").background(LocalColors.current.well, RoundedCornerShape(18.dp)),
        Arrangement.spacedBy(14.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
        BasicText("扫码要用到相机", Modifier.k("camera.title"), style = type())
        if (!blocked) Btn("允许使用相机", BtnKind.MAIN, {
            asked = SystemClock.elapsedRealtime()
            launcher.launch(Manifest.permission.CAMERA)
        }, modifier = Modifier.k("act.0"))
        Pill("去系统设置", onClick = { send(Action.OpenSystemSettings(SystemPage.CAMERA)) }, modifier = Modifier.k("camera.settings"))
    }
}

@Composable
private fun ScanStep(binding: Binding, active: Boolean, entering: Boolean, onBack: () -> Unit, send: (Action) -> Unit) {
    val context = LocalContext.current
    var cameraError by remember { mutableStateOf(false) }
    var resetToken by remember { mutableIntStateOf(0) }
    val permission = binding.step == BindStep.PERMISSION
    BindHeader("扫描二维码", true, onBack)
    Spacer(Modifier.height(16.dp))
    val recognized = if (permission) {
        CameraRequest(send)
        false
    } else Scanner(active, binding.error, resetToken, { send(Action.Scanned(it)) }, { cameraError = it }, entering = entering)
    Spacer(Modifier.height(16.dp))
    if (binding.error.isNotEmpty() || cameraError) {
        ErrText(binding.error.ifEmpty { "打不开相机，请手动填写。" })
        Pill("重新扫描", onClick = { resetToken++; send(Action.BindTo(scanStep(context))) },
            modifier = Modifier.k("rescan"), textModifier = Modifier.k("rescan.text"))
    } else {
        val text = when {
            permission -> "拒绝过的话，要到系统设置里打开。"
            recognized -> "已识别"
            else -> "正在识别网页上的绑定二维码…"
        }
        BasicText(text, Modifier.padding(horizontal = 4.dp).k("lead"), style = type(color = LocalColors.current.soft))
    }
    ActionStack {
        Btn("手动填写", BtnKind.NORMAL, { send(Action.BindTo(BindStep.MANUAL)) }, wide = true, onPage = true,
            modifier = Modifier.k(if (permission) "act.1" else "act.0"))
    }
}

@Composable
private fun ManualStep(binding: Binding, onBack: () -> Unit, send: (Action) -> Unit) {
    // 管理密钥只能留在内存，不能用 rememberSaveable 写进系统状态。
    var url by remember { mutableStateOf("") }
    var key by remember { mutableStateOf("") }

    BindHeader("手动填写", true, onBack)
    Spacer(Modifier.height(12.dp))
    Field("管理 API 地址", url, { url = it }, binding.urlError, placeholder = "https://llm.example.com",
        modifier = Modifier.k("field.0"), labelModifier = Modifier.k("field.0.label"))
    Spacer(Modifier.height(14.dp))
    MonoField("管理密钥", key, { key = it }, error = binding.keyError, secret = true, mono = false,
        placeholder = "llmon_ 开头", enabled = !binding.busy, inputModifier = Modifier.k("field.1"), labelModifier = Modifier.k("field.1.label"))
    if (binding.error.isNotEmpty()) {
        Spacer(Modifier.height(6.dp))
        ErrText(binding.error)
    }
    ActionStack {
        Btn(if (binding.busy) "正在连接" else "连接", BtnKind.MAIN, { send(Action.Connect(url, key)) },
            enabled = !binding.busy, wide = true, modifier = Modifier.k("act.0"))
    }
}

@Composable
private fun KvRow(
    key: String,
    value: String,
    index: Int,
    valueWeight: Int,
    valueColor: Color = LocalColors.current.ink,
) {
    val c = LocalColors.current
    Layout(content = {
        BasicText(key, Modifier.k("kv.$index.key"), style = type(color = c.soft))
        BasicText(value.wrappable(), Modifier.k("kv.$index.value"),
            style = type(14, valueWeight, valueColor).copy(textAlign = TextAlign.End))
    }, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(16.dp, 10.dp)) { items, limits ->
        val available = limits.maxWidth - 16.dp.roundToPx()
        val label = items[0].maxIntrinsicWidth(limits.maxHeight)
        val total = label + items[1].maxIntrinsicWidth(limits.maxHeight)
        val width = if (total > available) (label.toFloat() * available / total).toInt()
            .coerceAtLeast(items[0].minIntrinsicWidth(limits.maxHeight)) else label
        val left = items[0].measure(limits.copy(minWidth = 0, minHeight = 0, maxWidth = width))
        val right = items[1].measure(limits.copy(minWidth = 0, minHeight = 0, maxWidth = available - width))
        layout(limits.maxWidth, maxOf(limits.minHeight, left.height, right.height)) {
            left.place(0, 0)
            right.place(limits.maxWidth - right.width, 0)
        }
    }
}

@Composable
private fun VerifyStep(binding: Binding, onBack: () -> Unit, onRescan: () -> Unit, send: (Action) -> Unit) {
    val c = LocalColors.current
    val nameText = when {
        binding.name.isNotEmpty() -> binding.name
        !binding.busy && binding.error.isNotEmpty() -> "没有连上"
        else -> "正在连接"
    }
    val firstOk = binding.addresses.indexOfFirst { it.state == AddressState.OK }
    val canBind = !binding.busy && binding.name.isNotEmpty() && firstOk >= 0
    val scopeText = when (binding.scope) {
        Scope.FULL -> "完全（推荐 · 可看状态、启停并管理实例、端口与模型）"
        else -> binding.scope?.let(::scopeName).orEmpty()
    }

    BindHeader("核对", true, onBack)
    Spacer(Modifier.height(20.dp))
    Group(tag = "group.0") {
        KvRow("推理机器", nameText, 0, valueWeight = 600)
        KvRow("密钥权限", scopeText, 1, valueWeight = 450, valueColor = if (binding.scope == Scope.FULL) c.goodFg else c.ink)
    }
    val warning = when (binding.scope) {
        Scope.OPERATE -> "这把管理密钥可以看状态和启停；改端口、开启生产和模型管理需要「完全」权限。"
        Scope.READ -> "这把管理密钥只能查看状态和日志，不能启停或修改配置。"
        else -> null
    }
    if (warning != null) Note(null, warning, Modifier.padding(top = 12.dp).k("note.0"))
    Spacer(Modifier.height(16.dp))
    Group(tag = "group.1") {
        binding.addresses.forEachIndexed { i, addr ->
            MachineAddress(addr, i, if (i == firstOk) "已连接" else "")
        }
    }

    if (binding.error.isNotEmpty()) {
        Spacer(Modifier.height(6.dp))
        ErrText(binding.error)
        // 手机没能保存密钥时直接再点「绑定」，不用重新连接。
        if (!canBind) Pill("重试", onClick = { send(Action.Retry) }, modifier = Modifier.k("rescan"), textModifier = Modifier.k("rescan.text"))
    } else if (binding.busy || firstOk < 0 || binding.addresses.any { it.state == AddressState.FAILED || it.state == AddressState.OTHER }) {
        Spacer(Modifier.height(10.dp))
        BasicText("有一个地址连通就能绑定，其余的以后会接着试。", Modifier.padding(horizontal = 4.dp).k("lead"), style = type(13, 450, c.soft, leading = 1.54f))
    }

    ActionStack {
        Btn(if (binding.scope == Scope.READ) "以只读权限绑定" else "绑定", BtnKind.MAIN, { send(Action.SaveBinding) },
            enabled = canBind, wide = true, modifier = Modifier.k("act.0"))
        if (binding.scope == Scope.READ) Btn("换一把管理密钥", BtnKind.NORMAL, onRescan, wide = true, onPage = true, modifier = Modifier.k("act.1"))
    }
}

@Composable
private fun DiffRow(label: String, value: String, tag: String, valueColor: Color) {
    val c = LocalColors.current
    val scale = LocalDensity.current.fontScale
    Row(Modifier.fillMaxWidth().k(tag)) {
        BasicText(label, Modifier.width((48 * scale).dp), style = type(color = c.soft))
        BasicText(value.wrappable(), style = type(color = valueColor))
    }
}

@Composable
private fun UpdateStep(binding: Binding, onBack: () -> Unit, onCancel: () -> Unit, send: (Action) -> Unit) {
    val c = LocalColors.current
    BindHeader("更新绑定", true, onBack)
    Spacer(Modifier.height(12.dp))
    BasicText("这台推理机器已经绑定过，下面几项和手机上保存的不同。".wrappable(), Modifier.padding(horizontal = 4.dp).k("lead"), style = type(14, 450, c.soft))
    Spacer(Modifier.height(16.dp))
    binding.diffs.forEachIndexed { i, diff ->
        Column(Modifier.fillMaxWidth().let { if (i > 0) it.edgeLine(c.line) else it }.padding(vertical = 10.dp)) {
            BasicText(diff.name, Modifier.k("diff.$i.name"), style = type(14, 500, c.ink))
            Spacer(Modifier.height(4.dp))
            DiffRow("原来", diff.old, "diff.$i.0", c.soft)
            DiffRow("更新后", diff.new, "diff.$i.1", c.ink)
        }
    }
    if (binding.error.isNotEmpty()) {
        Spacer(Modifier.height(6.dp))
        ErrText(binding.error)
    }
    ActionStack {
        Btn("更新绑定", BtnKind.MAIN, { send(Action.SaveBinding) }, enabled = !binding.busy, wide = true, modifier = Modifier.k("act.0"))
        Btn("取消", BtnKind.NORMAL, onCancel, wide = true, onPage = true, modifier = Modifier.k("act.1"))
    }
}

@Composable
private fun NoticeStep(send: (Action) -> Unit) {
    BindHeader("接收通知", showBack = true) { send(Action.Notices(false)) }
    BasicText(
        "生产实例异常时接收提醒。",
        Modifier.padding(horizontal = 4.dp).k("lead"),
        style = type(14, 450, LocalColors.current.soft),
    )
    ActionStack {
        Btn("开启通知", BtnKind.MAIN, { send(Action.Notices(true)) }, wide = true, modifier = Modifier.k("act.0"))
        Btn("以后再说", BtnKind.NORMAL, { send(Action.Notices(false)) }, wide = true, onPage = true, modifier = Modifier.k("act.1"))
    }
}
