package llmon.app.core

import org.junit.Assert.*
import org.junit.Test

class WatchTest {
    private val failed = Wire.Issue("failure", AlertKind.FAILED, "a", "chatbot", 10, "显存不足，还差 2.6 GiB")
    private val queue = Wire.Issue("queue", AlertKind.QUEUE, "b", "coder", 11, "3 个请求正在排队，已持续 40 秒")
    private val healthy = Checked("m", "home-linux", Wire.Alerts(500, true, emptyList(), emptyList()))
    private fun report(vararg issues: Wire.Issue, complete: Boolean = true) =
        healthy.copy(alerts = Wire.Alerts(500, complete, issues.toList(), emptyList()))
    private fun temperature(value: Double?) = healthy.copy(gpus = listOf(
        Wire.Card("card", 0, "GPU", null, null, null, null, value, null)))
    private fun plan(check: Checked, before: Memory = Memory(), prefs: Prefs = Prefs()) = Watch.plan(before, listOf(check), prefs, 500)

    @Test fun sevenNoticesUseApprovedCopyAndTargets() {
        for ((kind, title) in mapOf(AlertKind.FAILED to "启动失败", AlertKind.CRASH_LOOP to "反复崩溃",
            AlertKind.EXITED to "意外退出", AlertKind.QUEUE to "在排队", AlertKind.SLOW to "首 token 延迟变慢")) {
            val issue = failed.copy(kind = kind)
            val notice = plan(report(issue)).notices.single()
            assertEquals(Delivery.SEND, notice.delivery)
            assertEquals("chatbot $title", notice.title)
            assertEquals("home-linux · ${issue.text}", notice.text)
            assertEquals("a", notice.entries.single().instanceId)
        }
        val hot = plan(temperature(87.0)).notices.single()
        assertEquals("home-linux 显卡温度过高", hot.title)
        assertEquals("显卡 0 已达 87°C，提醒温度为 85°C", hot.text)
        assertEquals(0, hot.entries.single().gpuIndex)
        val lost = healthy.copy(alerts = null, trouble = Trouble.UNREACHABLE)
        val notice = plan(lost, plan(lost).memory).notices.single()
        assertEquals("连不上 home-linux", notice.title)
        assertEquals("手机连续两次都没能通过已保存的地址连接", notice.text)
    }

    @Test fun persistentFailureOnlyRingsOnceAndRecursAfterRecovery() {
        var memory = Memory()
        repeat(12) { i ->
            val next = plan(report(failed), memory)
            assertEquals(if (i == 0) 1 else 0, next.notices.size)
            memory = Memory.decode(next.memory.encode())
            assertEquals(next.memory, memory)
        }
        val recovery = plan(healthy, memory)
        assertEquals(Delivery.UPDATE, recovery.notices.single().delivery)
        assertEquals("chatbot 已恢复", recovery.notices.single().title)
        assertTrue(plan(healthy, recovery.memory).notices.isEmpty())
        assertEquals(Delivery.SEND, plan(report(failed.copy(id = "again")), recovery.memory).notices.single().delivery)
    }

    @Test fun incompleteMissingAndRestartingOnlyAdd() {
        val first = plan(report(failed)).memory
        for (check in listOf(report(complete = false), healthy.copy(alerts = null), healthy.copy(restarting = setOf("a")))) {
            assertTrue(plan(check, first).notices.isEmpty())
            assertEquals(first, plan(check, first).memory)
        }
        val next = plan(report(queue, complete = false), first)
        assertEquals(2, next.notices.single().entries.size)
        assertEquals(Delivery.SEND, next.notices.single().delivery)
        val recent = healthy.copy(alerts = healthy.alerts!!.copy(recent = listOf(failed.copy(endedAt = 400))))
        assertTrue(plan(recent).notices.isEmpty())
        assertTrue(plan(healthy).notices.isEmpty())
    }

    @Test fun seenAndMutedArePerIncident() {
        val seen = Watch.seen(Memory(), "m", listOf(failed.id))
        val saved = Memory.decode(seen.encode())
        val checks = listOf(report(failed), report(failed).copy(machineId = "other"))
        assertEquals("other", Watch.plan(saved, checks, Prefs(), 500).notices.single().machineId)
        assertTrue(plan(report(failed), plan(report(complete = false), saved).memory).notices.isEmpty())
        assertTrue(plan(healthy, saved).notices.isEmpty())
        val check = report(queue)
        val mute = Prefs(muted = setOf(AlertKind.QUEUE))
        assertTrue(plan(check, prefs = mute).notices.isEmpty())
        assertEquals(1, check.alerts!!.alerts.size)
        val first = plan(check).memory
        val off = plan(check, first, mute)
        assertEquals(Delivery.WITHDRAW, off.notices.single().delivery)
        assertTrue(plan(check, off.memory).notices.isEmpty())
        assertEquals("排队已结束", plan(healthy, first).notices.single().title)
    }

