package llmon.app.ui.board

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.*
import kotlin.math.abs
import llmon.app.core.*
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.*
import llmon.app.ui.frame.into
import llmon.app.ui.frame.out
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class BoardMotionTest {
    private val daily = loadScene(resource("scenes/daily")).first
    private val machine = daily.machine!!.copy(checkedAt = 0)
    private val hot = Alert("hot", AlertKind.HOT, gpuIndex = 0, title = "显卡过热", text = "显卡 0 达到 99°C")
    private val warning = machine.copy(alerts = listOf(hot), gpus = machine.gpus.map { it.copy(temperature = 99.0) })
    private fun board(m: Machine) = daily.copy(machines = listOf(m))

    @Test fun readingDoesNotInterruptAlertRecovery() = film(board(machine)) {
        frames({ state = board(warning) }, 2) { node("todo.0") }
        val refreshed = machine.copy(instances = machine.instances.map { it.copy(generation = 60.0) })
        var n = 0
        val y = frames({ state = board(machine) }) {
            if (++n == 9) test.runOnUiThread { state = board(refreshed) }
            top("fig.gen.label")!!
        }
        assertSmooth("告警收起中刷新", y)
    }

    @Test fun alertCoversFigures() = film(board(machine)) {
        val pixels = frames({ state = board(warning) }, 21) {
            if (node("todo.0") == null) null else {
                val img = test.onNodeWithTag("todo.0", true).captureToImage().toPixelMap()
                (5 until img.height - 5 step 2).sumOf { y -> (0 until img.width step 2).count { img[it, y].red < .8f } }
            }
        }.filterNotNull()
        assertEquals("告警文字下面不能透出总吞吐 $pixels", 1, pixels.distinct().size)
    }

    @Test fun repeatedHeatOpensAgain() = film(board(warning)) {
        val end = top("fig.gen.label")!!
        val close = frames({ state = board(machine) }) { top("fig.gen.label")!! }
        assertSmooth("过热恢复收起", close)
        assertNull(node("todo.0"))
        val y = frames({ state = board(warning) }) { top("fig.gen.label")!! }
        assertEquals(end, y.last())
        assertEquals(listOf(close.last(), end), y.distinct())
    }

    @Test fun draggingReleasesRows() = film(board(machine), height = 570) {
        val tag = "inst.${machine.instances.first().id}"
        val row = test.onNodeWithTag(tag, true)
        val before = top(tag)!!
        row.performTouchInput { down(center); moveBy(Offset(0f, -180f)) }
        val scrolled = top(tag)!!
        val y = frames({ state = board(machine.copy(instances = machine.instances.reversed())) }, 22) { top(tag)!! }
        row.performTouchInput { cancel() }
        assertTrue(scrolled < before - 20)
        assertTrue(y.last() > scrolled + 50)
    }

    @Test fun heldRowWaitsForRelease() = film(board(machine)) {
        val tag = "inst.${machine.instances.first().id}"
        val row = test.onNodeWithTag(tag, true)
        test.onNodeWithTag("inst.${machine.instances.last().id}", true).performScrollTo()
        test.waitForIdle()
        row.performTouchInput { down(center) }
        val fault = hot.copy(kind = AlertKind.FAILED, id = "failure")
        val past = PastAlert("past", "示例", "排过队", 1, 2)
        val changed = warning.copy(alerts = listOf(hot, fault), past = listOf(past), trouble = Trouble.AWAY,
            instances = machine.instances.reversed())
        val y = frames({ state = board(changed) }) { top(tag)!! }
        test.mainClock.autoAdvance = false
        row.performTouchInput { up() }
        val release = frames({}) { top(tag)!! }
        assertEquals("按住时不挪行 $y", 1, y.distinct().size)
        assertTrue(release.last() > y.first() + 190)
        assertSmooth("松手让位", y + release)
    }

    @Test fun pressAfterScrollStaysPut() = film(board(machine), height = 570) {
        val tag = "inst.${machine.instances.first().id}"
        val before = top(tag)!!
        val row = test.onNodeWithTag(tag, true)
        test.onNodeWithTag("inst.${machine.instances.last().id}", true).performScrollTo()
        test.waitForIdle()
        val scrolled = top(tag)!!
        assertTrue("$before $scrolled", scrolled < before - 50)
        test.mainClock.autoAdvance = false
        row.performTouchInput { down(center) }
        val hold = frames({ state = board(warning) }) { top(tag)!! }
        assertEquals("滚动后按住也不挪行 $hold", scrolled, hold.first(), 0f)
        assertEquals("$hold", 1, hold.distinct().size)
        test.mainClock.autoAdvance = false
        row.performTouchInput { up() }
        assertSmooth("滚动后松手", frames({}) { top(tag)!! })
    }

    @Test fun alertsCollapseInPlaceAndMoreMatches() = film(board(machine)) {
        val base = top("fig.gen.label")!!
        val fault = Alert("f1", AlertKind.FAILED, instanceId = "chatbot", title = "chatbot 启动失败", text = "显存不足")
        val other = Machine("nas-lab", "nas-lab", alerts = listOf(Alert("o1", AlertKind.QUEUE, title = "排队", text = "")))

        val openWarn = frames({ state = board(warning) }) { top("fig.gen.label")!! }
        assertTrue("首条告警当帧到位：$openWarn", openWarn.distinct() == listOf(base, base + 64f))

        // 故障 0ms 直接到位。
        val both = warning.copy(alerts = listOf(hot, fault))
        val addFault = frames({ state = board(both) }, 4) { top("fig.gen.label")!! }
        assertTrue("故障应 0ms 到位：$addFault", addFault.first { it != addFault.first() } - addFault.first() > 40f)

        test.onNodeWithTag("todo.0.title", true).assertTextEquals(fault.title)
        test.onNodeWithTag("todo.1", true).assertDoesNotExist()
        test.onNodeWithTag("todo.more", true).performClick()
        test.onNodeWithTag("todo.1.title", true).assertTextEquals(hot.title)
        test.onNodeWithTag("todo.more", true).performClick()
        test.waitForIdle()
        // 中间一条恢复在原处 260ms 收起，最后一条恢复连留白一起收。
        val dropOne = frames({ state = board(machine.copy(alerts = listOf(fault))) }) { top("fig.gen.label")!! }
        assertSmooth("单条告警收起", dropOne)
        val dropLast = frames({ state = board(machine) }) { top("fig.gen.label")!! }
        assertSmooth("最后一条告警含留白收起", dropLast)
        assertEquals(base, dropLast.last(), 0.5f)

        // 「另外几台推理机器有几项异常」和故障一样 0ms 到位，恢复时 260ms 连留白一起收。
        val twoIdle = daily.copy(machines = listOf(machine, other.copy(alerts = emptyList())))
        frames({ state = twoIdle }, 2) { top("fig.gen.label")!! }
        val base2 = top("fig.gen.label")!!
        val openMore = frames({ state = daily.copy(machines = listOf(machine, other)) }, 4) { top("fig.gen.label")!! }
        assertTrue("其他机器异常应 0ms 到位：$openMore", openMore.first { it != base2 } - base2 > 55f)
        val closeMore = frames({ state = twoIdle }) { top("fig.gen.label")!! }
        assertSmooth("其他机器异常收起", closeMore)
        assertEquals(base2, closeMore.last(), 0.5f)
    }

    @Test fun lostNotesAppearImmediatelyAndCollapseSmoothly() = film(board(machine)) {
        val base = top("fig.gen.label")!!
        val offline = machine.copy(staleSince = 1_798_093_828_000L, trouble = Trouble.UNREACHABLE, route = -1, checkedAt = 1L)
        val appear = frames({ state = board(offline) }, 4) { top("fig.gen.label")!! }
        assertTrue("断线与检查延迟应 0ms 到位：$appear", appear.first { it != base } - base > 200f)
        assertNotNull(node("note.0"))
        assertNotNull(node("note.1"))

        val recover = frames({ state = board(machine) }) { top("fig.gen.label")!! }
        assertSmooth("断线与延迟恢复收起", recover)
        assertEquals(base, recover.last(), 0.5f)

        val badKey = machine.copy(staleSince = 1_798_093_828_000L, trouble = Trouble.KEY, route = -1)
        val keyAppear = frames({ state = board(badKey) }, 4) { top("fig.gen.label")!! }
        assertTrue("密钥失效应 0ms 到位：$keyAppear", keyAppear.distinct() == listOf(base, base + 100f))
        val keyClose = frames({ state = board(machine) }) { top("fig.gen.label")!! }
        assertSmooth("密钥失效恢复收起", keyClose)
        assertEquals(base, keyClose.last(), 0.5f)
    }

    @Test fun pastSwipeDismissesSmoothlyAcrossCountsAndKeepsA11y() {
        val p1 = PastAlert("r1", "chatbot", "崩溃过", 1_798_052_520_000L, 1_798_052_640_000L)
        val p2 = PastAlert("r2", "coder", "排过队", 1_798_076_460_000L, 1_798_076_580_000L)
        val p3 = PastAlert("r3", "q4-test", "变慢过", 1_798_082_400_000L, 1_798_083_060_000L)
        val start = board(machine.copy(past = listOf(p1, p2, p3)))
        film(start, height = 2000) {
            fun dismissPending() {
                val id = sent.filterIsInstance<Action.DismissPast>().lastOrNull()?.id ?: return
                val cur = state.machine!!
                if (cur.past.any { it.id == id }) {
                    state = state.copy(machines = listOf(cur.copy(past = cur.past.filterNot { it.id == id })))
                }
            }
            test.onNodeWithTag("past", true).performClick()
            test.waitForIdle()
            fun pastHeight() = test.onAllNodesWithContentDescription("已恢复的记录", useUnmergedTree = true)
                .fetchSemanticsNodes().singleOrNull()?.size?.height?.div(3f) ?: 0f
            val y3 = pastHeight()

            // 没过门槛弹回。
            val x0 = node("past.item.0")!!.positionInRoot.x / 3f
            test.onNodeWithTag("past.item.0", true).performTouchInput {
                down(Offset(40f, 30f)); moveBy(Offset(180f, 0f))
            }
            val bounce = frames({ test.onNodeWithTag("past.item.0", true).performTouchInput { up() } }) {
                node("past.item.0")!!.positionInRoot.x / 3f
            }
            assertTrue("未过门槛不应划掉：$sent", sent.isEmpty())
            assertEquals(x0, bounce.last(), 1f)
            assertSmooth("未过门槛弹回", bounce)

            // 3 条变 2 条：在原处 260ms 收起。
            test.onNodeWithTag("past.item.0", true).performTouchInput {
                down(Offset(40f, 30f)); moveBy(Offset(420f, 0f))
            }
            val threeToTwo = frames({
                test.onNodeWithTag("past.item.0", true).performTouchInput { up() }
                dismissPending()
            }) { pastHeight() }
            assertTrue("3 变 2 应缩小高度：$threeToTwo", threeToTwo.last() < y3 - 40f)
            assertSmooth("已恢复 3 变 2", threeToTwo)

            // 2 条变 1 条：向左过门槛，同向继续滑出并交接成单行。
            test.onNodeWithTag("past.item.0", true).performTouchInput {
                down(Offset(800f, 30f)); moveBy(Offset(-420f, 0f))
            }
            val xBefore = node("past.item.0")!!.positionInRoot.x / 3f
            val twoToOne = frames({
                test.onNodeWithTag("past.item.0", true).performTouchInput { up() }
                dismissPending()
            }) {
                val itemX = node("past.item.0")?.positionInRoot?.x?.div(3f)
                pastHeight() to itemX
            }
            val slidLeft = twoToOne.mapNotNull { it.second }.drop(1)
            assertTrue("向左划掉应继续向左滑出：初=$xBefore 过程=$slidLeft", slidLeft.any { it < xBefore - 20f })
            assertTrue("2 变 1 应缩小到单行高度：$twoToOne", twoToOne.last().first < threeToTwo.last() - 80f)
            assertSmooth("已恢复 2 变 1", twoToOne.map { it.first })

            // 1 条变 0 条：收起剩下的一行。
            test.onNodeWithTag("past", true).performTouchInput {
                down(Offset(40f, 30f)); moveBy(Offset(420f, 0f))
            }
            val oneToZero = frames({
                test.onNodeWithTag("past", true).performTouchInput { up() }
                dismissPending()
            }) { pastHeight() }
            assertTrue("1 变 0 应收起剩下的一行：$oneToZero", oneToZero.last() < twoToOne.last().first - 50f)
            assertSmooth("已恢复 1 变 0", oneToZero)
            assertNull(node("past"))

            // 读屏的「划掉」动作照旧可用。
            frames({ state = board(machine.copy(past = listOf(p1))) }) { pastHeight() }
            val a11y = node("past")!!.parent!!.config.getOrNull(SemanticsActions.CustomActions)
                ?: node("past")!!.config.getOrNull(SemanticsActions.CustomActions)
            val swipeAct = a11y?.firstOrNull { it.label == "划掉" }
            assertNotNull("读屏应保留「划掉」动作", swipeAct)
            val a11yClose = frames({
                swipeAct!!.action()
                dismissPending()
            }) { pastHeight() }
            assertSmooth("读屏划掉收起", a11yClose)
            assertNull(node("past"))
        }
    }

    @Test fun streamAppearsAndClearsSmoothly() {
        val noSeries = machine.copy(instances = machine.instances.map { it.copy(state = RunState.STOPPED, series = List(90) { null }) })
        film(board(noSeries)) {
            val base = top("glance")!!
            val history = machine.copy(instances = machine.instances.map { it.copy(state = RunState.STOPPED) })
            val open = frames({ state = board(history) }) { top("glance")!! }
            assertTrue("流线图应展开：$open", open.last() > base + 150f)
            assertSmooth("流线图首次出现", open)

            val streamBox = node("stream")!!.boundsInRoot
            var closeFrame = 0
            var midCloseInk = 0
            val close = frames({ state = board(noSeries) }) {
                if (closeFrame++ == 4) {
                    val img = test.onRoot().captureToImage().toPixelMap()
                    val x0 = streamBox.left.toInt().coerceIn(0, img.width - 1)
                    val x1 = streamBox.right.toInt().coerceIn(x0, img.width)
                    val y0 = streamBox.top.toInt().coerceIn(0, img.height - 1)
                    val y1 = (streamBox.top + streamBox.height * 0.5f).toInt().coerceIn(y0, img.height)
                    val bg = img[0, 0]
                    for (y in y0 until y1 step 2) for (x in x0 until x1 step 2) {
                        val px = img[x, y]
                        if (kotlin.math.abs(px.red - bg.red) + kotlin.math.abs(px.green - bg.green) + kotlin.math.abs(px.blue - bg.blue) > 0.06f) {
                            midCloseInk++
                        }
                    }
                }
                top("glance")!!
            }
            assertTrue("流线图收起途中应继续画最后一份数据，不能先变空：$midCloseInk", midCloseInk > 30)
            assertEquals(base, close.last(), 0.5f)
            assertSmooth("流线图清空收起", close)
        }
    }

    @Test fun visibleDismissAndStrictDistanceOnlyDispatchOnce() {
        val past = PastAlert("r", "chatbot", "排过队", 1, 2)
        for (sign in listOf(1, -1)) {
            assertFalse(dismissDistance(109f * sign))
            assertFalse(dismissDistance(110f * sign))
            assertTrue(dismissDistance(111f * sign))
            assertEquals(.2f, dragOpacity(270f * sign), .0001f)
            assertEquals(.5f, dragOpacity(130f * sign), .0001f)
        }
        film(board(machine.copy(past = listOf(past))), height = 1800) {
            val row = test.onNodeWithTag("past", true)
            for (dp in listOf(109, 110, 111)) {
                row.performTouchInput { down(Offset(90f, 45f)); moveBy(Offset(dp * 3f, 0f)); up() }
                test.waitForIdle()
                if (dp <= 110) assertTrue("$dp 不应划掉", sent.isEmpty())
            }
            assertEquals(listOf(Action.DismissPast("r")), sent)
        }
        film(board(machine.copy(past = listOf(past))), height = 1800) {
            val action = node("past")!!.parent!!.config[SemanticsActions.CustomActions].single()
            test.onNodeWithText("划掉", useUnmergedTree = true).performClick()
            test.runOnIdle { action.action() }
            assertEquals(listOf(Action.DismissPast("r")), sent)
        }
    }

    @Test fun rangeMaskAddsNoReadoutAndOfflineStopsIt() = film(board(machine.copy(cachedRange = MetricRange.M15))) {
        val reading = machine.copy(cachedRange = MetricRange.M15, pendingRange = MetricRange.H24)
        val counts = frames({ state = board(reading) }, 12) {
            MetricRange.entries.map { range -> test.onAllNodesWithText(range.apiValue, useUnmergedTree = true).fetchSemanticsNodes().size }
        }
        assertTrue(counts.all { it == listOf(1, 1, 1) })
        test.onNodeWithTag("metrics.range.2").assertIsSelected()
        val offline = reading.copy(trouble = Trouble.AWAY)
        frames({ state = board(offline) }, 1) { node("metrics.range.0") }
        test.onNodeWithTag("metrics.range.0").assertIsSelected()
        test.onNodeWithTag("metrics.range.2").assertIsNotEnabled()
        val failed = reading.copy(pendingRange = null, historyError = "读取失败，已恢复上次时间范围")
        assertNotNull(frames({ state = board(failed) }, 1) { node("metrics.tip") }.last())
        test.onNodeWithTag("metrics.tip").assertTextEquals(failed.historyError)
    }

    @Test fun accentLineAndTimedHandoffKeepCardMounted() {
        for (ms in 0..260) {
            val t = ms / 260f
            assertEquals(ms < 104, out(t) > 0)
            assertEquals(ms > 104, into(t) > 0)
        }
        film(board(machine).copy(prefs = Prefs(metrics = MetricId.entries))) {
            fun checkExpanded(cell: Int) {
                val tile = node("metric.$cell")!!
                assertEquals(tile.positionInRoot.y + tile.size.height, node("mexp")!!.positionInRoot.y, 1f)
                assertEquals(104f, height("mexp.plot")!!, .1f)
                val img = test.onNodeWithTag("metric.$cell", true).captureToImage().toPixelMap()
                for (x in listOf(4, img.width / 2, img.width - 5)) {
                    assertTrue(img[x, img.height - 5].blue - img[x, img.height - 5].red > .3f)
                    assertTrue(img[x, img.height - 10].blue - img[x, img.height - 10].red < .3f)
                }
            }
            test.onNodeWithTag("metric.0", true).performClick()
            test.waitForIdle()
            checkExpanded(0)
            val h = frames({ test.onNodeWithTag("metric.1", true).performClick() }, 22) {
                node("mexp")?.size?.height ?: 0
            }
            assertTrue("详图不应收空 $h", h.all { it > 104 * 3 })
            checkExpanded(1)
            test.onNodeWithTag("metric.12", true).performScrollTo().performSemanticsAction(SemanticsActions.OnClick)
            test.waitForIdle()
            checkExpanded(12)
        }
    }

    @Test fun droppingToThreeClosesMenuWithoutResizing() {
        val items = (1..4).map { n -> machine.instances.first().copy(id = "m$n", name = "model-$n", color = n, state = RunState.RUNNING) }
        film(board(machine.copy(instances = items))) {
            test.onNodeWithTag("model.rest", true).performClick()
            test.waitForIdle()
            assertNotNull(node("menu"))
            val trace = frames({ state = board(machine.copy(instances = items.take(3))) }, 24) {
                Triple(height("stream")!!, node("menu") != null, top("model.title")!! - top("stream")!!)
            }
            assertTrue(trace.drop(2).none { it.second })
            assertTrue(trace.all { abs(it.third) < .5f })
            assertEquals(180f, trace.first().first, .5f)
            assertEquals(180f, trace.last().first, .5f)
            assertSmooth("菜单换三项", trace.map { it.first })
            assertNull(node("model.rest"))
            assertNotNull(node("model.2"))
        }
    }

    @Test fun selectedThirdKeepsItsCheckWhenFourthStarts() {
        val four = machine.instances.map { it.copy(state = RunState.RUNNING) }
        film(board(machine)) {
            test.onNodeWithTag("model.2", true).performSemanticsAction(SemanticsActions.OnClick)
            test.waitForIdle()
            fun mark(): List<Int> {
                val item = if (node("model.rest") == null) "model.2" else "model.rest"
                test.onNodeWithTag(item, true).assertIsSelected()
                test.onNodeWithTag("$item.name", true).assertTextEquals(four[2].name)
                val pixels = test.onNodeWithTag("$item.mark", true).captureToImage().toPixelMap()
                return List(pixels.height * pixels.width) { i -> pixels[i % pixels.width, i / pixels.width].hashCode() }
            }
            val firstTwo = listOf(top("model.0"), top("model.1"))
            val trace = frames({ state = board(machine.copy(instances = four)) }, 15) {
                assertEquals(firstTwo, listOf(top("model.0"), top("model.1")))
                mark()
            }
            assertEquals("第四个启动时勾选不能重播", 1, trace.distinct().size)
            test.onNodeWithTag("inst.embed-zh.gen", true).assertDoesNotExist()
            test.onNodeWithTag("model.rest", true).performClick()
            test.onNodeWithTag("menu.0", true).assertIsSelected()
        }
    }

    @Test fun rangeWaitsForDataAndMovesPlotsWithTheirAxes() = film(board(machine.copy(cachedRange = MetricRange.M15))) {
        test.onNodeWithTag("metric.0", true).performSemanticsAction(SemanticsActions.OnClick)
        test.waitForIdle()
        val tags = listOf("stream", "stream.axis.0", "metric.0.spark", "mexp.plot", "mexp.axis.0")
        val start = tags.map { node(it)!!.positionInRoot.x }
        fun shifts() = tags.mapIndexed { i, tag -> (node(tag)!!.positionInRoot.x - start[i]) / 3f }
        fun change(to: MetricRange, direction: Int) {
            val reading = state.machine!!.copy(pendingRange = to)
            val wait = frames({ state = board(reading) }, 20) { shifts() }
            assertTrue(wait.flatten().all { abs(it) < .1f })
            test.onNodeWithTag("metrics.tip").assertTextEquals("正在读取 ${to.label}")
            val trace = frames({ state = board(reading.copy(cachedRange = to, pendingRange = null)) }, 23) { shifts() }
            for ((i, tag) in tags.withIndex()) {
                val travel = trace.map { it[i] * direction }
                assertTrue("$tag 旧图应先移出 $travel", travel.take(9).max() > 10f)
                assertTrue("$tag 新图应从另一侧移入 $travel", travel.drop(7).min() < -10f)
                assertEquals(0f, travel.last(), .1f)
            }
            for (frame in trace) {
                assertEquals(frame[0], frame[1], .1f)
                assertEquals(frame[3], frame[4], .1f)
            }
        }
        change(MetricRange.H24, 1)
        change(MetricRange.H1, -1)
    }

    @Test fun instanceAndMetricHeadingsRevealEachOther() = film(loadScene(resource("scenes/nine")).first) {
        fun jump(button: String, title: String): List<Float> {
            val action = node(button)!!.config[SemanticsActions.OnClick].action!!
            return frames({ action() }, 25) { top(title)!! }
        }
        val down = jump("insts.metrics", "metrics.title")
        assertSmooth("跳到指标", down)
        assertTrue("$down", down.last() < down.first() - 300f)
        assertTrue("$down", down.last() < top("dock")!! - 40f)
        val back = jump("metrics.insts", "insts.title")
        assertSmooth("返回实例", back)
        assertTrue("$back", back.last() in 40f..100f)
    }

    @Test fun longFocusAddsOneFoldWithoutMovingRange() {
        val inst = machine.instances.first().copy(state = RunState.RUNNING, name = "同名前缀-abcdefghijklmnopqrstuvwxyz-16B")
        val m = machine.copy(instances = listOf(inst))
        film(board(m).copy(prefs = Prefs(metrics = emptyList()))) {
            val y = top("metrics.range.0")!!
            val positions = frames({ test.onNodeWithTag("model.0", true).performClick() }, 22) {
                assertEquals(y, top("metrics.range.0")!!, .5f)
                top("glance")!!
            }
            assertSmooth("长名称聚焦条折行", positions)
            assertEquals(44f, positions.last() - positions.first(), .5f)
            assertEquals(y + 44, top("metrics.focus")!!, .5f)
            assertNull(node("metric.0"))
        }
    }
}
