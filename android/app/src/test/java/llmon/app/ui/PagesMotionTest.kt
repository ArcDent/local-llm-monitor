package llmon.app.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import kotlin.math.abs
import llmon.app.core.*
import llmon.app.loadScene
import llmon.app.resource
import llmon.app.ui.theme.Colors
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@OptIn(ExperimentalTestApi::class)
class PagesMotionTest {
    private val daily = loadScene(resource("scenes/daily")).first
    private val giB = 1L shl 30

    private fun Film.snap(): Bitmap {
        val view = test.activity!!.window.decorView
        return Bitmap.createBitmap(view.width.coerceAtLeast(1), view.height.coerceAtLeast(1), Bitmap.Config.ARGB_8888).also {
            test.runOnUiThread { view.draw(Canvas(it)) }
        }
    }

    @Test fun addressMenuKeepsItemsWhileFadingOutAfterDelete() {
        val m = daily.machine!!
        film(daily, Place(Tab.SET, sub = Sub.MachinePage(m.id))) {
            test.onNodeWithTag("addr.2.more", useUnmergedTree = true).performClick()
            test.waitForIdle()
            test.onNodeWithText("移到最前", useUnmergedTree = true).assertExists()
            test.onNodeWithText("上移", useUnmergedTree = true).assertExists()
            test.onNodeWithText("删除", useUnmergedTree = true).assertExists()

            val deleteClick = test.onNodeWithText("删除").fetchSemanticsNode()
                .config[SemanticsActions.OnClick].action!!
            test.mainClock.autoAdvance = false
            test.runOnUiThread {
                deleteClick()
                val saved = sent.filterIsInstance<Action.SaveAddresses>().last()
                val kept = m.addresses.filter { it.url in saved.urls }
                state = state.copy(machines = listOf(m.copy(addresses = kept)))
            }
            // 退场 120ms 内（第 2~4 帧），打开时的几项文字仍应留在菜单里跟着淡出。
            repeat(4) {
                test.mainClock.advanceTimeByFrame()
                test.onNodeWithText("移到最前", useUnmergedTree = true).assertExists()
                test.onNodeWithText("上移", useUnmergedTree = true).assertExists()
                test.onNodeWithText("删除", useUnmergedTree = true).assertExists()
            }

            repeat(12) { test.mainClock.advanceTimeByFrame() }
            test.mainClock.autoAdvance = true
            test.onAllNodesWithText("移到最前", useUnmergedTree = true).assertCountEquals(0)
            test.onAllNodesWithText("删除", useUnmergedTree = true).assertCountEquals(0)
        }
    }

    @Test fun vramTrackAnimatesWidthEnterAndExitSmoothly() {
        val giB = 1L shl 30
        val m = daily.machine!!
        val g0 = m.gpus.single()
        fun withParts(parts: List<GpuPart>, usedGiB: Long): AppState =
            daily.copy(machines = listOf(m.copy(gpus = listOf(g0.copy(parts = parts, usedBytes = usedGiB * giB)))))

        film(daily, Place(Tab.GPU)) {
            val view = test.activity!!.window.decorView
            fun barWidthDp(color: Color): Float {
                val box = node("gpu.0.track")!!.boundsInRoot
                val bmp = Bitmap.createBitmap(view.width.coerceAtLeast(1), view.height.coerceAtLeast(1), Bitmap.Config.ARGB_8888)
                test.runOnUiThread { view.draw(Canvas(bmp)) }
                val target = color.toArgb()
                val y = ((box.top + box.bottom) / 2f).toInt().coerceIn(0, bmp.height - 1)
                var count = 0
                for (x in box.left.toInt().coerceAtLeast(0) until box.right.toInt().coerceAtMost(bmp.width)) {
                    if (bmp.getPixel(x, y) == target) count++
                }
                return count / 3f
            }

            // 1. 已有段比例变化：260ms 顺滑过渡，不跳变。
            val resized = withParts(listOf(GpuPart("chatbot", 14 * giB), GpuPart("coder", 4 * giB)), usedGiB = 19)
            val resizeFrames = frames(act = { state = resized }, count = 24) { barWidthDp(Colors.light.lanes[0]) }
            assertTrue("chatbot 显存段应明显变宽：$resizeFrames", resizeFrames.last() > resizeFrames.first() + 40f)
            assertSmooth("显存条段宽变化", resizeFrames)

            // 2. 新出现的段从 0 长出来。
            val q4Color = Colors.light.lanes[m.instances.first { it.id == "q4-test" }.color - 1]
            val added = withParts(
                listOf(GpuPart("chatbot", 14 * giB), GpuPart("coder", 4 * giB), GpuPart("q4-test", 4 * giB)),
                usedGiB = 23,
            )
            val enterFrames = frames(act = { state = added }, count = 24) { barWidthDp(q4Color) }
            assertEquals("新增段起点应为 0：$enterFrames", 0f, enterFrames.first(), 0.5f)
            assertTrue("新增段应长到目标宽：$enterFrames", enterFrames.last() > 30f)
            assertSmooth("显存条新增段", enterFrames)

            // 3. 消失的段收到 0 再去掉。
            val exitFrames = frames(act = { state = resized }, count = 24) { barWidthDp(q4Color) }
            assertTrue("消失前应有宽度：$exitFrames", exitFrames.first() > 30f)
            assertEquals("消失后应收到 0：$exitFrames", 0f, exitFrames.last(), 0.5f)
            assertSmooth("显存条消失段", exitFrames)
        }
    }

