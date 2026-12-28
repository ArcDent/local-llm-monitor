package llmon.app.core

import org.junit.Assert.*
import org.junit.Test
import java.time.ZoneOffset

class BoardTest {
    private val idle = Instance("z", "chatbot", RunState.RUNNING, generation = 0.0, prompt = 0.0, processing = 0, queued = 0)
    private val machine = Machine("m", "home", instances = listOf(idle))

    @Test fun allFourAreRequiredForIdle() {
        assertTrue(Board.of(machine, 1000).rows.single().idle)
        val partial = listOf(idle.copy(generation = null), idle.copy(prompt = null), idle.copy(processing = null),
            idle.copy(queued = null), idle.copy(generation = 0.1), idle.copy(prompt = 0.1), idle.copy(processing = 1),
            idle.copy(queued = 1), idle.copy(state = RunState.STOPPED), idle.copy(state = RunState.FAILED))
        val board = Board.of(machine.copy(instances = partial), 1000)
        assertFalse(board.rows.any { it.idle })
        // 读得到的几个加起来，和网页的总数一样。
        assertEquals(0.1, board.generation)
        assertEquals(1, board.processing)
        assertEquals(1, board.queued)
        val silent = Board.of(machine.copy(instances = listOf(idle.copy(generation = null, queued = null))), 1000)
        assertEquals("不可用", silent.throughput)
        assertNull(silent.queued)
        assertEquals("0", Board.of(machine.copy(instances = listOf(idle.copy(state = RunState.STOPPED))), 1000).throughput)
        assertEquals("不可用", Board.of(machine.copy(instances = listOf(idle.copy(state = RunState.DISCONNECTED))), 1000).throughput)
        assertEquals("不可用", board.rows[0].generation)
        assertEquals("不可用", board.rows[3].queued)
        assertEquals("不可用", board.rows[0].vram)
        for (row in board.rows.takeLast(2)) {
            assertNull(row.generation)
            assertNull(row.queued)
            assertNull(row.vram)
        }
    }

    @Test fun totalsOrderAgesAndStaleness() {
        val instances = listOf(idle.copy(generation = 10000.0, processing = 3, vramBytes = 1610612736),
            idle.copy(id = "a", state = RunState.STOPPED, since = 0, generation = 100.0),
            idle.copy(id = "b", state = RunState.STARTING, startedAt = 18000),
            idle.copy(id = "c", generation = 500.0, processing = 1, queued = 3), idle.copy(id = "d", state = RunState.STARTING))
        val board = Board.of(machine.copy(instances = instances), 60000)
        assertEquals(instances, board.rows.map { it.instance })
        assertEquals("10.5K", board.throughput)
        assertEquals(4, board.processing)
        assertEquals(3, board.queued)
        assertEquals("1.5 GiB", board.rows[0].vram)
        assertEquals("停了 1 分钟", board.rows[1].stopped)
        assertEquals("已用 42 秒，可以离开", board.rows[2].spent)
        assertNull(board.rows[4].spent)
        assertEquals("0", Board.of(machine, 11001).throughput)
        assertNull(Board.of(machine.copy(loading = true), 11001).generation)
    }

    @Test fun onlyOtherMachinesWithAlertsCount() {
        val a = Alert("a", AlertKind.EXITED, title = "chatbot 意外退出", text = "")
        val current = machine.copy(alerts = listOf(a))
        val all = listOf(current, machine.copy(id = "ok"), current.copy(id = "other"),
            machine.copy(id = "third", alerts = listOf(a, a.copy(id = "b"))))
        assertEquals("另外 2 台推理机器有 3 项异常", Board.of(current, 1000, all).others)
        assertEquals("", Board.of(current, 1000, all.take(2)).others)
    }

    @Test fun tokMsGibPctBoundaries() {
        val tok = mapOf(0.0 to "0", 0.5 to "1", 999.5 to "1000", 1000.0 to "1,000", 9999.5 to "10,000",
            10000.0 to "10.0K", 10050.0 to "10.1K", 12345.0 to "12.3K")
        for ((input, expected) in tok) assertEquals(expected, Words.tokens(input))
        assertEquals("1000" to "ms", Words.millis(999.5))
        assertEquals("1.0" to "s", Words.millis(1000.0))
        // 期望值是样式稿里 toFixed(1) 实际算出来的。
        for ((input, expected) in mapOf(1150.0 to "1.1", 1250.0 to "1.3", 9950.0 to "9.9")) assertEquals(expected to "s", Words.millis(input))
        assertEquals("10.3K", Words.tokens(10350.0))
        assertEquals("0 GiB", Words.gib(0))
        assertEquals("1 GiB", Words.gib(1L shl 30))
        assertEquals("1.3 GiB", Words.gib(5L shl 28))
        assertEquals("0%", Words.percent(0.0049))
        assertEquals("1%", Words.percent(0.005))
        assertEquals("100%", Words.percent(1.0))
    }

    @Test fun agoSecsAndClocks() {
        val ago = mapOf(0L to "1 分钟", 89999L to "1 分钟", 90000L to "2 分钟", 3569999L to "59 分钟",
            3570000L to "1 小时", 86369999L to "23 小时", 86370000L to "1 天", 172800000L to "2 天")
        for ((now, expected) in ago) assertEquals(expected, Words.ago(0, now))
        val secs = mapOf(0L to "1 秒", 1499L to "1 秒", 1500L to "2 秒", 59499L to "59 秒", 59500L to "1 分 0 秒", 61500L to "1 分 2 秒")
        for ((now, expected) in secs) assertEquals(expected, Words.spent(0, now))
        assertEquals("03:02", Words.clock(120000, ZoneOffset.ofHours(3)))
        assertEquals("3:02", Words.shortClock(120000, ZoneOffset.ofHours(3)))
    }

    @Test fun compactCodesAndRunningOrder() {
        assertEquals("Q4", Words.code2(" _q-4-Test"))
        assertEquals("问答", Words.code2("【问答】模型"))
        assertEquals(listOf("z", "a"), machine.copy(instances = listOf(idle, idle.copy(state = RunState.STARTING),
            idle.copy(id = "a"))).running.map { it.id })
    }
}
