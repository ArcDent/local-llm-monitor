package llmon.app.ui.bind

import android.Manifest
import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.FirstBaseline
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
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
import llmon.app.ui.parts.*
import llmon.app.ui.theme.*

private fun scopeLabel(scope: Scope) = when (scope) {
    Scope.READ -> "只读"
    Scope.FULL -> "完全"
    Scope.OPERATE -> "看和启停"
}

@Composable
fun Bind(binding: Binding, state: AppState, send: (Action) -> Unit) {
    val nav = LocalNav.current
    val insets = LocalInsets.current
    val context = LocalContext.current
    val hasMachines = state.machines.isNotEmpty()
    val rekey = binding.rekey != null

    val leaves = rekey || binding.step == BindStep.HOME || binding.step == BindStep.UPDATE
    var leaving by remember(binding.step, binding.rekey) { mutableStateOf(false) }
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
        val scroll = remember(binding.step, binding.rekey) { ScrollState(0) }
        val previous = remember { arrayOf(binding.step) }
        val entering = remember(scroll) { previous[0] != binding.step }
        SideEffect { previous[0] = binding.step }
        val urgent = binding.error.isNotEmpty() || binding.urlError.isNotEmpty() || binding.keyError.isNotEmpty()
        Swap(binding to scroll, key = { it.first.step to it.first.rekey }, immediate = urgent) { (current, position) ->
            val active = position === scroll && !leaving && nav.turn?.closing != true && state.binding != null
            val canBack = current.step != BindStep.NOTICE && (current.rekey != null || current.step != BindStep.HOME || hasMachines)
            // 退场的步骤保留原滚动位置，新步骤从顶端开始。
            Column(Modifier.fillMaxSize().verticalScroll(position)
                .padding(start = 20.dp, end = 20.dp, top = insets.top, bottom = insets.bottom + 24.dp)) {
                when (current.step) {
                    BindStep.HOME -> HomeStep(canBack, ::stepBack, ::goScan, send)
                    BindStep.PERMISSION -> PermissionStep(canBack, ::stepBack) { if (active) send(it) }
                    BindStep.SCAN -> ScanStep(current, active, entering, canBack, ::stepBack) {
                        if (it is Action.BindTo && it.step != BindStep.SCAN) leaving = true
                        if (it !is Action.Scanned || !leaving) send(it)
                    }
                    BindStep.MANUAL -> ManualStep(current, canBack, ::stepBack, send)
                    BindStep.VERIFY -> VerifyStep(current, canBack, ::stepBack, ::goScan, send)
                    BindStep.UPDATE -> UpdateStep(current, canBack, ::stepBack, { nav.back() }, send)
                    BindStep.NOTICE -> NoticeStep(send)
                }
            }
        }
    }
}

@Composable
private fun BindHeader(title: String, showBack: Boolean, onBack: () -> Unit) {
    val c = LocalColors.current
    Box(Modifier.height(48.dp), contentAlignment = Alignment.CenterStart) {
        if (showBack) IconBtn(Glyph.LEFT, "返回", onBack, size = 20.dp, modifier = Modifier.k("back"))
    }
    Spacer(Modifier.height(4.dp))
    BasicText(title.wrappable(), Modifier.k("title"), style = type(26, 550, c.ink, leading = 1.31f))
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
    Column(verticalArrangement = Arrangement.spacedBy(12.dp), content = content)
}

@Composable
private fun HomeStep(canBack: Boolean, onBack: () -> Unit, onScan: () -> Unit, send: (Action) -> Unit) {
    BindHeader("绑定推理机器", canBack, onBack)
    Spacer(Modifier.height(12.dp))
    BasicText(
        "请在推理机器的网页新建管理密钥（推荐选择「完全」权限），再用手机扫描二维码。",
        Modifier.k("lead"),
        style = type(14, 450, LocalColors.current.soft),
    )
    ActionStack {
        Btn("扫码绑定", BtnKind.MAIN, onScan, wide = true, modifier = Modifier.k("act.0"))
        Btn("手动填写", BtnKind.NORMAL, { send(Action.BindTo(BindStep.MANUAL)) }, wide = true, modifier = Modifier.k("act.1"))
    }
}

