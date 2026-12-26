package llmon.app.live

import kotlinx.coroutines.*
import llmon.app.core.*
import llmon.app.data.*
import llmon.app.net.*
import llmon.app.ui.*

private const val badKey = "管理密钥不对或已吊销。请在网页新建一把。"
private const val mismatch = "连到的不是二维码写的那台推理机器。"

internal fun Trouble.addressReason() = when (this) {
    Trouble.KEY -> "管理密钥无效"
    Trouble.DOMAIN -> "这个域名没登记"
    Trouble.OLD -> "版本太旧"
    Trouble.AWAY -> "当前网络到不了"
    Trouble.OTHER_MACHINE -> "不是同一台，已停止使用"
    else -> "连接超时"
}

internal fun Attempt.view() = AddressView(address.url, address.via, state,
    reason?.let { troubleOf(it.failure).addressReason() }.orEmpty())

private fun Pick.message() = bindingMessage ?: when (trouble) {
    Trouble.KEY -> badKey
    Trouble.DOMAIN -> {
        val host = attempts.find { it.reason == failure }?.address?.url?.substringAfter("://")
        "这把管理密钥不能通过 $host 使用。请在网页给它添加这个域名。"
    }
    Trouble.OLD -> "请升级推理机器上的 local-llm-monitor。手机需要更新的版本。"
    Trouble.OTHER_MACHINE -> mismatch
    Trouble.AWAY -> "当前网络到不了这台推理机器，请连接局域网或开启 Tailscale"
    else -> (if (attempts.size == 1) "连不上这个地址" else "所有地址都连不上") + "。请确认手机和推理机器在同一个网络，或开启 Tailscale。"
}

private val Via.title get() = label.removePrefix("经").trim()
private fun SavedMachine.withManual(url: String) = (addresses + SavedAddress(url)).distinctBy { it.url }.take(5)
    .map { if (it.url == url) it.copy(connected = true) else it }

private fun differences(old: SavedMachine, info: Wire.Info, proposed: List<SavedAddress>, oldName: String?) = buildList {
    fun diff(name: String, before: String, after: String) {
        if (before != after) add(BindDiff(name, before.ifEmpty { "没有" }, after.ifEmpty { "没有" }))
    }
    fun key(name: String?, id: String) = if (name.isNullOrEmpty()) id else "$name（$id）"
    if (old.keyId != info.keyId) diff("管理密钥", key(oldName, old.keyId), key(info.keyName, info.keyId))
    val was = old.addresses.map { (Address.parse(it.url) as Parsed.Ok).address }
    val addresses = proposed.map { (Address.parse(it.url) as Parsed.Ok).address }
    fun List<Address>.urls(via: Via) = filter { it.via == via }.joinToString("、") { it.url }
    for (via in Via.entries) diff("${via.title}地址", was.urls(via), addresses.urls(via))
    diff("地址顺序", was.joinToString("、") { it.via.title }, addresses.joinToString("、") { it.via.title })
}

internal class BindingFlow(private val app: LiveSource) {
    var page: Binding? = null
        private set(value) { field = value; app.render() }
    private var job: Job? = null
    private var secret: Secret? = null
    private var expectedId: String? = null
    private var info: Wire.Info? = null
    private var fingerprint: String? = null
    private var proposed = emptyList<SavedAddress>()

    fun reset(next: Binding? = null) {
        job?.cancel()
        job = null
        expectedId = null
        secret = null
        info = null
        fingerprint = null
        proposed = emptyList()
        page = next
    }

    fun scan(text: String) {
        val start = Binding(BindStep.SCAN, page?.rekey)
        when (val code = BindCode.parse(text)) {
            BindCode.Error.NEWER -> reset(start.copy(error = "请更新手机软件，这个二维码要新版本才能读。"))
            is BindCode.Ok -> verify(start.copy(step = BindStep.VERIFY), code.addresses.distinct(), code.secret, code.machineId)
            else -> reset(start.copy(error = "这不是绑定推理机器的二维码。请扫描网页新建管理密钥时显示的二维码。"))
        }
    }

