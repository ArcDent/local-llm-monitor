package llmon.app.core

val Machine.running: List<Instance> get() = instances.filter { it.state == RunState.RUNNING }

data class Board(
    val generation: Double?, val processing: Int?, val queued: Int?,
    val rows: List<Row>, val otherMachines: Int, val otherAlerts: Int,
) {
    val throughput: String get() = generation?.let(Words::tokens) ?: "不可用"
    val others: String get() = if (otherAlerts == 0) "" else "另外 $otherMachines 台推理机器有 $otherAlerts 项异常"

    data class Row(val instance: Instance, val idle: Boolean, val generation: String?, val queued: String?,
                   val vram: String?, val spent: String?, val stopped: String?)

    companion object {
        fun of(machine: Machine, now: Long, machines: List<Machine> = emptyList()): Board {
            val live = machine.running
            // 和网页一样把读得到的加起来，一个都读不到才算不可用。
            val quiet = !machine.loading && machine.instances.all { it.state != RunState.DISCONNECTED && it.state != RunState.UNAVAILABLE }
            fun total(read: (Instance) -> Double?): Double? {
                val values = live.mapNotNull(read)
                return if (machine.loading || values.isEmpty() && (live.isNotEmpty() || !quiet)) null else values.sum()
            }
            val generation = total { it.generation }
            val processing = total { it.processing?.toDouble() }?.toInt()
            val queued = total { it.queued?.toDouble() }?.toInt()
            val rows = machine.instances.map { x ->
                val on = x.state == RunState.RUNNING
                val idle = on && x.generation == 0.0 && x.prompt == 0.0 && x.processing == 0 && x.queued == 0
                val start = x.startedAt?.takeIf { x.state == RunState.STARTING }
                val stop = x.since?.takeIf { x.state == RunState.STOPPED }
                Row(x, idle,
                    if (on) x.generation?.let(Words::tokens) ?: "不可用" else null,
                    if (on) x.queued?.toString() ?: "不可用" else null,
                    if (on) x.vramBytes?.let(Words::gib) ?: "不可用" else null,
                    start?.let { "已用 ${Words.spent(it, now)}，可以离开" }, stop?.let { "停了 ${Words.ago(it, now)}" })
            }
            val others = machines.filter { it.id != machine.id && it.alerts.isNotEmpty() }
            return Board(generation, processing, queued, rows, others.size, others.sumOf { it.alerts.size })
        }
    }
}
