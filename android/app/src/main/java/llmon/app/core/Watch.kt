package llmon.app.core

import kotlinx.serialization.json.*
import kotlin.math.roundToInt

internal val Wire.Card.hotId get() = "hot:$id"
internal val Wire.Card.degrees get() = temperature!!.roundToInt()

/** 每轮列出全部已绑定的推理机器。读取失败也要列出，解除绑定才省略。 */
data class Checked(
    val machineId: String, val name: String, val alerts: Wire.Alerts? = null,
    val gpus: List<Wire.Card> = emptyList(), val trouble: Trouble = Trouble.NONE,
    val restarting: Set<String> = emptySet(),
)

data class Entry(
    val id: String, val kind: AlertKind, val subject: String, val title: String, val text: String,
    val instanceId: String? = null, val gpuIndex: Int? = null,
)

data class Record(val misses: Int = 0, val active: List<Entry> = emptyList(), val seen: Set<String> = emptySet())

data class Memory(val machines: Map<String, Record> = emptyMap()) {
    fun encode(): String = buildJsonObject {
        for ((id, record) in machines) putJsonObject(id) {
            put("misses", record.misses)
            putJsonArray("seen") { record.seen.forEach { add(it) } }
            putJsonArray("active") {
                for (entry in record.active) addJsonObject {
                    put("id", entry.id)
                    put("kind", entry.kind.name)
                    put("subject", entry.subject)
                    put("title", entry.title)
                    put("text", entry.text)
                    entry.instanceId?.let { put("instanceId", it) }
                    entry.gpuIndex?.let { put("gpuIndex", it) }
                }
            }
        }
    }.toString()

    companion object {
        fun decode(text: String): Memory = Memory(Json.parseToJsonElement(text).jsonObject.mapValues { (_, value) ->
            val record = value.jsonObject
            val active = record.getValue("active").jsonArray.map {
                val item = it.jsonObject
                fun field(key: String) = item.getValue(key).jsonPrimitive.content
                Entry(field("id"), AlertKind.valueOf(field("kind")), field("subject"), field("title"), field("text"),
                    item["instanceId"]?.jsonPrimitive?.content, item["gpuIndex"]?.jsonPrimitive?.int)
            }
            Record(record.getValue("misses").jsonPrimitive.int, active,
                record.getValue("seen").jsonArray.map { it.jsonPrimitive.content }.toSet())
        })
    }
}

enum class Delivery { SEND, UPDATE, WITHDRAW }
data class Notice(val machineId: String, val delivery: Delivery, val at: Long, val title: String = "",
                  val text: String = "", val entries: List<Entry> = emptyList())
data class Plan(val memory: Memory, val notices: List<Notice>)

object Watch {
    fun seen(memory: Memory, machineId: String, alertIds: Collection<String>): Memory {
        val old = memory.machines[machineId] ?: Record()
        return Memory(memory.machines + (machineId to old.copy(seen = old.seen + alertIds)))
    }

    fun plan(before: Memory, results: List<Checked>, prefs: Prefs, now: Long): Plan {
        val notices = mutableListOf<Notice>()
        val records = results.associate { check ->
            val id = check.machineId
            val old = before.machines[id] ?: Record()
            val next = advance(old, check, prefs)
            if (next.active != old.active) notices.add(notice(check, old.active, next.active, prefs, now))
            id to next
        }
        for (id in before.machines.keys - records.keys) notices.add(Notice(id, Delivery.WITHDRAW, now))
        return Plan(Memory(records), notices)
    }

    private fun advance(old: Record, check: Checked, prefs: Prefs): Record {
        val misses = if (check.trouble == Trouble.UNREACHABLE) minOf(2, old.misses + 1) else 0
        val report = check.alerts.takeIf { check.trouble == Trouble.NONE }
        val current = mutableMapOf<String, Entry>()
        for (a in report?.alerts.orEmpty()) {
            current[a.id] = Entry(a.id, a.kind, a.instanceName, a.alert().title, a.text, instanceId = a.instanceId)
        }
        val cooled = mutableSetOf<String>()
        if (check.trouble == Trouble.NONE) for (card in check.gpus) {
            val t = card.temperature ?: continue
            if (t <= prefs.hotAt - 3) cooled.add(card.hotId)
            if (t >= prefs.hotAt) {
                val label = "显卡 ${card.index}"
                current[card.hotId] = Entry(card.hotId, AlertKind.HOT, label, "${check.name} 显卡温度过高",
                    "$label 已达 ${card.degrees}°C，提醒温度为 ${prefs.hotAt}°C", gpuIndex = card.index)
            }
        }
        if (misses == 2) current["lost"] = Entry("lost", AlertKind.LOST, check.name, "连不上 ${check.name}",
            "手机连续两次都没能通过已保存的地址连接")

        // 漏读和重新启动期间只加新异常，不能凭列表少了一项就撤掉旧的。
        fun keep(id: String, instanceId: String?): Boolean = when {
            report?.complete != true || id in current -> true
            id.startsWith("hot:") -> id !in cooled
            instanceId == null -> id != "lost" && check.restarting.isNotEmpty()
            else -> instanceId in check.restarting
        }
        val seen = old.seen.filterTo(mutableSetOf()) { keep(it, null) }
        val active = mutableListOf<Entry>()
        for (entry in old.active) {
            if (!keep(entry.id, entry.instanceId)) continue
            if (entry.kind in prefs.muted) seen.add(entry.id) else active.add(current[entry.id] ?: entry)
            current.remove(entry.id)
        }
        active.addAll(current.values.filter { it.id !in seen && it.kind !in prefs.muted })
        return Record(misses, active, seen)
    }

    private fun notice(check: Checked, old: List<Entry>, active: List<Entry>, prefs: Prefs, now: Long): Notice {
        val id = check.machineId
        if (active.isEmpty()) {
            if (old.all { it.kind in prefs.muted }) return Notice(id, Delivery.WITHDRAW, now)
            val single = old.singleOrNull()
            val title = if (single?.kind == AlertKind.QUEUE) "排队已结束" else "${single?.subject ?: check.name} 已恢复"
            return Notice(id, Delivery.UPDATE, now, title, check.name)
        }
        val fresh = active.any { item -> old.none { it.id == item.id } }
        val mode = if (fresh) Delivery.SEND else Delivery.UPDATE
        val one = active.singleOrNull()
        val title = one?.title ?: "${check.name} 有 ${active.size} 项异常"
        val text = when {
            one == null -> active.joinToString("、") { it.subject }
            one.instanceId != null -> "${check.name} · ${one.text}"
            else -> one.text
        }
        return Notice(id, mode, now, title, text, active)
    }
}
