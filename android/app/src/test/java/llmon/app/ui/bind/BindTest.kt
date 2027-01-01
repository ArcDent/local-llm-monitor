package llmon.app.ui.bind

import android.Manifest
import android.os.Bundle
import android.os.Parcel
import android.os.SystemClock
import androidx.activity.compose.setContent
import androidx.compose.runtime.*
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import androidx.test.platform.app.InstrumentationRegistry
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import llmon.app.MainActivity
import llmon.app.core.*
import llmon.app.ui.*
import llmon.app.ui.frame.Nav
import llmon.app.ui.theme.LlmonTheme
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class BindTest {
    private fun step(step: BindStep) = AppState(binding = Binding(step))

    @Test fun outgoingScanKeepsScroll() = film(step(BindStep.SCAN), height = 400) {
        test.onNodeWithTag("act.0", true).performScrollTo()
        val y = frames({ state = step(BindStep.MANUAL) }) { top("finder") }
        assertTrue(y.first()!! < 100)
        assertEquals(1, y.filterNotNull().distinct().size)
        assertNull(y.last())
        assertEquals(top("back")!! + height("back")!! + 8f, top("title")!!, 1f)
    }

    @Test fun permissionAndPreviewShareTheSameScanPageAndScroll() = film(step(BindStep.PERMISSION), height = 400) {
        test.onNodeWithTag("act.1", true).performScrollTo()
        val positions = frames({ state = step(BindStep.SCAN) }) {
            test.onAllNodesWithTag("finder", true).fetchSemanticsNodes().single().positionInRoot.y
        }
        assertEquals(1, positions.distinct().size)
        test.onNodeWithText("手动填写").assertIsDisplayed()
        test.onNodeWithTag("camera.settings", true).assertDoesNotExist()
    }

    @Test fun finderOpensWithFadeIn() = film(step(BindStep.HOME)) {
        val width = frames({ state = step(BindStep.SCAN) }, 24) {
            if (node("finder") == null) null else {
                val img = test.onNodeWithTag("finder", true).captureToImage().toPixelMap()
                val y = img.height / 2
                val edge = img[10, y].red
                val center = img[img.width / 2, y].red
                if (center - edge < .02f) return@frames null
                val threshold = (edge + center) / 2f
                (0 until img.width).count { img[it, y].red > threshold } / 3f
            }
        }
        assertEquals(260f, width.last()!!, 1f)
        assertTrue(width.filterNotNull().any { it in 195f..257f })
        assertSmooth("取景孔", width)
    }

    private val still = object : MotionDurationScale { override val scaleFactor = 0f }

    private fun sampleMachine(id: String = "home-linux", urls: List<String> = listOf("http://192.168.1.20:8766")) = Machine(
        id = id,
        name = id,
        addresses = urls.map {
            val parsed = Address.parse(it) as Parsed.Ok
            AddressView(parsed.address.url, parsed.address.via, AddressState.OK)
        },
    )

    private fun drawQrLuma(text: String, size: Int = 240): ByteArray {
        val matrix = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, size, size, mapOf(EncodeHintType.CHARACTER_SET to "UTF-8"))
        return ByteArray(size * size) { idx ->
            val x = idx % size
            val y = idx / size
            if (matrix.get(x, y)) 0x10.toByte() else 0xF0.toByte()
        }
    }

    private fun ByteArray.containsBytes(needle: ByteArray): Boolean {
        if (needle.isEmpty() || needle.size > size) return false
        outer@ for (i in 0..size - needle.size) {
            for (j in needle.indices) if (this[i + j] != needle[j]) continue@outer
            return true
        }
        return false
    }

    @Test fun firstBindHasNoDockAndNoticeEmitsActions() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        var state by mutableStateOf(AppState(binding = Binding(BindStep.HOME)))
        val sent = mutableListOf<Action>()
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    val nav = remember { Nav() }
                    App(state, nav) { sent += it }
                }
            }
        }
        onNodeWithTag("dock", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("back", useUnmergedTree = true).assertDoesNotExist()
        val lead = "请在推理机器的网页新建管理密钥（推荐选择「完全」权限），再用手机扫描二维码。"
        onNodeWithTag("lead", useUnmergedTree = true).assertTextEquals(lead)

        // 已有机器时首屏显示返回按钮，绑定说明不变。
        runOnIdle { state = AppState(machines = listOf(sampleMachine()), binding = Binding(BindStep.HOME)) }
        onNodeWithTag("dock", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("back", useUnmergedTree = true).assertExists()
        onNodeWithTag("lead", useUnmergedTree = true).assertTextEquals(lead)

        // 返回和「以后再说」一样，不申请通知权限。
        runOnIdle { state = state.copy(binding = Binding(BindStep.NOTICE, name = "home-linux")) }
        onNodeWithTag("back", true).performClick()
        onNodeWithTag("title", useUnmergedTree = true).assertTextEquals("接收通知")
        onNodeWithTag("lead", useUnmergedTree = true).assertTextEquals("生产实例异常时接收提醒。")
        onNodeWithTag("act.0", useUnmergedTree = true).performClick()
        onNodeWithTag("act.1", useUnmergedTree = true).performClick()
        runOnIdle { assertEquals(listOf(Action.Notices(false), Action.Notices(true), Action.Notices(false)), sent) }
    }

    @Test fun cameraPermissionFlowAndManualFallback() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        var state by mutableStateOf(AppState(binding = Binding(BindStep.HOME)))
        val sent = mutableListOf<Action>()
        val nav = Nav()
        runOnUiThread {
            shadowOf(activity!!.application).denyPermissions(Manifest.permission.CAMERA)
            activity!!.setContent {
                LlmonTheme(false) {
                    App(state, nav) { action ->
                        sent += action
                        if (action is Action.BindTo) state = state.copy(binding = Binding(action.step, state.binding?.rekey))
                    }
                }
            }
        }
        val shadow = shadowOf(activity!!)
        // 点「扫码绑定」之前没有申请相机权限。
        assertNull(shadow.lastRequestedPermission)
        onNodeWithTag("act.0", useUnmergedTree = true).performClick()
        waitForIdle()
        assertEquals(BindStep.PERMISSION, state.binding?.step)
        assertNull(shadow.lastRequestedPermission)

        onNodeWithTag("title", true).assertTextEquals("扫描二维码")
        onNode(hasTestTag("camera.title") and hasAnyAncestor(hasTestTag("finder")), true).assertExists()
        onNodeWithText("手动填写").assertIsEnabled()
        // 点「允许使用相机」才弹系统申请，看过弹窗再拒绝就留在这一步。
        refuseCamera(seen = 2000)
        assertEquals(BindStep.PERMISSION, state.binding?.step)
        assertEquals(BindStep.PERMISSION, (sent.single() as Action.BindTo).step)

        onNodeWithText("允许使用相机").assertDoesNotExist()
        onNodeWithTag("camera.settings", true).performClick()
        runOnIdle { assertEquals(Action.OpenSystemSettings(SystemPage.CAMERA), sent.last()) }
        // 拒绝后「手动填写」仍能正常使用。
        onNodeWithTag("act.1", useUnmergedTree = true).performClick()
        waitForIdle()
        assertEquals(BindStep.MANUAL, state.binding?.step)
        onNodeWithTag("field.0", useUnmergedTree = true).performTextInput("https://llm.example.com")
        onNodeWithTag("field.1", useUnmergedTree = true).performTextInput("llmon_k3f9a2bc_demo")
        onNodeWithTag("field.1", true).performImeAction()
        runOnIdle { assertTrue(sent.none { it is Action.Connect }) }
        onNodeWithTag("act.0", useUnmergedTree = true).performClick()
        runOnIdle {
            assertEquals(Action.Connect("https://llm.example.com", "llmon_k3f9a2bc_demo"), sent.last())
        }

        // 换管理密钥时没有相机权限，在取景框里说明用途；返回直接离开绑定，不回首屏。
        runOnIdle { state = AppState(machines = listOf(sampleMachine())) }
        runOnIdle { nav.openSub(Sub.MachinePage("home-linux")) }
        onNodeWithTag("rekey", useUnmergedTree = true).performClick()
        runOnIdle { assertEquals(Action.StartBinding(BindStep.PERMISSION, "home-linux"), sent.last()) }
        runOnIdle { state = state.copy(binding = Binding(BindStep.PERMISSION, rekey = "home-linux")) }
        waitForIdle()
        onNodeWithTag("back", useUnmergedTree = true).performClick()
        waitForIdle()
        assertEquals(Action.LeaveBinding, sent.last())
    }

    @Test fun cameraGrantAndSettingsReturnStartOnlyOneScan() {
        for (viaSettings in listOf(false, true)) runAndroidComposeUiTest<MainActivity>(effectContext = still) {
            val sent = mutableListOf<Action>()
            val state = step(BindStep.PERMISSION)
            runOnUiThread {
                shadowOf(activity!!.application).denyPermissions(Manifest.permission.CAMERA)
                activity!!.setContent { LlmonTheme(false) { App(state, remember { Nav() }) { sent += it } } }
            }
            if (viaSettings) onNodeWithTag("camera.settings", true).performClick()
            else onNodeWithText("允许使用相机").performClick()
            waitForIdle()
            runOnUiThread {
                val owner = activity!!
                val events = owner.lifecycle as androidx.lifecycle.LifecycleRegistry
                events.handleLifecycleEvent(androidx.lifecycle.Lifecycle.Event.ON_PAUSE)
                shadowOf(owner.application).grantPermissions(Manifest.permission.CAMERA)
                if (!viaSettings) {
                    val request = shadowOf(owner).nextStartedActivityForResult
                    owner.activityResultRegistry.dispatchResult(request.requestCode, true)
                }
                events.handleLifecycleEvent(androidx.lifecycle.Lifecycle.Event.ON_RESUME)
            }
            runOnIdle {
                assertEquals(BindStep.SCAN, scanStep(activity!!))
                assertEquals(listOf(Action.BindTo(BindStep.SCAN)), sent.filterIsInstance<Action.BindTo>())
                shadowOf(activity!!.application).denyPermissions(Manifest.permission.CAMERA)
            }
        }
    }

    @Test fun cameraCanBeRequestedAgainAfterOneRefusal() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val sent = mutableListOf<Action>()
        val state = step(BindStep.PERMISSION)
        runOnUiThread {
            shadowOf(activity!!.application).denyPermissions(Manifest.permission.CAMERA)
            activity!!.setContent { LlmonTheme(false) { App(state, remember { Nav() }) { sent += it } } }
        }
        waitForIdle()
        val permissions = shadowOf(activity!!.packageManager)
        permissions.setShouldShowRequestPermissionRationale(Manifest.permission.CAMERA, true)
        refuseCamera(seen = 2000)
        onNodeWithText("允许使用相机").assertIsEnabled()
        onNodeWithText("去系统设置").assertIsEnabled()
        assertTrue(sent.isEmpty())
        permissions.setShouldShowRequestPermissionRationale(Manifest.permission.CAMERA, false)
        refuseCamera(seen = 50)
        onNodeWithText("允许使用相机").assertDoesNotExist()
        assertEquals(listOf(Action.OpenSystemSettings(SystemPage.CAMERA)), sent)
    }

    @Test fun blockedCameraOpensSystemSettings() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val sent = mutableListOf<Action>()
        val state = AppState(binding = Binding(BindStep.PERMISSION))
        runOnUiThread { activity!!.setContent { LlmonTheme(false) { App(state, remember { Nav() }) { sent += it } } } }
        // 系统不再弹窗，立刻返回拒绝。
        refuseCamera(seen = 50)
        assertEquals(listOf<Action>(Action.OpenSystemSettings(SystemPage.CAMERA)), sent)
    }

    private fun AndroidComposeUiTest<MainActivity>.refuseCamera(seen: Long) {
        val shadow = shadowOf(activity!!)
        val previous = shadow.lastRequestedPermission
        onNodeWithTag("act.0", useUnmergedTree = true).performClick()
        waitForIdle()
        val request = shadow.lastRequestedPermission
        assertNotSame(previous, request)
        assertEquals(listOf(Manifest.permission.CAMERA), request.requestedPermissions.toList())
        SystemClock.setCurrentTimeMillis(SystemClock.uptimeMillis() + seen)
        runOnUiThread { activity!!.activityResultRegistry.dispatchResult(request.requestCode, false) }
        waitForIdle()
    }

    @Test fun qrDecodingValidOnceAndInvalidContinues() {
        val decoder = QrDecoder()
        val gate = ScanGate()
        val badUrl = "https://example.com/not-binding"
        val newer = """{"t":"llmon-bind","v":2,"id":"m1","addr":["https://llm.example.com"],"key":"llmon_k3f9a2bc_secret"}"""
        val valid = """{"t":"llmon-bind","v":1,"id":"m1","addr":["http://192.168.1.20:8766"],"key":"llmon_k3f9a2bc_secret"}"""

        val badHit = decoder.decodeLuma(drawQrLuma(badUrl), 240, 240)
        assertNotNull(badHit)
        assertEquals(badUrl, badHit!!.text)
        assertEquals(ScanOutcome.Invalid(badUrl), gate.accept(badHit))
        // 同一个无效二维码不反复触发。
        assertEquals(ScanOutcome.Ignore, gate.accept(badHit))

        // 换成另一个无效二维码继续触发。
        val newerHit = decoder.decodeLuma(drawQrLuma(newer), 240, 240, rotationDegrees = 90)
        assertNotNull(newerHit)
        assertEquals(ScanOutcome.Invalid(newer), gate.accept(newerHit!!))

        // 有效二维码只触发一次，之后全部忽略。
        val validHit = decoder.decodeLuma(drawQrLuma(valid), 240, 240)
        assertNotNull(validHit)
        assertNotNull(validHit!!.bounds)
        val first = gate.accept(validHit)
        assertTrue(first is ScanOutcome.Valid && first.text == valid)
        assertTrue(gate.locked)
        assertEquals(ScanOutcome.Ignore, gate.accept(validHit))
        assertEquals(ScanOutcome.Ignore, gate.accept(badHit))
        // 码是有效的，却属于另一台机器：点「重新扫描」后又能认。
        gate.reset()
        assertTrue(gate.accept(validHit) is ScanOutcome.Valid)
    }

    @Test fun lateReturnLeavesUpdateAndSaveErrorNeedsNoRetry() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val addresses = listOf(AddressView("http://192.168.1.20:8766", Via.LAN, AddressState.OK))
        var state by mutableStateOf(AppState(machines = listOf(sampleMachine()),
            binding = Binding(BindStep.UPDATE, name = "home-linux", addresses = addresses)))
        val sent = mutableListOf<Action>()
        runOnUiThread { activity!!.setContent { LlmonTheme(false) { App(state, remember { Nav() }) { sent += it } } } }
        onNodeWithTag("back", useUnmergedTree = true).performClick()
        runOnIdle { assertEquals(listOf<Action>(Action.LeaveBinding), sent) }

        // 已经核对过、只是没存成：再点「绑定」就行，不出现点了没用的「重试」。
        runOnIdle { state = AppState(binding = Binding(BindStep.VERIFY, name = "home-linux", scope = Scope.OPERATE,
            addresses = addresses, error = "手机没能保存管理密钥，请重试。")) }
        onNodeWithTag("rescan", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("act.0", useUnmergedTree = true).assertIsEnabled()
    }

    @Test fun machineAddressLimitsAndValidation() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val oneAddr = sampleMachine("m1", listOf("https://llm.example.com"))
        val fiveAddrs = sampleMachine(
            "m2",
            listOf(
                "http://192.168.1.20:8766",
                "http://100.64.0.10:8766",
                "https://llm.example.com",
                "https://b.example.com",
                "https://c.example.com",
            ),
        )
        var state by mutableStateOf(AppState(machines = listOf(oneAddr, fiveAddrs)))
        val sent = mutableListOf<Action>()
        var navRef: Nav? = null
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    val nav = remember { Nav(Place(Tab.SET, sub = Sub.MachinePage("m1"))) }
                    navRef = nav
                    App(state, nav) { sent += it }
                }
            }
        }
        // 唯一地址没有更多菜单（不能删除）。
        onNodeWithTag("addr.0.more", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("addr.add", useUnmergedTree = true).assertExists()

        // 公网 IP、http 域名、大小写与默认端口重复都报错，不发出保存。
        onNodeWithTag("addr.add", useUnmergedTree = true).performClick()
        onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("http://203.0.113.8:8766")
        onNodeWithText("保存", useUnmergedTree = true).performClick()
        onNodeWithText("不能用公网 IP，请改用域名", useUnmergedTree = true).assertIsDisplayed()

        onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("http://llm.example.com")
        onNodeWithText("保存", useUnmergedTree = true).performClick()
        onNodeWithText("要写成 http://地址:端口 或 https://域名", useUnmergedTree = true).assertIsDisplayed()

        onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("HTTPS://LLM.EXAMPLE.COM:443/")
        onNodeWithText("保存", useUnmergedTree = true).performClick()
        onNodeWithText("已经有这个地址了", useUnmergedTree = true).assertIsDisplayed()
        assertTrue(sent.isEmpty())

        // 有效地址保存解析后的标准 url。
        onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("HTTPS://New.Example.Com:443/")
        onNodeWithText("保存", useUnmergedTree = true).performClick()
        runOnIdle {
            val save = sent.single() as Action.SaveAddresses
            assertEquals(listOf("https://llm.example.com", "https://new.example.com"), save.urls)
        }

        // 满 5 个地址没有「添加地址」。
        runOnIdle { navRef!!.openSub(Sub.MachinePage("m2")) }
        waitForIdle()
        onNodeWithTag("addr.add", useUnmergedTree = true).assertDoesNotExist()
        onNodeWithTag("addr.0.more", useUnmergedTree = true).assertExists()

        // 把第三个移到最前，其余顺序不变。
        sent.clear()
        onNodeWithTag("addr.2.more", useUnmergedTree = true).performClick()
        onNodeWithText("移到最前", useUnmergedTree = true).performClick()
        runOnIdle {
            val urls = fiveAddrs.addresses.map { it.url }
            assertEquals(Action.SaveAddresses("m2", listOf(urls[2], urls[0], urls[1], urls[3], urls[4]), "已移到最前"), sent.single())
        }
    }

    @Test fun secretNotSavedAcrossActivitySaveState() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val secret = "llmon_k3f9a2bc_NeverPersistKey9876"
        val state = AppState(binding = Binding(BindStep.MANUAL))
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    val nav = remember { Nav() }
                    App(state, nav) {}
                }
            }
        }
        onNodeWithTag("field.0", useUnmergedTree = true).performTextInput("https://llm.example.com")
        onNodeWithTag("field.1", useUnmergedTree = true).performTextInput(secret)
        waitForIdle()

        val saved = Bundle()
        runOnUiThread {
            InstrumentationRegistry.getInstrumentation().callActivityOnSaveInstanceState(activity!!, saved)
        }
        val parcel = Parcel.obtain()
        val bytes = try {
            parcel.writeBundle(saved)
            parcel.marshall()
        } finally {
            parcel.recycle()
        }
        assertFalse(bytes.containsBytes("NeverPersistKey9876".toByteArray(Charsets.UTF_8)))
        assertFalse(bytes.containsBytes("NeverPersistKey9876".toByteArray(Charsets.UTF_16LE)))
        assertFalse(bytes.containsBytes("llmon_k3f9a2bc".toByteArray(Charsets.UTF_8)))
        assertFalse(bytes.containsBytes("llmon_k3f9a2bc".toByteArray(Charsets.UTF_16LE)))
    }

    @Test fun verifyStepRecommendsFullScopeAndWarnsWeakScopes() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val addresses = listOf(AddressView("http://192.168.1.20:8766", Via.LAN, AddressState.OK))
        var state by mutableStateOf(
            AppState(
                binding = Binding(
                    step = BindStep.VERIFY,
                    name = "home-linux",
                    scope = Scope.FULL,
                    addresses = addresses,
                ),
            ),
        )
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    App(state, remember { Nav() }) {}
                }
            }
        }
        onNodeWithTag("kv.1.value", useUnmergedTree = true).assertTextEquals("完全（推荐 · 可看状态、启停并管理实例、端口与模型）")
        onNodeWithTag("note.0", useUnmergedTree = true).assertDoesNotExist()

        runOnIdle {
            state = AppState(
                binding = Binding(
                    step = BindStep.VERIFY,
                    name = "home-linux",
                    scope = Scope.OPERATE,
                    addresses = addresses,
                ),
            )
        }
        onNodeWithTag("kv.1.value", useUnmergedTree = true).assertTextEquals("看和启停")
        onNodeWithTag("note.0", useUnmergedTree = true).assertExists()
        onNodeWithText("这把管理密钥可以看状态和启停；改端口、开启生产和模型管理需要「完全」权限。", useUnmergedTree = true).assertExists()

        runOnIdle {
            state = AppState(
                binding = Binding(
                    step = BindStep.VERIFY,
                    name = "home-linux",
                    scope = Scope.READ,
                    addresses = addresses,
                ),
            )
        }
        onNodeWithTag("kv.1.value", useUnmergedTree = true).assertTextEquals("只读")
        onNodeWithText("以只读权限绑定").assertIsEnabled()
        onNodeWithText("换一把管理密钥").assertIsEnabled()
        runOnIdle { state = state.copy(binding = state.binding!!.copy(addresses = emptyList())) }
        onNodeWithText("以只读权限绑定").assertIsNotEnabled()
        onNodeWithText("这把管理密钥只能查看状态和日志，不能启停或修改配置。", useUnmergedTree = true).assertExists()
    }
}