    @Test fun onlyTwoConsecutiveRealFailuresCount() {
        val down = healthy.copy(alerts = null, trouble = Trouble.UNREACHABLE)
        val once = plan(down)
        assertTrue(once.notices.isEmpty())
        val other = listOf(Failure.Offline, Failure.NoAddress, Failure.Http(401, "invalid_key"), Failure.Http(421, "wrong_host"),
            Failure.UnsupportedApi, Failure.Http(429, "too_many_failures"), Failure.Http(503, "unavailable"), Failure.WrongMachine)
        for (f in other) {
            val interrupted = plan(down.copy(trouble = troubleOf(f)), once.memory)
            assertTrue(interrupted.notices.isEmpty())
            assertTrue(plan(down, interrupted.memory).notices.isEmpty())
        }
        val two = plan(down, Memory.decode(once.memory.encode()))
        assertEquals(Delivery.SEND, two.notices.single().delivery)
        assertTrue(plan(down, two.memory).notices.isEmpty())
        assertTrue(plan(down.copy(trouble = Trouble.AWAY), two.memory).notices.isEmpty())
        assertEquals(Delivery.UPDATE, plan(healthy, two.memory).notices.single().delivery)
    }

    @Test fun temperatureHysteresisAndMissingValues() {
        var memory = Memory()
        val notices = listOf(86.0, 84.0, 85.0, null, 82.1).flatMap { t ->
            val next = plan(temperature(t), memory)
            memory = Memory.decode(next.memory.encode())
            next.notices
        }
        assertEquals(1, notices.count { it.delivery == Delivery.SEND })
        assertFalse(notices.any { "已恢复" in it.title })
        val cooled = plan(temperature(82.0), memory)
        assertEquals(Delivery.UPDATE, cooled.notices.single().delivery)
        assertEquals("显卡 0 已恢复", cooled.notices.single().title)
        assertEquals(Delivery.SEND, plan(temperature(85.0), cooled.memory).notices.single().delivery)
        assertTrue(plan(temperature(null)).notices.isEmpty())
        assertTrue(plan(temperature(89.9), prefs = Prefs(hotAt = 90)).notices.isEmpty())
        val seen = Watch.seen(Memory(), "m", listOf("hot:card"))
        assertTrue(plan(temperature(85.0), plan(temperature(84.0), seen).memory).notices.isEmpty())
    }

    @Test fun heatRequiresAConfirmedReadingPerCardAndHonorsTheSwitch() {
        val check = temperature(85.0)
        val first = plan(check).memory
        val other = check.gpus.single().copy(id = "another", index = 1, temperature = 30.0)
        val partial = temperature(81.0).copy(alerts = report(complete = false).alerts)
        for (missing in listOf(partial, healthy, healthy.copy(gpus = listOf(other)), temperature(null))) {
            assertEquals(first, plan(missing, first).memory)
        }
        val muted = Prefs(muted = setOf(AlertKind.HOT, AlertKind.LOST))
        assertTrue(plan(check, prefs = muted).notices.isEmpty())
        val down = healthy.copy(alerts = null, trouble = Trouble.UNREACHABLE)
        assertTrue(plan(down, plan(down, prefs = muted).memory, muted).notices.isEmpty())
        assertEquals("显卡 0 已达 85°C，提醒温度为 80°C", plan(check, prefs = Prefs(hotAt = 80)).notices.single().text)
    }

    @Test fun mergePerMachineThenUpdateWithoutRingingAndWithdrawOnUnbind() {
        val all = report(failed, queue).copy(gpus = temperature(87.0).gpus)
        val first = plan(all)
        val merged = first.notices.single()
        assertEquals("home-linux 有 3 项异常", merged.title)
        assertEquals("chatbot、coder、显卡 0", merged.text)
        assertEquals(listOf(failed.text, queue.text), merged.entries.take(2).map { it.text })
        val remaining = plan(report(failed).copy(gpus = temperature(80.0).gpus), Memory.decode(first.memory.encode()))
        assertEquals(Delivery.UPDATE, remaining.notices.single().delivery)
        assertEquals("chatbot 启动失败", remaining.notices.single().title)
        val unbound = Watch.plan(remaining.memory, emptyList(), Prefs(), 900)
        assertEquals(Delivery.WITHDRAW, unbound.notices.single().delivery)
        assertEquals(Memory(), unbound.memory)
    }
}
