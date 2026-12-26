package llmon.app

import java.time.Instant
import java.time.ZoneId
import kotlinx.serialization.json.*
import llmon.app.core.*
import llmon.app.ui.*

private const val GiB = 1L shl 30
private const val MiB = 1L shl 20
private fun JsonObject.str(key: String) = getValue(key).jsonPrimitive.content
private fun JsonObject.optional(key: String) = get(key)?.jsonPrimitive?.contentOrNull
private fun JsonObject.num(key: String) = getValue(key).jsonPrimitive.doubleOrNull
private fun JsonObject.flag(key: String) = get(key)?.jsonPrimitive?.boolean == true
private fun JsonObject.items(key: String) = getValue(key).jsonArray.map { it.jsonObject }
private fun JsonObject.points(key: String) = getValue(key).jsonArray.map { it.jsonPrimitive.doubleOrNull }
private fun JsonObject.strings(key: String) = getValue(key).jsonArray.map { it.jsonPrimitive.content }

fun loadScene(json: String): Pair<AppState, Place> {
    val root = Json.parseToJsonElement(json).jsonObject
    val ui = root.getValue("ui").jsonObject
    val tab = Tab.valueOf(ui.optional("tab")?.uppercase() ?: "DASH")
    val sub = ui["sub"]?.jsonObject?.let {
        if (it.str("kind") == "box") Sub.MachinePage(it.str("id")) else Sub.NoticePage
    }
    val state = AppState(
        // 样式稿导出时固定用浅色，设置页右上角写的也是「浅色」。
        prefs = Prefs(look = Look.LIGHT),
        machines = root.items("machines").map { it.machine() }, appVersion = "v0.3.0",
        network = if (ui.optional("net") == "cell") Network.CELLULAR else Network.WIFI,
        binding = ui["bind"]?.jsonObject?.binding(),
        update = ui["up"]?.jsonObject?.update() ?: Update(),
    )
    return state to Place(tab, ui.optional("detail"), sub, ui.optional("menu") == "machines")
}

private fun JsonObject.machine(): Machine {
    val checked = num("checked")!!.toLong()
    val day = Instant.ofEpochMilli(checked).atZone(ZoneId.of("Asia/Shanghai")).toLocalDate()
    fun time(hm: String): Long = day.atTime(hm.substringBefore(':').toInt(), hm.substringAfter(':').toInt())
        .atZone(ZoneId.of("Asia/Shanghai")).toInstant().toEpochMilli()
    return Machine(
        id = str("id"), name = str("name"), scope = Scope.valueOf(str("key").uppercase()),
        version = str("version"), route = num("route")!!.toInt(), checkedAt = checked,
        loading = flag("loading"), staleSince = num("stale")!!.toLong().takeIf { it > 0 },
        trouble = when (optional("trouble")) {
            "wrong" -> Trouble.OTHER_MACHINE
            "key" -> Trouble.KEY
            "domain" -> Trouble.DOMAIN
            "old" -> Trouble.OLD
            else -> when {
                flag("away") -> Trouble.AWAY
                flag("offline") -> Trouble.UNREACHABLE
                else -> Trouble.NONE
            }
        },
        addresses = items("addrs").map {
            val via = if (it.str("kind") == "ts") Via.TAILSCALE else Via.valueOf(it.str("kind").uppercase())
            val status = if (it.str("state") == "fail") AddressState.FAILED else AddressState.valueOf(it.str("state").uppercase())
            AddressView(it.str("url"), via, status, it.optional("reason").orEmpty())
        },
        instances = items("insts").map { it.instance() }, gpus = items("gpus").map { it.gpu() },
        alerts = items("alerts").map {
            val kind = if (it.str("kind") == "gpu") AlertKind.HOT else AlertKind.valueOf(it.str("kind").uppercase())
            Alert(it.str("id"), kind, it.optional("inst"), it.optional("gpu")?.toInt(), it.str("title"), it.str("text"))
        },
        past = items("recent").map {
            PastAlert(it.str("id"), it.str("inst"), it.str("what"), time(it.str("from")), time(it.str("to")))
        },
    )
}