@Composable
private fun PermissionStep(canBack: Boolean, onBack: () -> Unit, send: (Action) -> Unit) {
    val context = LocalContext.current
    val activity = LocalActivity.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val currentSend by rememberUpdatedState(send)
    var asked by remember { mutableLongStateOf(0) }

    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        // 系统不再弹窗时会立刻返回拒绝，人来不及点，这时改去系统设置。
        if (granted) currentSend(Action.BindTo(BindStep.SCAN))
        else if (SystemClock.elapsedRealtime() - asked < 400 &&
            activity?.shouldShowRequestPermissionRationale(Manifest.permission.CAMERA) != true) {
            currentSend(Action.OpenSystemSettings(SystemPage.CAMERA))
        }
    }
    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME && hasCameraPermission(context)) currentSend(Action.BindTo(BindStep.SCAN))
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    BindHeader("相机权限", canBack, onBack)
    Spacer(Modifier.height(12.dp))
    BasicText("需要使用相机扫描绑定二维码。也可以手动填写地址和管理密钥。", Modifier.k("lead"), style = type(14, 450, LocalColors.current.soft))
    ActionStack {
        Btn(
            "允许使用相机",
            BtnKind.MAIN,
            onClick = {
                asked = SystemClock.elapsedRealtime()
                launcher.launch(Manifest.permission.CAMERA)
            },
            wide = true,
            modifier = Modifier.k("act.0"),
        )
        Btn("去系统设置", onClick = { send(Action.OpenSystemSettings(SystemPage.CAMERA)) },
            wide = true, modifier = Modifier.k("camera.settings"))
        Btn("手动填写", BtnKind.NORMAL, { send(Action.BindTo(BindStep.MANUAL)) }, wide = true, modifier = Modifier.k("act.1"))
    }
}

@Composable
private fun ScanStep(binding: Binding, active: Boolean, entering: Boolean, canBack: Boolean, onBack: () -> Unit, send: (Action) -> Unit) {
    var cameraError by remember { mutableStateOf(false) }
    var resetToken by remember { mutableIntStateOf(0) }

    BindHeader("扫描二维码", canBack, onBack)
    Spacer(Modifier.height(20.dp))
    Scanner(active, binding.error, resetToken, { send(Action.Scanned(it)) }, { cameraError = it }, entering = entering)
    Spacer(Modifier.height(20.dp))
    when {
        binding.error.isNotEmpty() || cameraError -> {
            ErrText(binding.error.ifEmpty { "打不开相机，请手动填写。" })
            Pill("重新扫描", onClick = { resetToken++; send(Action.BindTo(BindStep.SCAN)) },
                modifier = Modifier.k("rescan"), textModifier = Modifier.k("rescan.text"))
        }
        else -> BasicText("对准网页新建管理密钥时显示的二维码。", Modifier.k("lead"), style = type(14, 450, LocalColors.current.soft))
    }
    ActionStack {
        Btn("手动填写", BtnKind.NORMAL, { send(Action.BindTo(BindStep.MANUAL)) }, wide = true, modifier = Modifier.k("act.0"))
    }
}

@Composable
private fun ManualStep(binding: Binding, canBack: Boolean, onBack: () -> Unit, send: (Action) -> Unit) {
    // 管理密钥只能留在内存，不能用 rememberSaveable 写进系统状态。
    var url by remember { mutableStateOf("") }
    var key by remember { mutableStateOf("") }

    BindHeader("手动填写", canBack, onBack)
    Spacer(Modifier.height(14.dp))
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
    bottomDivider: Boolean,
    valueColor: Color = LocalColors.current.ink,
) {
    val c = LocalColors.current
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .let { if (bottomDivider) it.edgeLine(c.line, top = false, bottom = true) else it }
            .padding(top = 10.dp, bottom = if (bottomDivider) 11.dp else 10.dp),
        Arrangement.spacedBy(16.dp),
        Alignment.Top,
    ) {
        BasicText(key, Modifier.k("kv.$index.key"), style = type(14, 450, c.soft))
        Box(Modifier.weight(1f), contentAlignment = Alignment.TopEnd) {
            if (value.isNotEmpty()) {
                BasicText(value.wrappable(), Modifier.k("kv.$index.value"),
                    style = type(14, valueWeight, valueColor).copy(textAlign = TextAlign.End))
            }
        }
    }
}