    fun connect(url: String, key: String) {
        val parsed = Address.parse(url)
        val start = Binding(BindStep.MANUAL, page?.rekey, urlError = when (parsed) {
            is Parsed.Ok -> ""
            Parsed.Error.PUBLIC_IP -> "不能用公网 IP，请改用域名"
            else -> "要写成 http://地址:端口 或 https://域名"
        }, keyError = when {
            key.isBlank() -> "请填写管理密钥"
            !Secret.format.matches(key) -> badKey
            else -> ""
        })
        if (parsed !is Parsed.Ok || start.keyError.isNotEmpty()) return reset(start)
        verify(start, listOf(parsed.address), Secret(key), null)
    }

    fun retry() {
        val b = page ?: return
        if (job?.isActive == true || info != null) return
        val addresses = b.addresses.map { (Address.parse(it.url) as Parsed.Ok).address }
        verify(Binding(b.step, b.rekey), addresses, secret ?: return, expectedId)
    }

    private fun verify(start: Binding, addresses: List<Address>, key: Secret, expected: String?) {
        val target = app.saved.machines.find { it.id == start.rekey }
        val wrong = target?.let { "这不是 ${it.name}" }
        if (wrong != null && expected != null && expected != target.id) return reset(Binding(BindStep.SCAN, start.rekey, error = wrong))
        val views = addresses.map { AddressView(it.url, it.via, AddressState.TRYING) }.toMutableList()
        reset(start.copy(busy = true, addresses = views.toList()))
        secret = key
        expectedId = expected
        job = app.visible?.launch {
            suspend fun pick() = app.router.pick(addresses, key, app.network.value, expected ?: start.rekey,
                bound = false, all = true) { attempt, found ->
                views[addresses.indexOf(attempt.address)] = attempt.view()
                val b = page!!
                page = b.copy(name = found?.hostname ?: b.name, scope = found?.scope ?: b.scope, addresses = views.toList())
            }
            var result = pick()
            while (result.failure?.limited == true) {
                delay(result.failure.waitMs)
                result = pick()
            }
            val route = result.route
            route?.api?.close()
            val next = route?.info
            val b = start.copy(addresses = result.attempts.map { it.view() })
            if (next == null || (expected != null && expected != next.machineId) || (target != null && next.machineId != target.id)) {
                val different = next != null || result.trouble == Trouble.OTHER_MACHINE
                page = when {
                    different -> b.copy(error = wrong ?: mismatch)
                    b.step == BindStep.MANUAL && result.trouble == Trouble.KEY -> b.copy(keyError = badKey)
                    else -> b.copy(error = result.message())
                }
                return@launch
            }
            info = next
            fingerprint = result.newFingerprint
            val old = app.saved.machines.find { it.id == next.machineId }
            proposed = when {
                target != null -> target.addresses
                old != null && expected == null -> old.withManual(addresses.single().url)
                else -> b.addresses.map { SavedAddress(it.url, it.state == AddressState.OK) }
            }
            val diffs = old?.let { differences(it, next, proposed, app.readers[it.id]?.keyName) }.orEmpty()
            page = b.copy(step = if (old == null) BindStep.VERIFY else BindStep.UPDATE,
                name = next.hostname, scope = next.scope, diffs = diffs)
        }
    }

    fun save() {
        val b = page ?: return
        val verified = info ?: return
        val key = secret ?: return
        if (b.busy || b.addresses.none { it.state == AddressState.OK }) return
        val first = app.saved.machines.isEmpty()
        page = b.copy(busy = true, error = "")
        job = app.scope.launch {
            val encrypted = withContext(Dispatchers.IO) { app.vault.encrypt(verified.machineId, key) }
            if (encrypted == null) {
                page = b.copy(error = "手机没能保存管理密钥，请重试。")
                return@launch
            }
            app.router.reset(verified.machineId)
            if (b.rekey != null) {
                app.store.edit { it.changeKey(b.rekey, verified, encrypted, fingerprint) }
                app.snack("已更新绑定")
            } else {
                app.store.edit {
                    // 已存满五个地址时，手填通过的地址可能不在保存列表里。
                    if (proposed.none { a -> a.connected }) it.changeKey(verified.machineId, verified, encrypted, fingerprint)
                        .copy(current = verified.machineId)
                    else it.bind(verified, proposed, encrypted, fingerprint, app.now())
                }
                app.bound(verified.machineId, b.step == BindStep.UPDATE)
            }
            reset(if (first) Binding(BindStep.NOTICE, name = b.name) else null)
        }
    }
}