private fun JsonObject.instance() = Instance(
    id = str("id"), name = str("name"), state = RunState.valueOf(str("state").uppercase()),
    framework = str("fw"), model = str("model"), address = str("addr"), modelIds = strings("ids"),
    revision = num("rev")?.toInt(), generation = num("gen"), prompt = num("prompt"),
    processing = num("proc")?.toInt(), queued = num("queue")?.toInt(), queueAlert = flag("queueAlert"),
    vramBytes = num("vram")?.let { (it * GiB).toLong() }, ttftMs = num("ttft"), ttftWithQueue = !flag("noQueue"),
    kvRatio = num("kv"), kvNote = str("kvNote"), since = num("since")?.toLong(),
    startedAt = optional("startAt")?.toLong()?.takeIf { it > 0 }, restarts = num("restarts")!!.toInt(),
    reason = str("reason"), shortReason = optional("short").orEmpty(), log = strings("log"), blocked = str("blocked"),
    color = str("color").removePrefix("var(--c").removeSuffix(")").toInt(), series = points("series"),
)

private fun JsonObject.gpu(): Gpu {
    val parts = if (flag("legacy")) null else items("parts").map { GpuPart(it.str("id"), (it.num("gib")!! * GiB).toLong()) }
    val other = parts?.let { (num("other")!! * GiB).toLong() }
    return Gpu(
        id = str("id"), index = num("index")!!.toInt(), name = str("name"),
        temperature = num("temp"), power = num("power"), utilization = num("util"),
        usedBytes = parts?.sumOf { it.bytes }?.plus(other!!) ?: (num("usedOnly")!! * GiB).toLong(),
        totalBytes = (num("total")!! * GiB).toLong(), parts = parts, otherBytes = other,
        temperatures = points("temps"), utilizations = points("utils").map { it?.div(100) },
    )
}

private fun JsonObject.binding(): Binding {
    val step = BindStep.valueOf(str("step").uppercase())
    val done = flag("done") || step == BindStep.UPDATE
    val fail = optional("fail").orEmpty()
    return Binding(step, error = fail.ifEmpty { optional("err").orEmpty() }, name = if (done) "home-linux" else "",
        scope = if (done) Scope.valueOf(optional("key")?.uppercase() ?: "OPERATE") else null,
        addresses = if (fail.isNotEmpty() && step == BindStep.VERIFY) listOf(
            AddressView("http://192.168.1.20:8766", Via.LAN, AddressState.FAILED),
            AddressView("http://100.64.0.10:8766", Via.TAILSCALE, AddressState.FAILED),
            AddressView("https://llm.example.com", Via.DOMAIN, AddressState.FAILED),
        ) else if (!done) emptyList() else listOf(
            AddressView("http://192.168.1.20:8766", Via.LAN, AddressState.OK),
            AddressView("http://100.64.0.10:8766", Via.TAILSCALE, AddressState.OK),
            AddressView("https://llm.example.com", Via.DOMAIN),
        ),
        diffs = if (step != BindStep.UPDATE) emptyList() else listOf(
            BindDiff("管理密钥", "手机（k3f9a2bc）", "手机-新（p7d1x0qe）"),
            BindDiff("域名地址", "没有", "https://llm.example.com"),
            BindDiff("地址顺序", "Tailscale、局域网", "局域网、Tailscale、域名"),
        ),
    )
}

private fun JsonObject.update(): Update {
    val step = when (optional("why") ?: str("st")) {
        "new" -> UpdateStep.AVAILABLE
        "allow" -> UpdateStep.NOT_ALLOWED
        "load" -> UpdateStep.LOADING
        "paused" -> UpdateStep.PAUSED
        "ready" -> UpdateStep.READY
        "source" -> UpdateStep.SOURCE_DOWN
        "cut" -> UpdateStep.CUT
        "space" -> UpdateStep.NO_SPACE
        "badsum" -> UpdateStep.BAD_SUM
        "badsign" -> UpdateStep.BAD_SIGNATURE
        else -> error(str("st"))
    }
    return Update(step, "v0.4.0", 9 * MiB, (optional("got")?.toLong() ?: 0) * MiB)
}