@Composable
private fun VerifyStep(binding: Binding, canBack: Boolean, onBack: () -> Unit, onRescan: () -> Unit, send: (Action) -> Unit) {
    val c = LocalColors.current
    val nameText = when {
        binding.name.isNotEmpty() -> binding.name
        binding.busy -> "正在连接"
        binding.error.isNotEmpty() -> "没有连上"
        else -> "正在连接"
    }
    val firstOk = binding.addresses.indexOfFirst { it.state == AddressState.OK }
    val canBind = !binding.busy && binding.name.isNotEmpty() && firstOk >= 0
    val scopeText = when (binding.scope) {
        Scope.FULL -> "完全（推荐 · 可看状态、启停并管理实例、端口与模型）"
        Scope.OPERATE -> scopeLabel(Scope.OPERATE)
        Scope.READ -> scopeLabel(Scope.READ)
        null -> ""
    }

    BindHeader("核对", canBack, onBack)
    Spacer(Modifier.height(20.dp))
    KvRow("推理机器", nameText, 0, valueWeight = 600, bottomDivider = true)
    KvRow(
        key = "密钥权限",
        value = scopeText,
        index = 1,
        valueWeight = 450,
        bottomDivider = false,
        valueColor = if (binding.scope == Scope.FULL) c.goodFg else c.ink,
    )

    when (binding.scope) {
        Scope.OPERATE -> Note(Tone.WARN, "这把管理密钥可以看状态和启停；改端口、开启生产和模型管理需要「完全」权限。", Modifier.k("note.0"))
        Scope.READ -> Note(Tone.WARN, "这把管理密钥只能查看状态和日志，不能启停或修改配置。", Modifier.k("note.0"))
        else -> Unit
    }

    Spacer(Modifier.height(16.dp))
    binding.addresses.forEachIndexed { i, addr ->
        AddrRow(addr, using = false, index = i, topDivider = true, sub = if (i == firstOk) "已连接" else "")
    }

    if (binding.error.isNotEmpty()) {
        Spacer(Modifier.height(6.dp))
        ErrText(binding.error)
        // 手机没能保存密钥时直接再点「绑定」，不用重新连接。
        if (!canBind) Pill("重试", onClick = { send(Action.Retry) }, modifier = Modifier.k("rescan"), textModifier = Modifier.k("rescan.text"))
    } else {
        Spacer(Modifier.height(10.dp))
        BasicText("有一个地址连通就能绑定，其余的以后会接着试。", Modifier.k("lead"), style = type(13, 450, c.soft, leading = 1.54f))
    }

    ActionStack {
        Btn(if (binding.scope == Scope.READ) "以只读权限绑定" else "绑定", BtnKind.MAIN, { send(Action.SaveBinding) },
            enabled = canBind, wide = true, modifier = Modifier.k("act.0"))
        if (binding.scope == Scope.READ) Btn("换一把管理密钥", BtnKind.NORMAL, onRescan, wide = true, modifier = Modifier.k("act.1"))
    }
}

@Composable
private fun DiffRow(label: String, value: String, tag: String, valueColor: Color) {
    val c = LocalColors.current
    // 网格两列高取较高一列，首行基线对齐但不像 Row.alignByBaseline 那样把行高撑大。
    Layout(
        content = {
            BasicText(label, style = type(13, 450, c.soft, leading = 1.54f))
            BasicText(value.wrappable(), style = type(14, 450, valueColor))
        },
        modifier = Modifier.fillMaxWidth().k(tag),
    ) { measurables, constraints ->
        val col = maxOf(if (fontScale > 1.15f) 55 else 48, kotlin.math.ceil(39f * fontScale + 4).toInt()).dp.roundToPx()
        val left = measurables[0].measure(constraints.copy(minWidth = col, maxWidth = col, minHeight = 0))
        val right = measurables[1].measure(constraints.copy(minWidth = 0, maxWidth = (constraints.maxWidth - col).coerceAtLeast(0), minHeight = 0))
        val dy = left[FirstBaseline] - right[FirstBaseline]
        layout(constraints.maxWidth, maxOf(left.height, right.height)) {
            left.place(0, 0)
            right.place(col, dy)
        }
    }
}

@Composable
private fun UpdateStep(binding: Binding, canBack: Boolean, onBack: () -> Unit, onCancel: () -> Unit, send: (Action) -> Unit) {
    val c = LocalColors.current
    BindHeader("更新绑定", canBack, onBack)
    Spacer(Modifier.height(12.dp))
    BasicText("这台推理机器已经绑定过，下面几项和手机上保存的不同。".wrappable(), Modifier.k("lead"), style = type(14, 450, c.soft))
    Spacer(Modifier.height(16.dp))
    binding.diffs.forEachIndexed { i, diff ->
        Column(Modifier.fillMaxWidth().edgeLine(c.line, top = false, bottom = true).padding(top = 10.dp, bottom = 11.dp)) {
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
        Btn("取消", BtnKind.NORMAL, onCancel, wide = true, modifier = Modifier.k("act.1"))
    }
}

@Composable
private fun NoticeStep(send: (Action) -> Unit) {
    BindHeader("接收通知", showBack = false, onBack = {})
    BasicText(
        "生产实例异常时接收提醒。",
        Modifier.k("lead"),
        style = type(14, 450, LocalColors.current.soft),
    )
    ActionStack {
        Btn("开启通知", BtnKind.NORMAL, { send(Action.Notices(true)) }, wide = true, modifier = Modifier.k("act.0"))
        Btn("以后再说", BtnKind.NORMAL, { send(Action.Notices(false)) }, wide = true, modifier = Modifier.k("act.1"))
    }
}