    @Test fun lookIconMorphsBetweenModes() {
        val start = daily.copy(prefs = daily.prefs.copy(look = Look.SYSTEM))
        film(start, Place(Tab.SET)) {
            val view = test.activity!!.window.decorView
            // 图标固定 20dp（密度 3 下 60px），贴在 look 按钮最右侧垂直居中；转成前景掩码以便跨深浅色比较形状。
            fun toMask(raw: IntArray): BooleanArray {
                val bg = raw[0]
                val br = (bg ushr 16) and 0xFF
                val bgG = (bg ushr 8) and 0xFF
                val bb = bg and 0xFF
                return BooleanArray(raw.size) { i ->
                    val p = raw[i]
                    kotlin.math.abs(((p ushr 16) and 0xFF) - br) +
                        kotlin.math.abs(((p ushr 8) and 0xFF) - bgG) +
                        kotlin.math.abs((p and 0xFF) - bb) > 200
                }
            }
            fun iconMask(): BooleanArray {
                val box = node("look")!!.boundsInRoot
                val bmp = Bitmap.createBitmap(view.width.coerceAtLeast(1), view.height.coerceAtLeast(1), Bitmap.Config.ARGB_8888)
                test.runOnUiThread { view.draw(Canvas(bmp)) }
                val size = 60
                val x0 = (kotlin.math.round(box.right).toInt() - size).coerceIn(0, bmp.width - size)
                val y0 = (kotlin.math.round((box.top + box.bottom) / 2f).toInt() - size / 2).coerceIn(0, bmp.height - size)
                return toMask(IntArray(size * size).also { bmp.getPixels(it, 0, size, x0, y0, size, size) })
            }
            fun diff(a: BooleanArray, b: BooleanArray): Int {
                var n = 0
                for (i in a.indices) if (a[i] != b[i]) n++
                return n
            }
            fun expectedStatic(look: Look): BooleanArray {
                val size = 60
                val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
                val cv = Canvas(bmp)
                cv.drawColor(Colors.light.page.toArgb())
                cv.scale(size / 20f, size / 20f)
                val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
                    color = Colors.light.ink.toArgb()
                    style = android.graphics.Paint.Style.FILL
                }
                when (look) {
                    Look.LIGHT -> {
                        cv.drawCircle(10f, 10f, 3.64f, paint)
                        paint.style = android.graphics.Paint.Style.STROKE
                        paint.strokeWidth = 1.6f
                        paint.strokeCap = android.graphics.Paint.Cap.ROUND
                        for (i in 0 until 8) {
                            cv.save()
                            cv.rotate(i * 45f, 10f, 10f)
                            cv.drawLine(10f, 1.9f, 10f, 3.6f, paint)
                            cv.restore()
                        }
                    }
                    Look.DARK -> {
                        val disc = android.graphics.Path().apply { addOval(3f, 3f, 17f, 17f, android.graphics.Path.Direction.CW) }
                        val bite = android.graphics.Path().apply { addOval(8.2f, 0f, 21f, 12.8f, android.graphics.Path.Direction.CW) }
                        disc.op(bite, android.graphics.Path.Op.DIFFERENCE)
                        cv.drawPath(disc, paint)
                    }
                    Look.SYSTEM -> {
                        val disc = android.graphics.Path().apply { addOval(3f, 3f, 17f, 17f, android.graphics.Path.Direction.CW) }
                        val half = android.graphics.Path().apply {
                            moveTo(10f, 4.6f)
                            arcTo(4.6f, 4.6f, 15.4f, 15.4f, -90f, -180f, false)
                            close()
                        }
                        disc.op(half, android.graphics.Path.Op.DIFFERENCE)
                        cv.drawPath(disc, paint)
                    }
                }
                return toMask(IntArray(size * size).also { bmp.getPixels(it, 0, size, 0, 0, size, size) })
            }

            // 静止时的三种样子必须和原来的几何完全一致。
            val initDiff = diff(iconMask(), expectedStatic(Look.SYSTEM))
            assertTrue("SYSTEM 静止形状应一致（差 $initDiff 像素）", initDiff <= 12)

            for (next in listOf(Look.LIGHT, Look.DARK, Look.SYSTEM)) {
                val seq = frames(
                    act = { state = state.copy(prefs = state.prefs.copy(look = next)) },
                    count = 28,
                ) { iconMask() }
                val startMask = seq.first()
                val endMask = seq.last()
                assertTrue("切到 $next 前后图标形状应不同", diff(startMask, endMask) > 100)
                val mids = seq.count { f -> diff(f, startMask) > 20 && diff(f, endMask) > 20 }
                assertTrue("切到 $next 应有连续变形过渡帧（实际只有 $mids 帧中间态）", mids >= 8)
                assertTrue("$next 静止形状应一致（差 ${diff(endMask, expectedStatic(next))} 像素）", diff(endMask, expectedStatic(next)) <= 12)
            }
        }
    }

    @Test fun editAddressAndReminderTempUseSwap() {
        val m = daily.machine!!
        film(daily, Place(Tab.SET, sub = Sub.MachinePage(m.id))) {
            val openAddr = node("addr.0.open")!!.config[SemanticsActions.OnClick].action!!
            var openStep = 0
            var editableAt = -1
            val openFrames = frames({ openAddr() }) {
                openStep++
                if (editableAt < 0 && test.onAllNodes(hasSetTextAction(), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()) {
                    editableAt = openStep
                }
                top("rekey")
            }
            assertTrue("点开地址当帧应可输入（实际第 $editableAt 帧才出现）", editableAt in 2..3)
            assertSmooth("编辑地址展开", openFrames)
            assertTrue("编辑地址展开应明显增高：$openFrames", openFrames.last()!! > openFrames.first()!! + 40f)

            test.onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("")
            test.waitForIdle()
            val saveAddr = test.onNodeWithText("保存").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            val errFrames = frames({ saveAddr() }, 6) { top("rekey") }
            assertEquals("地址出错提示应 0ms 到位：$errFrames", 2, errFrames.filterNotNull().distinct().size)
            assertTrue("出错提示应撑高编辑区：$errFrames", errFrames.last()!! > errFrames.first()!! + 10f)

            val cancelAddr = test.onNodeWithText("取消").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            var keptErrorFrames = 0
            var step = 0
            val cancelFrames = frames({ cancelAddr() }) {
                step++
                if (step in 3..5 && test.onAllNodesWithText("请填写地址", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()) {
                    keptErrorFrames++
                }
                top("rekey")
            }
            assertEquals("编辑地址取消淡出期间错误提示不应中途变样", 3, keptErrorFrames)
            assertSmooth("编辑地址取消", cancelFrames)
            assertEquals(openFrames.first()!!, cancelFrames.last()!!, 0.5f)
        }

        film(daily, Place(Tab.SET, sub = Sub.NoticePage)) {
            val openTemp = node("temp")!!.config[SemanticsActions.OnClick].action!!
            var openStep = 0
            var editableAt = -1
            val openFrames = frames({ openTemp() }) {
                openStep++
                if (editableAt < 0 && test.onAllNodes(hasSetTextAction(), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()) {
                    editableAt = openStep
                }
                top("switch.lost")
            }
            assertTrue("点开提醒温度当帧应可输入（实际第 $editableAt 帧才出现）", editableAt in 2..3)
            assertSmooth("提醒温度展开", openFrames)
            assertTrue("提醒温度展开应明显增高：$openFrames", openFrames.last()!! > openFrames.first()!! + 50f)

            test.onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("49")
            test.waitForIdle()
            val saveTemp = test.onNodeWithText("保存").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            val errFrames = frames({ saveTemp() }, 6) { top("switch.lost") }
            assertEquals("温度出错提示应 0ms 到位：$errFrames", 2, errFrames.filterNotNull().distinct().size)
            assertTrue("温度出错提示应撑高编辑区：$errFrames", errFrames.last()!! > errFrames.first()!! + 10f)

            val cancelTemp = test.onNodeWithText("取消").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            var keptDuringCancel = 0
            var step = 0
            val cancelFrames = frames({ cancelTemp() }) {
                step++
                if (step in 3..5 &&
                    test.onAllNodesWithText("填 50 到 110 之间的数", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() &&
                    test.onAllNodesWithText("49", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
                ) {
                    keptDuringCancel++
                }
                top("switch.lost")
            }
            assertEquals("提醒温度取消淡出期间内容不应中途变样", 3, keptDuringCancel)
            assertSmooth("提醒温度取消", cancelFrames)
            assertEquals(openFrames.first()!!, cancelFrames.last()!!, 0.5f)

            // 保存后交接回去，淡出内容不变样且高度平滑收回。
            test.onNodeWithTag("temp", useUnmergedTree = true).performClick()
            test.onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("80")
            test.waitForIdle()
            val saveGood = test.onNodeWithText("保存").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            var keptDuringSave = 0
            var saveStep = 0
            val saveFrames = frames({
                saveGood()
                state = state.copy(prefs = state.prefs.copy(hotAt = 80))
            }) {
                saveStep++
                if (saveStep in 3..5 && test.onAllNodesWithText("80", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()) {
                    keptDuringSave++
                }
                top("switch.lost")
            }
            assertEquals("提醒温度保存淡出期间输入内容不应中途变样", 3, keptDuringSave)
            assertSmooth("提醒温度保存", saveFrames)
        }
    }

    @Test fun addAddressFoldsBoxAndButtonTogether() {
        val m = daily.machine!!
        fun inkPixels(bmp: Bitmap, left: Int, top: Int, right: Int, bottom: Int): Int {
            var count = 0
            val l = left.coerceIn(0, bmp.width - 1)
            val r = right.coerceIn(l, bmp.width)
            val t = top.coerceIn(0, bmp.height - 1)
            val b = bottom.coerceIn(t, bmp.height)
            for (y in t until b) {
                for (x in l until r) {
                    val p = bmp.getPixel(x, y)
                    val lum = (((p shr 16) and 0xFF) + ((p shr 8) and 0xFF) + (p and 0xFF)) / 3
                    if (lum < 210) count++
                }
            }
            return count
        }

        film(daily, Place(Tab.SET, sub = Sub.MachinePage(m.id))) {
            val addBtn = test.onNodeWithTag("addr.add").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            val openFrames = frames({ addBtn() }) { top("rekey") }
            assertSmooth("添加地址展开", openFrames)
            assertTrue("添加地址展开后下方应明显下移：$openFrames", openFrames.last()!! > openFrames.first()!! + 60f)

            val field = test.onNode(hasSetTextAction(), useUnmergedTree = true)
            val box = field.fetchSemanticsNode().boundsInRoot
            val rightL = (box.left + box.width * 0.45f).toInt()
            val rightR = (box.right - 20f).toInt()
            val rightT = (box.top + 15f).toInt()
            val rightB = (box.bottom - 15f).toInt()
            assertEquals("输入前右侧空白不应有文字像素", 0, inkPixels(snap(), rightL, rightT, rightR, rightB))

            field.performTextReplacement("https://example.invalid/keep-text-while-folding")
            test.waitForIdle()
            assertTrue("输入后右侧应有文字像素", inkPixels(snap(), rightL, rightT, rightR, rightB) > 50)

            val cancelAdd = test.onNodeWithText("取消").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            var midInk = 0
            var step = 0
            val addTops = mutableListOf<Float?>()
            val cancelFrames = frames({ cancelAdd() }) {
                step++
                if (step == 5) midInk = inkPixels(snap(), rightL, rightT, rightR, rightB)
                addTops += top("addr.add")
                top("rekey")
            }
            assertTrue("收起途中输入框里的字应仍在（实测像素 $midInk）", midInk > 20)
            assertSmooth("添加地址取消", cancelFrames)
            assertSmooth("添加地址按钮随新框收起上移", addTops)
            assertEquals(openFrames.first()!!, cancelFrames.last()!!, 0.5f)
        }
    }

    @Test fun addressReorderDeleteUndoAndEditStaySmooth() {
        val m = daily.machine!!
        val orig = m.addresses // [A, B, C]
        fun linePixels(bmp: Bitmap, leftPx: Int, rightPx: Int, yDp: Float, pageColor: Int): Int {
            val y0 = (yDp * 3f).toInt().coerceIn(0, bmp.height - 3)
            val l = leftPx.coerceIn(0, bmp.width - 1)
            val r = rightPx.coerceIn(l, bmp.width)
            var diff = 0
            for (y in y0 until (y0 + 3).coerceAtMost(bmp.height)) {
                for (x in l until r) {
                    if (bmp.getPixel(x, y) != pageColor) diff++
                }
            }
            return diff
        }

        film(daily, Place(Tab.SET, sub = Sub.MachinePage(m.id))) {
            fun urlTop(url: String) = test.onAllNodesWithText(url, useUnmergedTree = true)
                .fetchSemanticsNodes().firstOrNull()?.let { it.positionInRoot.y / 3f }

            val box0 = node("addr.0")!!.boundsInRoot
            val leftPx = box0.left.toInt()
            val rightPx = box0.right.toInt()
            val addr0Top = box0.top / 3f
            val addr1Top = top("addr.1")!!
            val baseBmp = snap()
            val pageColor = baseBmp.getPixel(leftPx + 10, ((addr0Top - 2f) * 3f).toInt())
            assertEquals("静止时第一行上面不应有分隔线", 0, linePixels(baseBmp, leftPx, rightPx, addr0Top, pageColor))
            assertTrue("静止时第二行上面应有分隔线", linePixels(baseBmp, leftPx, rightPx, addr1Top, pageColor) > 500)

            // 1. 换序：把第二行移到第一行 ([A, B, C] -> [B, A, C])
            val reordered = listOf(orig[1], orig[0], orig[2])
            var maxTopLineDuringReorder = 0
            val moveDown = mutableListOf<Float?>()
            val moveUp = frames({
                state = state.copy(machines = listOf(m.copy(addresses = reordered)))
            }) {
                maxTopLineDuringReorder = maxOf(maxTopLineDuringReorder, linePixels(snap(), leftPx, rightPx, addr0Top, pageColor))
                moveDown += urlTop(orig[0].url)
                urlTop(orig[1].url)
            }
            assertEquals("换序途中第一行上面不能闪分隔线", 0, maxTopLineDuringReorder)
            assertSmooth("地址换序上移", moveUp)
            assertSmooth("地址换序下移", moveDown)
            assertTrue("换序上移应接近一行高度：$moveUp", moveUp.first()!! - moveUp.last()!! > 55f)
            assertTrue("换序下移应接近一行高度：$moveDown", moveDown.last()!! - moveDown.first()!! > 55f)

            // 2. 删除第一行 ([B, A, C] -> [A, C])，下方平滑上移且分隔线不闪
            val afterDelete = listOf(orig[0], orig[2])
            var maxTopLineDuringDelete = 0
            var midDividerPixels = 0
            var delStep = 0
            val delRekey = mutableListOf<Float?>()
            val delRow0 = frames({
                state = state.copy(machines = listOf(m.copy(addresses = afterDelete)))
            }) {
                delStep++
                val bmp = snap()
                maxTopLineDuringDelete = maxOf(maxTopLineDuringDelete, linePixels(bmp, leftPx, rightPx, addr0Top, pageColor))
                val r0 = test.onAllNodesWithTag("addr.0").fetchSemanticsNodes().singleOrNull()?.let { it.positionInRoot.y / 3f }
                if (delStep == 5 && r0 != null) {
                    midDividerPixels = linePixels(bmp, leftPx, rightPx, r0, pageColor)
                }
                delRekey += top("rekey")
                urlTop(orig[0].url)
            }
            assertEquals("删除第一行途中顶部不能闪分隔线", 0, maxTopLineDuringDelete)
            assertTrue("删除第一行途中下方行上边的分隔线不应提前消失（像素 $midDividerPixels）", midDividerPixels > 500)
            assertSmooth("地址删除下方行上移", delRow0)
            assertSmooth("地址删除整体收起", delRekey)

            // 3. 撤销删除 ([A, C] -> [B, A, C])，在原处展开
            val undoRekey = mutableListOf<Float?>()
            val undoRow1 = frames({
                state = state.copy(machines = listOf(m.copy(addresses = reordered)))
            }) {
                undoRekey += top("rekey")
                urlTop(orig[0].url)
            }
            assertSmooth("地址撤销下方行下移", undoRow1)
            assertSmooth("地址撤销整体展开", undoRekey)
            assertEquals(delRekey.first()!!, undoRekey.last()!!, 1f)

            // 4. 改地址内容保存后，算同一行（不能变成一删一增）
            test.onNodeWithTag("addr.0.open", useUnmergedTree = true).performClick()
            test.onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("http://10.0.0.99:8766")
            test.waitForIdle()
            val saveBtn = test.onNodeWithText("保存").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            val edited = listOf(reordered[0].copy(url = "http://10.0.0.99:8766"), reordered[1], reordered[2])
            val addr0DuringSave = mutableListOf<Float?>()
            val saveFrames = frames({
                saveBtn()
                state = state.copy(machines = listOf(m.copy(addresses = edited)))
            }) {
                addr0DuringSave += top("addr.0")
                top("addr.1")
            }
            assertSmooth("改地址保存后交接回显示态", saveFrames)
            val drifted = addr0DuringSave.filterNotNull().any { abs(it - addr0Top) > 1f }
            assertFalse("改地址保存后应算同一行，addr.0 不应从下方滑入：$addr0DuringSave", drifted)
        }
    }

    @Test fun machinePageLostNoteSnapsInAndFoldsOut() {
        val m = daily.machine!!
        val lost = daily.copy(machines = listOf(m.copy(route = -1, staleSince = m.checkedAt)))

        film(daily, Place(Tab.SET, sub = Sub.MachinePage(m.id))) {
            val baseCapTop = top("cap.0")!!

            // 1. 断线提示出现应 0ms 到位
            val appearFrames = frames({ state = lost }, 8) { top("cap.0") }
            assertEquals("断线提示出现应 0ms 到位：$appearFrames", 2, appearFrames.filterNotNull().distinct().size)
            assertTrue("断线提示应把下方推开：$appearFrames", appearFrames.last()!! > baseCapTop + 50f)

            // 2. 恢复时带着原文字 260ms 连间距一起收起
            var keptTextFrames = 0
            var step = 0
            val recoverFrames = frames({ state = daily }) {
                step++
                if (step in 4..8 &&
                    test.onAllNodesWithText("所有地址都连不上", substring = true, useUnmergedTree = true)
                        .fetchSemanticsNodes().isNotEmpty()
                ) {
                    keptTextFrames++
                }
                top("cap.0")
            }
            assertSmooth("断线提示恢复收起", recoverFrames)
            assertEquals("恢复收起途中原提示文字应保留", 5, keptTextFrames)
            assertEquals("恢复后连间距一起收回到原位", baseCapTop, recoverFrames.last()!!, 0.5f)
        }
    }

    @Test fun sureSheetAndDiscardAnimateInAndOut() {
        val m = daily.machine!!
        fun bgLum(bmp: Bitmap): Float {
            val p = bmp.getPixel((bmp.width - 120).coerceAtLeast(10).coerceAtMost(960), 260)
            return (((p shr 16) and 0xFF) + ((p shr 8) and 0xFF) + (p and 0xFF)) / 3f
        }
        fun Film.textTop(text: String): Float? =
            test.onAllNodesWithText(text, substring = true, useUnmergedTree = true)
                .fetchSemanticsNodes().firstOrNull()?.let { it.positionInRoot.y / 3f }

        // 1. 解除绑定确认框：170ms 遮罩淡入 + 框上移 14dp 淡入；120ms 一起淡出，淡出途中点不到、不拦截返回键
        film(daily, Place(Tab.SET, sub = Sub.MachinePage(m.id))) {
            val baseLum = bgLum(snap())
            val openUnbind = node("unbind")!!.config[SemanticsActions.OnClick].action!!
            val enterLum = mutableListOf<Float?>()
            val enterTop = frames({ openUnbind() }, 16) {
                enterLum += bgLum(snap())
                textTop("解除与")
            }
            val shownTop = enterTop.filterNotNull()
            assertTrue("解除绑定框应从下方约 14dp 移上来：$shownTop", shownTop.first() - shownTop.last() in 8f..16f)
            assertSmooth("解除绑定框上移", shownTop)
            assertTrue("解除绑定遮罩应明显变暗：$enterLum", baseLum - enterLum.last()!! > 30f)
            assertSmooth("解除绑定遮罩淡入", enterLum)

            val confirmCenter = test.onAllNodesWithText("解除绑定").fetchSemanticsNodes().last().boundsInRoot.center
            val cancelBtn = test.onNodeWithText("取消").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            var step = 0
            val exitTop = mutableListOf<Float?>()
            val exitLum = frames({ cancelBtn() }, 14) {
                step++
                if (step == 4) {
                    // 淡出途中点原来确认按钮的位置，不能触发解除绑定。
                    test.onRoot().performTouchInput { click(confirmCenter) }
                }
                exitTop += textTop("解除与")
                bgLum(snap())
            }
            assertTrue("淡出途中点不到确认按钮", sent.none { it is Action.Unbind })
            assertSmooth("解除绑定一起淡出", exitLum)
            assertEquals("淡出完成后遮罩应完全消失", baseLum, exitLum.last(), 2f)
            val fadingTop = exitTop.filterNotNull()
            assertTrue("关闭淡出时框应停在原位不往下退：$fadingTop", fadingTop.all { abs(it - shownTop.last()) < 1f })

            // 再打开后取消，在 120ms 淡出途中按系统返回，确认框不再拦截返回键，直接退出机器页。
            test.onNodeWithTag("unbind", useUnmergedTree = true).performClick()
            test.waitForIdle()
            val cancelAgain = test.onNodeWithText("取消").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            test.mainClock.autoAdvance = false
            // Robolectric 下直接触发 SemanticsActions 不会自动冲刷 Snapshot 通知，须主动通知重组再推帧。
            test.runOnUiThread {
                cancelAgain()
                Snapshot.sendApplyNotifications()
            }
            repeat(3) { test.mainClock.advanceTimeByFrame() }
            test.runOnUiThread { test.activity!!.onBackPressedDispatcher.onBackPressed() }
            test.mainClock.autoAdvance = true
            test.mainClock.advanceTimeBy(600)
            test.waitForIdle()
            assertTrue("淡出途中按返回键应直接回到设置页", test.onAllNodesWithTag("look").fetchSemanticsNodes().isNotEmpty())
            assertTrue("淡出途中按返回键后机器页应已离开", test.onAllNodesWithTag("rekey").fetchSemanticsNodes().isEmpty())
        }

        // 2. 确认解除绑定后页面照常退出
        film(daily, Place(Tab.SET, sub = Sub.MachinePage(m.id))) {
            test.onNodeWithTag("unbind", useUnmergedTree = true).performClick()
            test.waitForIdle()
            test.onAllNodesWithText("解除绑定").onLast().performClick()
            test.mainClock.advanceTimeBy(600)
            test.waitForIdle()
            assertTrue("确认解除绑定应发出 Unbind", Action.Unbind(m.id) in sent)
            assertTrue("确认解除绑定后页面应退出到设置页", test.onAllNodesWithTag("look").fetchSemanticsNodes().isNotEmpty())
        }

        // 3. Frame 的 Discard 放弃改动确认框：同样 170ms 进、120ms 出、淡出途中点不到
        film(daily, Place(Tab.SET, sub = Sub.MachinePage(m.id))) {
            test.onNodeWithTag("addr.0.open", useUnmergedTree = true).performClick()
            test.onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("https://changed.example.com")
            test.waitForIdle()
            val baseLum = bgLum(snap())
            val backBtn = test.onNodeWithTag("back").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            val enterLum = mutableListOf<Float?>()
            val enterTop = frames({ backBtn() }, 16) {
                enterLum += bgLum(snap())
                textTop("放弃没保存的改动")
            }
            val shownTop = enterTop.filterNotNull()
            assertTrue("放弃改动框应从下方约 14dp 移上来：$shownTop", shownTop.first() - shownTop.last() in 8f..16f)
            assertSmooth("放弃改动框上移", shownTop)
            assertSmooth("放弃改动遮罩淡入", enterLum)

            val discardCenter = test.onNodeWithText("放弃").fetchSemanticsNode().boundsInRoot.center
            val cancelDiscard = test.onNodeWithText("取消").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
            var step = 0
            val exitLum = frames({ cancelDiscard() }, 14) {
                step++
                if (step == 4) test.onRoot().performTouchInput { click(discardCenter) }
                bgLum(snap())
            }
            assertSmooth("放弃改动一起淡出", exitLum)
            assertEquals("放弃改动淡出后遮罩应消失", baseLum, exitLum.last(), 2f)
            assertTrue("淡出途中点放弃按钮不应退出页面", test.onAllNodesWithTag("look").fetchSemanticsNodes().isEmpty())
            assertTrue("淡出途中点放弃按钮后应仍留在机器页", test.onAllNodesWithTag("rekey").fetchSemanticsNodes().isNotEmpty())
        }
    }

    @Test fun muteHotFoldsHintSmoothly() {
        val muted = daily.copy(prefs = daily.prefs.copy(muted = setOf(AlertKind.HOT)))
        film(daily, Place(Tab.SET, sub = Sub.NoticePage)) {
            val baseName = top("temp.name")!!
            val baseLost = top("switch.lost")!!

            val offLost = mutableListOf<Float?>()
            val offName = frames({ state = muted }) {
                offLost += top("switch.lost")
                top("temp.name")
            }
            assertSmooth("关掉显卡过热说明展开", offName)
            assertSmooth("关掉显卡过热下方行下移", offLost)
            assertTrue("说明展开应使提醒温度行明显变高：$offLost", offLost.last()!! > baseLost + 3f)
            assertTrue("说明展开应使标题上移：$offName", baseName - offName.last()!! > 4f)

            val onLost = mutableListOf<Float?>()
            val onName = frames({ state = daily }) {
                onLost += top("switch.lost")
                top("temp.name")
            }
            assertSmooth("打开显卡过热说明收起", onName)
            assertSmooth("打开显卡过热下方行上移", onLost)
            assertEquals(baseLost, onLost.last()!!, 0.5f)
        }
    }

    @Test fun gpuVramPartsAnimateRowsAndKeepNameStable() {
        val m = daily.machine!!
        val g0 = m.gpus.single()
        fun withGpu(parts: List<GpuPart>, usedBytes: Long = parts.sumOf { it.bytes } + giB, insts: List<Instance> = m.instances) =
            daily.copy(machines = listOf(m.copy(instances = insts, gpus = listOf(g0.copy(parts = parts, usedBytes = usedBytes)))))

        film(daily, Place(Tab.GPU)) {
            val baseOther = top("gpu.0.part.other")!!

            // 1. 新增实例行 260ms 展开
            val added = withGpu(g0.parts.orEmpty() + GpuPart("q4-test", 3 * giB))
            val addFrames = frames({ state = added }) { top("gpu.0.part.other") }
            assertSmooth("显存明细新增实例", addFrames)
            assertTrue("新增实例后其他程序应下移约 44dp：$addFrames", addFrames.last()!! - baseOther > 40f)

            // 2. 删除实例行 260ms 收起
            val removeFrames = frames({ state = daily }) { top("gpu.0.part.other") }
            assertSmooth("显存明细删除实例", removeFrames)
            assertEquals(baseOther, removeFrames.last()!!, 0.5f)

            // 3. 12 GiB 变 12.1 GiB 时数字列保持最小宽，名字列宽不变、不触发换行
            val twelve = withGpu(listOf(GpuPart("chatbot", 12 * giB), GpuPart("coder", 6 * giB)))
            val twelveOne = withGpu(listOf(GpuPart("chatbot", (12.1 * giB).toLong()), GpuPart("coder", 6 * giB)))
            test.runOnIdle { state = twelve }
            test.waitForIdle()
            val w12 = node("gpu.0.part.chatbot.name")!!.size.width / 3f
            val h12 = height("gpu.0.part.chatbot")!!
            test.runOnIdle { state = twelveOne }
            test.waitForIdle()
            val w121 = node("gpu.0.part.chatbot.name")!!.size.width / 3f
            val h121 = height("gpu.0.part.chatbot")!!
            assertEquals("12 GiB 变 12.1 GiB 时名字列宽度应保持不变", w12, w121, 0.5f)
            assertEquals("12 GiB 变 12.1 GiB 时行高不应变化", h12, h121, 0.5f)
        }
    }

    @Test fun gpuOverheatKeepsLayoutBelowStill() {
        val m = daily.machine!!
        val g0 = m.gpus.single()
        val hotState = daily.copy(machines = listOf(m.copy(gpus = listOf(g0.copy(temperature = 90.0)))))

        film(daily, Place(Tab.GPU)) {
            val basePower = top("gpu.0.power")!!
            val hotFrames = frames({ state = hotState }, 8) { top("gpu.0.power") }
            val jump = hotFrames.filterNotNull().maxOf { abs(it - basePower) }
            assertEquals("过热提示出现时下面功耗行不应移动：$hotFrames", 0f, jump, 0.5f)
            assertNotNull("过热提示应已显示", node("gpu.0.over"))

            val coolFrames = frames({ state = daily }, 8) { top("gpu.0.power") }
            val coolJump = coolFrames.filterNotNull().maxOf { abs(it - basePower) }
            assertEquals("过热提示消失时下面功耗行不应移动：$coolFrames", 0f, coolJump, 0.5f)
        }
    }

    @Test fun updateDownloadToVerifyKeepsPourWidth() {
        val loading = daily.copy(update = Update(UpdateStep.LOADING, version = "v0.4.0", gotBytes = 6L shl 20, totalBytes = 10L shl 20))
        val verifying = loading.copy(update = loading.update.copy(step = UpdateStep.VERIFYING))
        val installing = loading.copy(update = loading.update.copy(step = UpdateStep.INSTALLING))

        film(daily, Place(Tab.SET)) {
            fun pourWidth() = node("up.pour")?.let { it.size.width / 3f }
            test.mainClock.autoAdvance = false
            test.runOnUiThread { state = loading }
            repeat(24) { test.mainClock.advanceTimeByFrame() }
            val wLoad = pourWidth()!!

            val verifyWidths = mutableListOf(wLoad)
            test.runOnUiThread { state = verifying }
            repeat(8) { test.mainClock.advanceTimeByFrame(); verifyWidths += pourWidth()!! }
            val verifyDiff = verifyWidths.maxOf { abs(it - wLoad) }
            assertEquals("下载转核对时流线宽度不应变化：$verifyWidths", 0f, verifyDiff, 0.5f)

            val installWidths = mutableListOf(verifyWidths.last())
            test.runOnUiThread { state = installing }
            repeat(8) { test.mainClock.advanceTimeByFrame(); installWidths += pourWidth()!! }
            val installDiff = installWidths.maxOf { abs(it - wLoad) }
            assertEquals("核对转安装时流线宽度不应变化：$installWidths", 0f, installDiff, 0.5f)
        }
    }

    @Test fun updateRetryAfterErrorKeepsRowDisabled() {
        val checking = daily.copy(update = Update(UpdateStep.CHECKING))
        val offline = daily.copy(update = Update(UpdateStep.OFFLINE))
        val available = daily.copy(update = Update(UpdateStep.AVAILABLE, version = "v0.4.0", totalBytes = 10L shl 20))
        val latest = daily.copy(update = Update(UpdateStep.LATEST))

        // 1. 从没出过错的普通检查：照旧不显示第二排
        film(daily, Place(Tab.SET)) {
            test.runOnIdle { state = checking }
            test.waitForIdle()
            assertNull("普通检查不应出现第二排说明", node("up.say"))
            assertNull("普通检查不应出现第二排按钮", node("up.act"))
            test.onNodeWithText("正在检查", useUnmergedTree = true).assertExists()
        }

        // 2. 出错后点重试：检查期间第二排保持原样不收起、按钮禁用，结果回来再换或平滑收起
        film(offline, Place(Tab.SET)) {
            val baseSayTop = top("up.say")!!
            var stillShowingSay = 0
            val checkTops = frames({ state = checking }, 20) {
                if (test.onAllNodesWithText("手机没有联网").fetchSemanticsNodes().isNotEmpty()) stillShowingSay++
                top("up.say")
            }
            assertEquals("出错后重试检查期间第二排文字应一直保留", checkTops.size, stillShowingSay)
            val checkShift = checkTops.filterNotNull().maxOf { abs(it - baseSayTop) }
            assertEquals("出错后重试检查期间第二排不应移动：$checkTops", 0f, checkShift, 0.5f)
            test.onNodeWithTag("up.act").assertIsNotEnabled()
            test.onNodeWithTag("up.act").performClick()
            assertTrue("禁用期间点重试不应再发 CheckUpdate", sent.isEmpty())

            // 结果回来换成新版本，按钮重新可用
            test.runOnIdle { state = available }
            test.waitForIdle()
            test.onNodeWithTag("up.act").assertIsEnabled()
            test.onNodeWithText("v0.4.0", useUnmergedTree = true).assertExists()

            // 再回到出错 -> 检查 -> 已是最新：结果回来后平滑收起第二排
            test.runOnIdle { state = offline }
            test.waitForIdle()
            test.runOnIdle { state = checking }
            test.waitForIdle()
            test.onNodeWithTag("up.act").assertIsNotEnabled()
            var midKept = false
            var step = 0
            frames({ state = latest }, 26) {
                step++
                if (step == 8 && test.onAllNodesWithText("手机没有联网", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()) {
                    midKept = true
                }
            }
            assertTrue("已是最新收起途中原第二排应还在平滑退场", midKept)
            assertTrue("已是最新收起完成后第二排应消失", test.onAllNodesWithTag("up.act", useUnmergedTree = true).fetchSemanticsNodes().isEmpty())
        }
    }
}
