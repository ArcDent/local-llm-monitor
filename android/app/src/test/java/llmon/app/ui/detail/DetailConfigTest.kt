package llmon.app.ui.detail

import androidx.activity.compose.setContent
import androidx.compose.runtime.*
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.v2.runAndroidComposeUiTest
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import llmon.app.MainActivity
import llmon.app.core.*
import llmon.app.net.Reply
import llmon.app.ui.*
import llmon.app.ui.frame.Nav
import llmon.app.ui.ops.FakeOpsGateway
import llmon.app.ui.ops.sampleWireItem
import llmon.app.ui.theme.LlmonTheme
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@OptIn(ExperimentalTestApi::class)
class DetailConfigTest {
    private val still = object : MotionDurationScale { override val scaleFactor = 0f }

    private fun makeState(editInst: (Instance) -> Instance = { it }): AppState {
        val inst = editInst(
            Instance(
                id = "chatbot",
                name = "chatbot",
                serviceName = "chatbot",
                state = RunState.RUNNING,
                framework = "llama.cpp b4200",
                model = "qwen3-8b.gguf",
                address = "100.64.0.10:8080",
                modelIds = listOf("chat"),
                revision = 2,
                revisionId = "rev-2",
                revisionPending = true,
                generation = 32.5,
                generationSpeed = 38.4,
                itlMs = 26.0,
                ttftMs = 140.0,
                kvRatio = 0.28,
                series = listOf(10.0, 20.0, 32.5),
            ),
        )
        return AppState(
            machines = listOf(
                Machine(
                    id = "home-linux",
                    name = "home-linux",
                    scope = Scope.FULL,
                    version = "v0.3.0",
                    addresses = listOf(AddressView("http://100.64.0.10:8766", Via.TAILSCALE, AddressState.OK)),
                    instances = listOf(inst),
                ),
            ),
        )
    }

    private fun render(
        state: AppState,
        place: Place,
        ops: OpsGateway,
        currentState: () -> AppState = { state },
        block: AndroidComposeUiTest<MainActivity>.(Nav, MutableList<Action>) -> Unit,
    ) = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val sent = mutableListOf<Action>()
        val nav = Nav(place)
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalOps provides ops) {
                        App(currentState(), nav) { sent += it }
                    }
                }
            }
        }
        waitForIdle()
        block(nav, sent)
    }

    private fun AndroidComposeUiTest<MainActivity>.clickInForm(tag: String) {
        val target = onNodeWithTag(tag, true).performScrollTo()
        val dockTop = onNodeWithTag("dock", true).fetchSemanticsNode().boundsInRoot.top
        val overlap = target.fetchSemanticsNode().boundsInRoot.bottom - dockTop
        if (overlap > 0) {
            onNode(hasScrollAction() and hasAnyDescendant(hasTestTag(tag)), true)
                .performSemanticsAction(SemanticsActions.ScrollBy) { it(0f, overlap + 24f) }
        }
        target.performClick()
    }

    @Test fun portFocusIsConsumedOnceAndDoneDoesNotSave() {
        val ops = FakeOpsGateway()
        val ready = CompletableDeferred<Unit>()
        val initial = ops.configReply
        ops.configReply = { ready.await(); initial() }
        render(makeState(), Place(detail = "chatbot"), ops) { nav, _ ->
            onNodeWithTag("addr.edit_port", true).performScrollTo().performClick()
            waitForIdle()
            val pending = nav.portLocateIntent!!
            assertEquals("chatbot", pending.instanceId)
            ready.complete(Unit)
            waitForIdle()
            val port = onNodeWithTag("cfg.port.input", true)
            port.assertIsDisplayed().assertIsFocused().performTextReplacement("18099")
            assertNull(nav.portLocateIntent)
            assertFalse(nav.consumePortLocate(pending))
            port.performImeAction()
            port.assertIsNotFocused()
            assertTrue(nav.dirty)
            assertFalse("patchInstanceConfig" in ops.calls)
        }
    }

    @Test fun leavingConfigBeforeResponseCancelsPortFocus() {
        val ops = FakeOpsGateway()
        val ready = CompletableDeferred<Unit>()
        val initial = ops.configReply
        ops.configReply = { ready.await(); initial() }
        render(makeState { it.copy(state = RunState.FAILED, portInUse = true) }, Place(detail = "chatbot"), ops) { nav, _ ->
            onAllNodesWithText("修改端口").onFirst().performScrollTo().performClick()
            waitForIdle()
            assertNotNull(nav.portLocateIntent)
            onNodeWithTag("seg.0", true).performScrollTo().performClick()
            ready.complete(Unit)
            waitForIdle()
            assertNull(nav.portLocateIntent)
            onNodeWithTag("cfg.port.input", true).assertDoesNotExist()
        }
    }

    @Test fun delayedReloadDoesNotReplaceEditsOrRestorePortFocus() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val ops = FakeOpsGateway()
        val latest = CompletableDeferred<Reply<InstanceConfigDoc>>()
        val initial = ops.configReply
        var reads = 0
        ops.configReply = { if (++reads == 1) initial() else latest.await() }
        var live by mutableStateOf(makeState())
        val nav = Nav(Place(detail = "chatbot", detailTab = "cfg"))
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) {
                    CompositionLocalProvider(LocalOps provides ops) { App(live, nav) {} }
                }
            }
        }
        waitForIdle()
        ops.frameworksData = listOf(FrameworkVersion("fw-new", "llama.cpp", "b5000", "ready", "download"))
        ops.modelsData = ModelScan(models = listOf(ops.modelsData.models.first().copy(name = "other.gguf")))
        ops.revisionsReply = { Reply.Ok(listOf(InstanceRevision("rev-3", 3, "更换框架版本", 0, true, InstanceConfig()))) }
        runOnIdle { live = makeState { it.copy(revisionId = "rev-3") } }
        waitForIdle()
        assertEquals(2, reads)
        val port = onNodeWithTag("cfg.port.input", true)
        port.performTextReplacement("18123")
        latest.complete(Reply.Ok(InstanceConfigDoc("rev-3", InstanceConfig(listenPort = 18020))))
        waitForIdle()
        port.assertTextContains("18123")
        onNodeWithTag("cfg.rev.3", true).assertExists()
        onNodeWithTag("cfg.fw", true).performScrollTo().performClick()
        onNodeWithText("llama.cpp b5000").assertExists()
        onNodeWithTag("cfg.model_path", true).performScrollTo().performClick()
        onNodeWithText("other.gguf").assertExists()
        assertTrue(nav.dirty)
    }

    @Test fun renameModelIdsConflictTransferAndChangePortWork() {
        val ops = FakeOpsGateway()
        var renamedTo: String? = null
        ops.setDisplayNameHandler = { id, newName ->
            renamedTo = newName
            Reply.Ok(sampleWireItem(id, newName))
        }
        var submittedMoves: Map<String, String>? = null
        var modelIdAttempts = 0
        ops.setModelIdsHandler = { _, ids, _, move ->
            modelIdAttempts++
            if (modelIdAttempts == 1 && move.isEmpty()) {
                Reply.Err(
                    Failure.Http(409, "model_id_taken"),
                    "模型标识已被占用",
                    details = buildJsonObject {
                        put(
                            "taken",
                            buildJsonArray {
                                add(
                                    buildJsonObject {
                                        put("model_id", "shared-id")
                                        put("instance_id", "coder")
                                        put("instance_name", "coder")
                                    },
                                )
                            },
                        )
                    },
                )
            } else {
                submittedMoves = move
                Reply.Ok(ids)
            }
        }
        var changePortStart: Boolean? = null
        ops.changePortHandler = { id, start ->
            changePortStart = start
            Reply.Ok(sampleWireItem(id))
        }

        render(makeState(), Place(Tab.DASH, detail = "chatbot"), ops) { _, _ ->
            // 配置待重启徽标与扩展指标展示
            onNodeWithTag("pending", useUnmergedTree = true).assertExists()
            onNodeWithTag("speed", useUnmergedTree = true).assertExists()
            onNodeWithTag("itl", useUnmergedTree = true).assertExists()

            // 原地改名
            onNodeWithTag("rename", useUnmergedTree = true).performClick()
            onNode(hasSetTextAction(), useUnmergedTree = true).performTextReplacement("日常对话")
            onNodeWithText("保存", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals("日常对话", renamedTo)

            // 编辑模型标识并触发 409 model_id_taken 移交确认
            onNodeWithTag("model_ids.edit", useUnmergedTree = true).performScrollTo().performClick()
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("model_ids.input")), useUnmergedTree = true)
                .performScrollTo()
                .performTextInput("shared-id")
            onNodeWithTag("model_ids.save", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithText("确认移交", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(mapOf("shared-id" to "coder"), submittedMoves)

            // 换回环空闲端口
            onNodeWithTag("addr.change_port", true).assertDoesNotExist()
            onNodeWithTag("addr.more", true).performScrollTo().performClick()
            onNodeWithTag("addr.change_port", true).performClick()
            waitForIdle()
            onNodeWithTag("change_port.start", true).assertIsOn()
                .assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, androidx.compose.ui.semantics.Role.Checkbox))
            onNodeWithTag("change_port.confirm", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(true, changePortStart)
        }
    }

    @Test fun occupiedPortStartsFromDockOnlyAndStillRequiresFullPermission() {
        val state = makeState { it.copy(state = RunState.FAILED, reason = "端口已占用", portInUse = true) }
        val ops = FakeOpsGateway()
        var started: Boolean? = null
        ops.changePortHandler = { id, start -> started = start; Reply.Ok(sampleWireItem(id)) }
        render(state, Place(detail = "chatbot"), ops) { _, sent ->
            onAllNodesWithText("换空闲端口并启动", useUnmergedTree = true).assertCountEquals(1)
            onNodeWithTag("dock.act.0", true).assertIsEnabled().performClick()
            runOnIdle { assertEquals(listOf(Action.Request("chatbot", Op.START)), sent) }
            onNodeWithTag("change_port.sheet", true).assertDoesNotExist()
            onNodeWithTag("dock.act.1", true).assertIsEnabled().performClick()
            onNodeWithTag("change_port.start", true).assertIsOn()
            assertNull(started)
            onNodeWithTag("change_port.confirm", true).performClick()
            runOnIdle { assertEquals(true, started) }
        }
        val limited = state.copy(machines = listOf(state.machine!!.copy(scope = Scope.OPERATE)))
        render(limited, Place(detail = "chatbot"), ops) { _, _ ->
            onNodeWithText("换端口需要「完全」权限的管理密钥。").assertExists()
            onNodeWithText("换空闲端口并启动").assertDoesNotExist()
            onNodeWithTag("addr.more", true).assertDoesNotExist()
            onNodeWithTag("addr.edit_port", true).assertDoesNotExist()
        }
    }

    @Test fun missingReadingsAreNotZeroAndReviewKeepsReread() {
        val state = makeState { it.copy(vramBytes = 0L, memoryBytes = null, cpuCores = null, needsReview = true) }
        render(state, Place(detail = "chatbot"), FakeOpsGateway()) { _, sent ->
            onNodeWithTag("res.vram", true).assertTextEquals("0.0 GiB")
            onNodeWithTag("res.memory", true).assertTextEquals("不可用")
            onNodeWithTag("res.cpu", true).assertTextEquals("不可用")
            onNodeWithText("等待人工核对，暂时不能启停。").assertExists()
            onNodeWithTag("dock.act.0", true).performClick()
            runOnIdle { assertEquals(listOf(Action.Reread("chatbot")), sent) }
        }
    }

    @Test fun repeatedConfigOperationErrorsScrollBackToTheReason() {
        val ops = FakeOpsGateway()
        val failure = Reply.Err(Failure.Timeout, "操作超时")
        ops.patchHandler = { _, _, _, _ -> failure }
        ops.estimateReply = { failure }
        ops.previewReply = { failure }
        ops.rollbackHandler = { _, _, _, _, _ -> failure }
        ops.deleteHandler = { _, _ -> failure }
        render(makeState(), Place(detail = "chatbot", detailTab = "cfg"), ops) { _, _ ->
            onNodeWithTag("cfg.port.input", true).performTextReplacement("18234")
            for (tag in listOf("dock.save.0", "dock.save.0", "cfg.estimate", "cfg.preview", "cfg.rev.1.rollback", "cfg.delete")) {
                onNodeWithTag("cfg.delete", true).performScrollTo()
                onNodeWithText("操作超时").assertIsNotDisplayed()
                if (tag == "dock.save.0") onNodeWithTag(tag, true).performClick() else clickInForm(tag)
                if (tag == "cfg.rev.1.rollback") onNodeWithText("确认回退").performClick()
                if (tag == "cfg.delete") onNodeWithText("确认删除").performClick()
                onNodeWithText("操作超时").assertIsDisplayed()
            }
        }
    }

    @Test fun overviewActionsScrollToFailure() {
        val failure = Reply.Err(Failure.Timeout, "提交失败")
        val base = FakeOpsGateway().apply { patchHandler = { _, _, _, _ -> failure } }
        val ops = object : OpsGateway by base {
            override suspend fun adoptForward(machineId: String, instance: String, baseRevisionId: String,
                                              modelIds: List<String>) = failure
        }
        render(makeState { it.copy(blocked = "需重存", nextStartAction = "resave") }, Place(detail = "chatbot"), ops) { _, _ ->
            for (resave in listOf(true, false)) {
                onNodeWithTag("facts.value.5", true).performScrollTo()
                onNodeWithText("提交失败").assertIsNotDisplayed()
                if (resave) onNodeWithTag("blocked.resave", true).performSemanticsAction(SemanticsActions.OnClick)
                else {
                    clickInForm("addr.more")
                    onNodeWithTag("addr.adopt", true).performClick()
                    onNodeWithText("确认接过").performClick()
                }
                onNodeWithText("提交失败").assertIsDisplayed()
            }
        }
    }

    @Test fun blockedResaveSubmitsOriginalConfig() {
        val ops = FakeOpsGateway()
        var patchedDoc: InstanceConfigDoc? = null
        ops.patchHandler = { id, doc, _, _ ->
            patchedDoc = doc
            Reply.Ok(sampleWireItem(id))
        }
        val state = makeState {
            it.copy(
                state = RunState.STOPPED,
                blocked = "框架参数已刷新，需要重新保存配置",
                nextStartAction = "resave",
            )
        }
        render(state, Place(Tab.DASH, detail = "chatbot"), ops) { _, _ ->
            onNodeWithTag("blocked.resave", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            assertNotNull("应拉取并原样重存配置", patchedDoc)
            assertEquals("rev-2", patchedDoc!!.baseRevisionId)
        }
    }

    @Test fun configEditHandlesManualEditConflictAndSupportsEstimateRollbackDelete() {
        val ops = FakeOpsGateway()
        var overwriteSubmitted = false
        var patchCount = 0
        ops.patchHandler = { id, _, _, overwrite ->
            patchCount++
            if (patchCount == 1 && !overwrite) {
                Reply.Err(
                    Failure.Http(409, "manual_edit"),
                    "检测到外部手工修改",
                    details = buildJsonObject {
                        put("diff", "--- old\n+++ new\n-ExecStart=old\n+ExecStart=new")
                    },
                )
            } else {
                overwriteSubmitted = overwrite
                Reply.Ok(sampleWireItem(id, revId = "rev-3"))
            }
        }
        var rolledBackRevId: String? = null
        ops.rollbackHandler = { id, _, revId, _, _ ->
            rolledBackRevId = revId
            Reply.Ok(sampleWireItem(id))
        }
        var deletedBaseRev: String? = null
        ops.deleteHandler = { _, baseRev ->
            deletedBaseRev = baseRev
            Reply.Ok(Unit)
        }

        render(makeState(), Place(Tab.DASH, detail = "chatbot"), ops) { nav, _ ->
            // 切换到「配置与修订」分段
            onNodeWithTag("seg.1", useUnmergedTree = true).performClick()
            waitForIdle()

            // 修改监听端口，验证 nav.dirty 与未保存保存条
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("cfg.port")), useUnmergedTree = true)
                .performScrollTo()
                .performTextReplacement("18099")
            waitForIdle()
            assertTrue("修改端口后应标记 nav.dirty", nav.dirty)
            onNodeWithTag("dock.hint", useUnmergedTree = true).assertExists()

            // 估算与预览命令
            clickInForm("cfg.estimate")
            waitForIdle()
            onNodeWithTag("cfg.est.box", useUnmergedTree = true).assertExists()
            clickInForm("cfg.preview")
            waitForIdle()
            onNodeWithTag("cfg.cmd", useUnmergedTree = true).assertExists()

            // 点击「只保存」触发 409 manual_edit 差异弹窗并确认覆盖
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            onNodeWithTag("manual.edit.dialog", useUnmergedTree = true).assertExists()
            onNodeWithText("+ExecStart=new", substring = true, useUnmergedTree = true).assertExists()
            onNodeWithTag("manual.edit.confirm", useUnmergedTree = true).performClick()
            waitForIdle()
            assertTrue("确认覆盖后应带 overwriteManualEdit = true 重提", overwriteSubmitted)
            assertFalse("保存后应清除 dirty", nav.dirty)

            // 滑到底部避开底部悬浮栏，再测试回退修订与删除
            onRoot().performTouchInput { swipeUp(); swipeUp() }
            waitForIdle()

            // 回退修订
            onNodeWithTag("cfg.rev.1.rollback", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithText("确认回退", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals("rev-1", rolledBackRevId)

            // 删除生产实例
            onRoot().performTouchInput { swipeUp() }
            waitForIdle()
            onNodeWithTag("cfg.delete", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithText("确认删除", useUnmergedTree = true).performClick()
            waitForIdle()
            assertNotNull("应调用 deleteInstance", deletedBaseRev)
            assertNull("删除成功后应退出详情页", nav.place.detail)
        }
    }

    @Test fun detailSheetHidesDockAndOverviewConsistencyFixesWork() {
        val ops = FakeOpsGateway()
        var capturedBaseIds = mutableListOf<List<String>>()
        var modelIdAttempt = 0
        ops.setModelIdsHandler = { _, ids, baseIds, move ->
            modelIdAttempt++
            capturedBaseIds += baseIds
            if (modelIdAttempt == 1 && move.isEmpty()) {
                Reply.Err(
                    Failure.Http(409, "model_id_taken"),
                    "模型标识已被占用",
                    details = buildJsonObject {
                        put(
                            "taken",
                            buildJsonArray {
                                add(
                                    buildJsonObject {
                                        put("model_id", "dup")
                                        put("instance_id", "other")
                                        put("instance_name", "other")
                                    },
                                )
                            },
                        )
                    },
                )
            } else Reply.Ok(ids)
        }
        var changePortCalls = 0
        ops.changePortHandler = { id, _ ->
            changePortCalls++
            Reply.Ok(sampleWireItem(id))
        }
        ops.instanceLogsHandler = { _, _ ->
            Reply.Ok(listOf("[info] chatbot ready line 1", "[info] chatbot ready line 2"))
        }

        val initial = makeState {
            it.copy(
                blocked = "旧版阻塞原因",
                nextStartAction = "",
                log = emptyList(),
            )
        }.let { s -> s.copy(prefs = s.prefs.copy(metricRange = MetricRange.H1)) }

        var liveState by mutableStateOf(initial)
        runAndroidComposeUiTest<MainActivity>(effectContext = still) {
            val nav = Nav(Place(Tab.DASH, detail = "chatbot"))
            runOnUiThread {
                activity!!.setContent {
                    LlmonTheme(false) {
                        CompositionLocalProvider(LocalOps provides ops) {
                            App(liveState, nav) {}
                        }
                    }
                }
            }
            waitForIdle()

            // 流带图说明跟随 metricRange (H1 -> 1 小时)
            onNodeWithTag("ribbon.cap", useUnmergedTree = true).assertTextEquals("最近 1 小时的生成吞吐")

            // 旧版服务端 nextStartAction 为空时同时提供「前往修改配置」与「原样重存配置」
            onNodeWithTag("blocked.edit", useUnmergedTree = true).assertExists()
            onNodeWithTag("blocked.resave", useUnmergedTree = true).assertExists()

            // 换端口弹窗打开期间 nav.sheetOpen = true 且 dock 隐藏，期间修订号变动则中止提交
            onNodeWithTag("addr.change_port", true).assertDoesNotExist()
            onNodeWithTag("addr.more", true).performScrollTo().performClick()
            onNodeWithTag("addr.change_port", true).performClick()
            waitForIdle()
            assertTrue("弹窗打开时应设置 nav.sheetOpen", nav.sheetOpen)
            onAllNodesWithTag("dock", useUnmergedTree = true).assertCountEquals(0)
            runOnIdle {
                val m = liveState.machine!!
                liveState = liveState.copy(
                    machines = listOf(m.copy(instances = m.instances.map { it.copy(revisionId = "rev-99") })),
                )
            }
            waitForIdle()
            onNodeWithTag("change_port.confirm", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals("修订号已变动时不得提交 changePort", 0, changePortCalls)
            onNodeWithText("生产实例配置已更新，请核对后再换端口", useUnmergedTree = true).assertIsDisplayed()
            onNodeWithTag("change_port.confirm", true).assertIsNotEnabled()
            onNodeWithText("取消").performClick()
            waitForIdle()
            assertFalse("弹窗关闭后应重置 nav.sheetOpen", nav.sheetOpen)
            onAllNodesWithTag("dock", useUnmergedTree = true).assertCountEquals(1)

            // 模型标识编辑快照 baseIds：编辑期间后台变化不影响首次和 409 重试的 baseModelIds
            onNodeWithTag("model_ids.edit", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            runOnIdle {
                val m = liveState.machine!!
                liveState = liveState.copy(
                    machines = listOf(m.copy(instances = m.instances.map { it.copy(modelIds = listOf("poll-changed")) })),
                )
            }
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("model_ids.input")), useUnmergedTree = true)
                .performScrollTo()
                .performTextInput("dup")
            onRoot().performTouchInput { swipeUp() }
            waitForIdle()
            onNodeWithTag("model_ids.save", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithText("确认移交", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(listOf(listOf("chat"), listOf("chat")), capturedBaseIds)

            // 接过地址弹窗包含鉴权变更提示
            onRoot().performTouchInput { swipeUp() }
            waitForIdle()
            onNodeWithTag("addr.more", true).performScrollTo().performClick()
            onNodeWithTag("addr.adopt", true).performClick()
            waitForIdle()
            assertTrue(nav.sheetOpen)
            onNodeWithText("原有统一端口密钥会失效", substring = true, useUnmergedTree = true).assertExists()
            onNodeWithText("取消", useUnmergedTree = true).performClick()
            waitForIdle()

            // 非失败实例按需加载运行日志
            onRoot().performTouchInput { swipeUp() }
            waitForIdle()
            onNodeWithTag("runlog.toggle", useUnmergedTree = true).performClick()
            waitForIdle()
            assertTrue("展开应调用 instanceLogs", "instanceLogs" in ops.calls)
            onNodeWithText("chatbot ready line 1", substring = true, useUnmergedTree = true).assertExists()
        }
    }

    @Test fun blockedResaveReusesFirstConfigDocOnManualEditConflict() {
        val ops = FakeOpsGateway()
        var getCount = 0
        ops.configReply = {
            getCount++
            Reply.Ok(InstanceConfigDoc(baseRevisionId = "rev-first-$getCount", config = InstanceConfig(name = "chatbot", listenPort = 8080)))
        }
        val submittedRevs = mutableListOf<String>()
        ops.patchHandler = { id, doc, _, overwrite ->
            submittedRevs += doc.baseRevisionId
            if (!overwrite) {
                Reply.Err(
                    Failure.Http(409, "manual_edit"),
                    "外部修改",
                    details = buildJsonObject { put("diff", "+line") },
                )
            } else Reply.Ok(sampleWireItem(id))
        }
        val state = makeState { it.copy(state = RunState.STOPPED, blocked = "需要重存", nextStartAction = "resave") }
        render(state, Place(Tab.DASH, detail = "chatbot"), ops) { _, _ ->
            onNodeWithTag("blocked.resave", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithTag("manual.edit.confirm", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals("409 覆盖不应再次 GET instanceConfig", 1, getCount)
            assertEquals(listOf("rev-first-1", "rev-first-1"), submittedRevs)
        }
    }

    @Test fun configPortValidationHiddenArgStabilityMultiValueAndTabGuard() {
        val ops = FakeOpsGateway()
        var lastPatchedCfg: InstanceConfig? = null
        var configFetchCount = 0
        ops.configReply = {
            configFetchCount++
            Reply.Ok(
                InstanceConfigDoc(
                    baseRevisionId = "rev-2",
                    lastHealthyRevisionId = "rev-2",
                    config = InstanceConfig(
                        name = "chatbot",
                        frameworkVersionId = "fw-llama",
                        modelPath = "/srv/models/qwen3-8b.gguf",
                        listenHost = "100.64.0.10",
                        listenPort = 8080,
                        args = listOf(
                            ArgEntry("--ctx-size", "32768"),
                            ArgEntry("--api-key", "[已隐藏]"),
                            ArgEntry("--tags", values = listOf("a")),
                        ),
                    ),
                ),
            )
        }
        ops.patchHandler = { id, doc, _, _ ->
            lastPatchedCfg = doc.config
            Reply.Ok(sampleWireItem(id, revId = "rev-3"))
        }
        ops.estimateReply = { Reply.Err(Failure.Http(500, "err"), "估算接口临时报错") }

        render(makeState(), Place(Tab.DASH, detail = "chatbot", detailTab = "cfg"), ops) { nav, _ ->
            // 当前修订即最近成功修订时，不显示「回退到最近成功」
            onNodeWithTag("cfg.rollback_healthy", useUnmergedTree = true).assertDoesNotExist()

            // 空端口、0、非数字和超界均判脏并拦截保存
            for (badPort in listOf("", "0", "70000", "abc")) {
                onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("cfg.port")), useUnmergedTree = true)
                    .performScrollTo()
                    .performTextReplacement(badPort)
                waitForIdle()
                assertTrue("非法端口 '$badPort' 应标记 dirty", nav.dirty)
                onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
                waitForIdle()
                assertNull("非法端口 '$badPort' 不得提交 patchInstanceConfig", lastPatchedCfg)
                onNodeWithText("监听端口需在 1 到 65535 之间。", useUnmergedTree = true).assertExists()
            }

            // 恢复有效端口，切回概览应弹确认框；取消留在本页
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("cfg.port")), useUnmergedTree = true)
                .performScrollTo()
                .performTextReplacement("18088")
            waitForIdle()
            onNodeWithTag("seg.0", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()
            onNodeWithText("放弃没保存的改动？", useUnmergedTree = true).assertExists()
            onNodeWithText("继续编辑", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("cfg.root", useUnmergedTree = true).assertExists()

            // 估算报错时 ErrorBar 不提供覆盖草稿的「重试」按钮
            clickInForm("cfg.estimate")
            waitForIdle()
            onNodeWithText("估算接口临时报错", useUnmergedTree = true).assertExists()
            onAllNodes(hasText("重试") and hasAnyAncestor(hasTestTag("ops.err")), useUnmergedTree = true).assertCountEquals(0)

            // 删除第 0 行参数后，下一行 [已隐藏] 不错位解锁；改写后输入框启用 Password 遮蔽
            clickInForm("cfg.arg.0.del")
            waitForIdle()
            onNodeWithTag("cfg.arg.0.rewrite", useUnmergedTree = true).assertExists()
            clickInForm("cfg.arg.0.rewrite")
            waitForIdle()
            val secretField = onNodeWithTag("cfg.arg.0.input", true)
            secretField.assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))
            secretField.performScrollTo().performTextInput("super-secret-token")

            // 多值参数逐项编辑与追加，保存时按独立元素提交
            val multiField0 = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("cfg.arg.1.val.0")), useUnmergedTree = true)
            multiField0.performScrollTo().assertTextContains("a")
            clickInForm("cfg.arg.1.add_val")
            waitForIdle()
            val multiField1 = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("cfg.arg.1.val.1")), useUnmergedTree = true)
            multiField1.performScrollTo().performTextInput("b")
            waitForIdle()

            // 保存成功后重读脱敏配置，恢复 [已隐藏] 并清除明文
            val beforeSaveFetches = configFetchCount
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals("保存后应重新拉取脱敏配置", beforeSaveFetches + 1, configFetchCount)
            assertEquals(18088, lastPatchedCfg?.listenPort)
            assertEquals(listOf("a", "b"), lastPatchedCfg?.args?.find { it.flag == "--tags" }?.values)
            onNodeWithTag("cfg.arg.1.rewrite", useUnmergedTree = true).assertExists()
            onNodeWithText("super-secret-token", substring = true, useUnmergedTree = true).assertDoesNotExist()
        }
    }

    @Test fun rollbackLastHealthyShowsRestartWarningWhenDifferentFromCurrent() {
        val ops = FakeOpsGateway()
        ops.configReply = {
            Reply.Ok(
                InstanceConfigDoc(
                    baseRevisionId = "rev-2",
                    lastHealthyRevisionId = "rev-1",
                    config = InstanceConfig(name = "chatbot", listenPort = 8080),
                ),
            )
        }
        render(makeState(), Place(Tab.DASH, detail = "chatbot", detailTab = "cfg"), ops) { _, _ ->
            onRoot().performTouchInput { swipeUp(); swipeUp() }
            waitForIdle()
            onNodeWithTag("cfg.rollback_healthy", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithText("将恢复该修订的配置并立即重启生产实例，正在处理的请求会被中断。", useUnmergedTree = true).assertExists()
        }
    }

    @Test fun sensitiveNewArgMaskedAndFallbackSanitizedOnReloadFailure() {
        val ops = FakeOpsGateway()
        var configFetches = 0
        ops.configReply = {
            configFetches++
            if (configFetches == 1) {
                Reply.Ok(
                    InstanceConfigDoc(
                        baseRevisionId = "rev-2",
                        config = InstanceConfig(
                            name = "chatbot",
                            frameworkVersionId = "fw-llama",
                            modelPath = "/srv/models/qwen3-8b.gguf",
                            listenHost = "100.64.0.10",
                            listenPort = 8080,
                            args = listOf(ArgEntry("--ctx-size", "32768")),
                        ),
                    ),
                )
            } else {
                Reply.Err(Failure.Timeout, "重读配置超时")
            }
        }
        var savedArgs: List<ArgEntry>? = null
        ops.patchHandler = { id, doc, _, _ ->
            savedArgs = doc.config.args
            Reply.Ok(sampleWireItem(id, revId = "rev-3"))
        }

        render(makeState(), Place(Tab.DASH, detail = "chatbot", detailTab = "cfg"), ops) { _, _ ->
            onNodeWithTag("cfg.arg.add", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()

            val flagInput = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("cfg.arg.new_flag")), useUnmergedTree = true)
            val valInput = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("cfg.arg.new_val")), useUnmergedTree = true)

            // 非敏感 token 计数参数不遮蔽
            flagInput.performScrollTo().performTextReplacement("--bucket-time-to-first-token")
            waitForIdle()
            valInput.assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Password))

            // 敏感参数名在新增输入框中启用 Password 遮蔽
            flagInput.performScrollTo().performTextReplacement("--api-key")
            waitForIdle()
            valInput.assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))
            valInput.performScrollTo().performTextInput("test-value")
            flagInput.performTextReplacement("--ctx-size")
            valInput.assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))
            valInput.performTextReplacement("")
            valInput.assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Password))
            flagInput.performTextReplacement("--api-key")
            valInput.performScrollTo().performTextInput("fresh-secret-999")
            onNodeWithTag("cfg.arg.confirm", useUnmergedTree = true).performScrollTo().performClick()
            waitForIdle()

            // 加入参数列表后仍保持 Password 遮蔽
            val addedRowInput = onNodeWithTag("cfg.arg.1.input", true)
            addedRowInput.assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))

            // 保存成功但重读 instanceConfig 失败时，回退脱敏为 [已隐藏] 且无明文残留
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals("fresh-secret-999", savedArgs?.find { it.flag == "--api-key" }?.value)
            onNodeWithTag("cfg.arg.1.rewrite", useUnmergedTree = true).assertExists()
            onNodeWithText("fresh-secret-999", substring = true, useUnmergedTree = true).assertDoesNotExist()
        }
    }

    @Test fun changingPortWithStartChecksRunStateAndInvocationAtSubmission() {
        for (change in listOf("state", "batch", "portOnly")) {
            val ops = FakeOpsGateway()
            val gate = CompletableDeferred<Unit>()
            val read = ops.configReply
            ops.configReply = { gate.await(); read() }
            val starts = mutableListOf<Boolean>()
            ops.changePortHandler = { id, start -> starts += start; Reply.Ok(sampleWireItem(id)) }
            var state by mutableStateOf(makeState { it.copy(invocationId = "first") })
            render(state, Place(detail = "chatbot"), ops, { state }) { _, _ ->
                onNodeWithTag("addr.more", true).performScrollTo().performClick()
                onNodeWithTag("addr.change_port", true).performClick()
                if (change == "portOnly") onNodeWithTag("change_port.start", true).performClick()
                if (change == "batch") runOnIdle { state = makeState { it.copy(invocationId = "second") } }
                onNodeWithTag("change_port.confirm", true).performClick()
                if (change != "batch") runOnIdle {
                    assertTrue("instanceConfig" in ops.calls)
                    state = makeState { it.copy(state = RunState.STOPPED, invocationId = "first") }
                }
                runOnIdle { gate.complete(Unit) }
                waitForIdle()
                if (change == "portOnly") assertEquals(listOf(false), starts) else {
                    assertTrue("$change 不得触发换端口", starts.isEmpty())
                    onNodeWithText("生产实例的状态刚变过，请核对后再换端口。").assertExists()
                }
            }
        }
    }

    @Test fun changePortChecksServerRevisionAndAbortsOnMismatchOrError() {
        // 1. 本地 inst.revisionId 未变，但服务端实时配置已升级到新修订 -> 拦截换端口
        val mismatchOps = FakeOpsGateway()
        var mismatchChangePortCalls = 0
        mismatchOps.configReply = {
            Reply.Ok(InstanceConfigDoc(baseRevisionId = "rev-server-3", config = InstanceConfig(name = "chatbot", listenPort = 8080)))
        }
        mismatchOps.changePortHandler = { id, _ ->
            mismatchChangePortCalls++
            Reply.Ok(sampleWireItem(id))
        }
        render(makeState(), Place(Tab.DASH, detail = "chatbot"), mismatchOps) { _, _ ->
            onNodeWithTag("addr.change_port", true).assertDoesNotExist()
            onNodeWithTag("addr.more", true).performScrollTo().performClick()
            onNodeWithTag("addr.change_port", true).performClick()
            waitForIdle()
            onNodeWithTag("change_port.confirm", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals("服务端修订不一致时不得调用 changePort", 0, mismatchChangePortCalls)
            assertTrue("确认前应实时调用 instanceConfig 核对", "instanceConfig" in mismatchOps.calls)
            onNodeWithText("生产实例配置已更新，请核对后再换端口", useUnmergedTree = true).assertExists()
        }

        // 2. 重读 instanceConfig 失败 -> 报错中止，不盲目执行换端口
        val errOps = FakeOpsGateway()
        var errChangePortCalls = 0
        errOps.configReply = { Reply.Err(Failure.Timeout, "核对配置超时") }
        errOps.changePortHandler = { id, _ ->
            errChangePortCalls++
            Reply.Ok(sampleWireItem(id))
        }
        render(makeState(), Place(Tab.DASH, detail = "chatbot"), errOps) { _, _ ->
            onNodeWithTag("addr.change_port", true).assertDoesNotExist()
            onNodeWithTag("addr.more", true).performScrollTo().performClick()
            onNodeWithTag("addr.change_port", true).performClick()
            waitForIdle()
            onNodeWithTag("change_port.confirm", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals("配置核对失败时不得调用 changePort", 0, errChangePortCalls)
            onNodeWithText("核对配置超时", useUnmergedTree = true).assertExists()
        }
    }

    @Test fun rollbackFreezesBaseRevisionPausesAutoReloadAndPreservesRevOnManualEdit() {
        // 1. 回退确认框打开期间暂停自动刷新，点确认时检测到 inst.revisionId 变化则中止回退
        val ops1 = FakeOpsGateway()
        var fetches1 = 0
        ops1.configReply = {
            fetches1++
            Reply.Ok(
                InstanceConfigDoc(
                    baseRevisionId = "rev-2",
                    lastHealthyRevisionId = "rev-1",
                    config = InstanceConfig(name = "chatbot", listenPort = 8080),
                ),
            )
        }
        var rollbackCalls1 = 0
        ops1.rollbackHandler = { id, _, _, _, _ ->
            rollbackCalls1++
            Reply.Ok(sampleWireItem(id))
        }
        var liveState1 by mutableStateOf(makeState())
        runAndroidComposeUiTest<MainActivity>(effectContext = still) {
            val nav = Nav(Place(Tab.DASH, detail = "chatbot", detailTab = "cfg"))
            runOnUiThread {
                activity!!.setContent {
                    LlmonTheme(false) {
                        CompositionLocalProvider(LocalOps provides ops1) {
                            App(liveState1, nav) {}
                        }
                    }
                }
            }
            waitForIdle()
            val initialFetches = fetches1

            onRoot().performTouchInput { swipeUp(); swipeUp() }
            waitForIdle()
            onNodeWithTag("cfg.rev.1.rollback", useUnmergedTree = true).performClick()
            waitForIdle()
            assertTrue("确认框打开时 nav.sheetOpen 应为 true", nav.sheetOpen)

            // 弹窗打开期间后台轮询推来新修订：不得自动调用 loadAll
            runOnIdle {
                val m = liveState1.machine!!
                liveState1 = liveState1.copy(
                    machines = listOf(m.copy(instances = m.instances.map { it.copy(revisionId = "rev-99") })),
                )
            }
            waitForIdle()
            assertEquals("弹窗打开期间应暂停配置自动刷新", initialFetches, fetches1)

            // 点击确认回退：发现 inst.revisionId 已变化，中止回退并提示错误
            onNodeWithText("确认回退", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals("配置已更新时不得提交 rollbackInstance", 0, rollbackCalls1)
            onNodeWithText("生产实例配置已更新，请核对后再回退", useUnmergedTree = true).assertExists()
        }

        // 2. 409 manual_edit 差异弹窗期间暂停自动刷新，确认覆盖透传同一份冻结 baseRevisionId
        val ops2 = FakeOpsGateway()
        var fetches2 = 0
        ops2.configReply = {
            fetches2++
            Reply.Ok(
                InstanceConfigDoc(
                    baseRevisionId = if (fetches2 == 1) "rev-2" else "rev-99",
                    lastHealthyRevisionId = "rev-1",
                    config = InstanceConfig(name = "chatbot", listenPort = 8080),
                ),
            )
        }
        val capturedBaseRevs = mutableListOf<Pair<String, Boolean>>()
        ops2.rollbackHandler = { id, baseRev, _, _, overwrite ->
            capturedBaseRevs += baseRev to overwrite
            if (!overwrite) {
                Reply.Err(
                    Failure.Http(409, "manual_edit"),
                    "检测到外部修改",
                    details = buildJsonObject { put("diff", "+ExecStart=changed") },
                )
            } else {
                Reply.Ok(sampleWireItem(id, revId = "rev-3"))
            }
        }
        var liveState2 by mutableStateOf(makeState())
        runAndroidComposeUiTest<MainActivity>(effectContext = still) {
            val nav = Nav(Place(Tab.DASH, detail = "chatbot", detailTab = "cfg"))
            runOnUiThread {
                activity!!.setContent {
                    LlmonTheme(false) {
                        CompositionLocalProvider(LocalOps provides ops2) {
                            App(liveState2, nav) {}
                        }
                    }
                }
            }
            waitForIdle()
            val fetchesBeforeRollback = fetches2

            onRoot().performTouchInput { swipeUp(); swipeUp() }
            waitForIdle()
            onNodeWithTag("cfg.rev.1.rollback", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithText("确认回退", useUnmergedTree = true).performClick()
            waitForIdle()
            onNodeWithTag("manual.edit.dialog", useUnmergedTree = true).assertExists()
            assertTrue("差异确认框打开时 nav.sheetOpen 应为 true", nav.sheetOpen)

            // 差异弹窗期间后台轮询推来新修订：暂停自动刷新，确认覆盖仍透传冻结的 rev-2
            runOnIdle {
                val m = liveState2.machine!!
                liveState2 = liveState2.copy(
                    machines = listOf(m.copy(instances = m.instances.map { it.copy(revisionId = "rev-99") })),
                )
            }
            waitForIdle()
            assertEquals("manual_edit 弹窗期间应暂停自动刷新", fetchesBeforeRollback, fetches2)

            onNodeWithTag("manual.edit.confirm", useUnmergedTree = true).performClick()
            waitForIdle()
            assertEquals(listOf("rev-2" to false, "rev-2" to true), capturedBaseRevs)
        }
    }

    @Test fun multiValueArgsPreserveCommaJsonAndEditPerItem() {
        val jsonItem = """{"a":1,"b":2}"""
        val ops = FakeOpsGateway()
        ops.configReply = {
            Reply.Ok(
                InstanceConfigDoc(
                    baseRevisionId = "rev-2",
                    config = InstanceConfig(
                        name = "chatbot",
                        frameworkVersionId = "fw-llama",
                        modelPath = "/srv/models/qwen3-8b.gguf",
                        listenHost = "100.64.0.10",
                        listenPort = 8080,
                        args = listOf(
                            ArgEntry("--override-kv", values = listOf(jsonItem, "k=v")),
                            ArgEntry("--secret-tokens", values = listOf("tok-1")),
                        ),
                    ),
                ),
            )
        }
        val patchedConfigs = mutableListOf<InstanceConfig>()
        ops.patchHandler = { id, doc, _, _ ->
            patchedConfigs += doc.config
            Reply.Ok(sampleWireItem(id, revId = "rev-3"))
        }

        render(makeState(), Place(Tab.DASH, detail = "chatbot", detailTab = "cfg"), ops) { nav, _ ->
            // 含逗号 JSON 多值参数加载不应误判 dirty
            assertFalse("加载含逗号多值参数不得误标 dirty", nav.dirty)

            // 敏感多值参数项应启用 Password 遮蔽
            val secretItem = onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("cfg.arg.1.val.0")), useUnmergedTree = true)
            secretItem.assert(SemanticsMatcher.keyIsDefined(SemanticsProperties.Password))

            // 仅改端口不碰多值行 -> 原样保留含逗号 JSON 元素
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("cfg.port")), useUnmergedTree = true)
                .performScrollTo()
                .performTextReplacement("18081")
            waitForIdle()
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals(
                listOf(jsonItem, "k=v"),
                patchedConfigs.last().args.first { it.flag == "--override-kv" }.values,
            )

            // 逐项编辑：删除第 1 项 ("k=v")，再追加含逗号的新 JSON 项，绝不做逗号拆分
            clickInForm("cfg.arg.0.val.1.del")
            waitForIdle()
            clickInForm("cfg.arg.0.add_val")
            waitForIdle()
            val addedItem = """{"x":3,"y":4}"""
            onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("cfg.arg.0.val.1")), useUnmergedTree = true)
                .performScrollTo()
                .performTextInput(addedItem)
            waitForIdle()
            onNodeWithTag("dock.save.0", useUnmergedTree = true).assertIsDisplayed().performClick()
            waitForIdle()
            assertEquals(
                listOf(jsonItem, addedItem),
                patchedConfigs.last().args.first { it.flag == "--override-kv" }.values,
            )
        }
    }

    @Test fun lostBindingActionsAskBeforeDiscardingConfig() {
        var state by mutableStateOf(makeState())
        val page = Place(detail = "chatbot", detailTab = "cfg")
        render(state, page, FakeOpsGateway(), { state }) { nav, sent ->
            val port = onNodeWithTag("cfg.port.input", true)
            port.performTextReplacement("18234")
            for ((trouble, label) in listOf(Trouble.KEY to "更换管理密钥", Trouble.OTHER_MACHINE to "绑定另一台")) {
                runOnIdle { state = state.copy(machines = listOf(state.machine!!.copy(trouble = trouble))) }
                onNodeWithText(label).performScrollTo().performClick()
                onNodeWithText("放弃改动").assertIsDisplayed()
                onNodeWithText("继续编辑").performClick()
                port.assertTextContains("18234")
                assertEquals(page, nav.place)
                assertTrue(nav.dirty)
                assertTrue(sent.none { it is Action.StartBinding })
            }
            onNodeWithText("绑定另一台").performClick()
            onNodeWithText("放弃改动").performClick()
            runOnIdle { assertEquals(Action.StartBinding(BindStep.HOME), sent.last()) }
        }
    }

    @Test fun offlineCommandCanFoldAndReopenOnlyIfCached() {
        for (cached in listOf(true, false)) {
            val ops = FakeOpsGateway()
            if (!cached) ops.commandReply = { Reply.Err(Failure.Timeout) }
            var state by mutableStateOf(makeState())
            render(state, Place(detail = "chatbot", detailTab = "cfg"), ops, { state }) { _, _ ->
                if (cached) clickInForm("cfg.preview")
                runOnIdle { state = state.copy(machines = listOf(state.machine!!.copy(staleSince = 1L))) }
                if (cached) {
                    onNodeWithTag("cfg.cmd", true).assertExists()
                    clickInForm("cfg.preview")
                    onNodeWithTag("cfg.cmd", true).assertDoesNotExist()
                    clickInForm("cfg.preview")
                    onNodeWithTag("cfg.cmd", true).assertExists()
                    assertEquals(1, ops.calls.count { it == "previewInstance" })
                } else onNodeWithTag("cfg.preview", true).assertIsNotEnabled()
            }
        }
    }

    @Test fun cancellingRenameDoesNotDropUnsavedConfig() {
        render(makeState(), Place(detail = "chatbot", detailTab = "cfg"), FakeOpsGateway()) { nav, _ ->
            onNodeWithTag("cfg.port.input", true).performTextReplacement("18092")
            onNodeWithTag("rename", true).performScrollTo().performClick()
            waitForIdle()
            assertTrue(nav.dirty)
            onNodeWithText("取消").performScrollTo().performClick()
            waitForIdle()
            assertTrue(nav.dirty)
            assertFalse(nav.editing)
            onNodeWithTag("rename", true).performClick()
            onNodeWithContentDescription("显示名称").performTextReplacement("新名称")
            runOnIdle { nav.back() }
            onNodeWithText("放弃改动").performClick()
            waitForIdle()
            assertFalse(nav.editing)
            assertTrue(nav.dirty)
            runOnIdle { nav.back() }
            onNodeWithText("继续编辑").performClick()
            onNodeWithTag("cfg.port.input", true).assertTextContains("18092")
            clickInForm("cfg.delete")
            onNodeWithText("确认删除").performClick()
            waitForIdle()
            assertNull(nav.place.detail)
            assertFalse(nav.dirty)
        }
    }

    @Test fun inlineRenameLocksControlsAndIgnoresReplyForEarlierEdit() {
        val ops = FakeOpsGateway()
        val gate = CompletableDeferred<Reply<Wire.Item>>()
        ops.setDisplayNameHandler = { _, _ -> gate.await() }
        render(makeState(), Place(detail = "chatbot"), ops) { nav, _ ->
            onNodeWithTag("rename", true).performClick()
            val input = onNodeWithContentDescription("显示名称", useUnmergedTree = true)
            input.performTextReplacement("新名称")
            onNodeWithText("保存").performClick()
            input.assertIsNotEnabled()
            onNodeWithText("保存").assertIsNotEnabled()
            onNodeWithText("取消").assertIsNotEnabled()
            runOnIdle { nav.back() }
            onNodeWithText("放弃改动").performClick()
            onNodeWithTag("rename", true).performClick()
            gate.complete(Reply.Ok(sampleWireItem()))
            input.assertIsEnabled().assertTextContains("chatbot")
            assertTrue(nav.editing)
        }
    }

    @Test fun editingDuringCommandReadStillLoadsChoicesAndRevisions() {
        val ops = FakeOpsGateway()
        val command = CompletableDeferred<Reply<String>>()
        ops.commandReply = { command.await() }
        render(makeState(), Place(detail = "chatbot", detailTab = "cfg"), ops) { nav, _ ->
            val port = onNodeWithTag("cfg.port.input", true)
            port.performTextReplacement("18123")
            command.complete(Reply.Ok("old command"))
            onNodeWithTag("cfg.rev.1", true).assertExists()
            onNodeWithTag("cfg.fw", true).performScrollTo().performClick()
            onNodeWithText("Strata 0.2.41").assertExists()
            onNodeWithTag("cfg.model_path", true).performScrollTo().performClick()
            onNodeWithText("qwen3-8b.gguf").assertExists()
            port.assertTextContains("18123")
            assertTrue(nav.dirty)
        }
    }

    @Test fun differentRevisionOnReloadDoesNotStartAnotherWritersConfig() {
        val ops = FakeOpsGateway()
        ops.patchHandler = { id, doc, _, _ ->
            ops.configReply = { Reply.Ok(doc.copy(baseRevisionId = "rev-4")) }
            Reply.Ok(sampleWireItem(id, revId = "rev-3"))
        }
        render(makeState(), Place(detail = "chatbot", detailTab = "cfg"), ops) { nav, sent ->
            onNodeWithTag("cfg.port.input", true).performTextReplacement("18234")
            onNodeWithTag("dock.save.1", true).performClick()
            runOnIdle {
                assertFalse(nav.dirty)
                assertTrue(sent.none { it is Action.Request })
                assertEquals(SavedRevisionChanged("chatbot"), sent.last())
            }
        }
    }

    @Test fun configSaveLocksDraftAndUsesLatestRunState() = runAndroidComposeUiTest<MainActivity>(effectContext = still) {
        val ops = FakeOpsGateway()
        val gate = CompletableDeferred<Reply<Wire.Item>>()
        ops.patchHandler = { _, _, _, _ -> gate.await() }
        var state by mutableStateOf(makeState())
        val nav = Nav(Place(detail = "chatbot", detailTab = "cfg"))
        val sent = mutableListOf<Action>()
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) { CompositionLocalProvider(LocalOps provides ops) { App(state, nav) { sent += it } } }
            }
        }
        onNodeWithTag("cfg.arg.add", true).performScrollTo().performClick()
        onNodeWithTag("cfg.port.input", true).performTextReplacement("18234")
        onNodeWithTag("dock.save.1", true).performClick()
        for (tag in listOf("host", "arg.new_flag", "arg.new_val")) {
            onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.EditableText) and hasAnyAncestor(hasTestTag("cfg.$tag")), true).assertIsNotEnabled()
        }
        for (tag in listOf("port.input", "autostart", "arg.add", "arg.0.input", "arg.0.del", "arg.1.rewrite")) {
            onNodeWithTag("cfg.$tag", true).assertIsNotEnabled()
        }
        for (tag in listOf("dock.drop", "dock.save.0", "dock.save.1")) onNodeWithTag(tag, true).assertIsNotEnabled()
        onNodeWithTag("cfg.fw", true).performScrollTo().performClick()
        onNodeWithText("Strata 0.2.41").assertIsNotEnabled()
        onNodeWithTag("cfg.model_path", true).performScrollTo().performClick()
        onNodeWithText("qwen3-8b.gguf").assertIsNotEnabled()
        onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.EditableText) and
            hasAnyAncestor(hasTestTag("cfg.model_path.edit")), true).assertIsNotEnabled()
        runOnIdle { state = makeState { it.copy(state = RunState.STOPPED) } }
        waitForIdle()
        ops.configReply = { Reply.Ok(InstanceConfigDoc("rev-3", InstanceConfig(name = "chatbot", listenPort = 18234))) }
        gate.complete(Reply.Ok(sampleWireItem(revId = "rev-3")))
        waitForIdle()
        assertEquals(listOf(Action.Request("chatbot", Op.START, revisionId = "rev-3")), sent.filterIsInstance<Action.Request>())
        assertFalse(nav.dirty)
        onNodeWithTag("cfg.port.input", true).assertIsEnabled()
    }

    @Test fun predictiveReturnFromTasksActivatesDetailConfig() = runAndroidComposeUiTest<MainActivity>(
        effectContext = object : MotionDurationScale { override val scaleFactor = 1f },
    ) {
        val state = makeState()
        val ops = FakeOpsGateway()
        val nav = Nav(Place(detail = "chatbot", detailTab = "cfg"))
        runOnUiThread {
            activity!!.setContent {
                LlmonTheme(false) { CompositionLocalProvider(LocalOps provides ops) { App(state, nav) {} } }
            }
        }
        mainClock.autoAdvance = false
        mainClock.advanceTimeBy(512)
        onNodeWithTag("cfg.port.input", true).assertExists()
        runOnUiThread { nav.openSub(Sub.Tasks) }
        mainClock.advanceTimeBy(512)
        runOnUiThread { nav.drag(.5f) }
        mainClock.advanceTimeBy(80)
        waitForIdle()
        assertTrue(nav.dragging)
        onNodeWithTag("rename", true).assertExists()
        assertEquals(1, ops.calls.count { it == "instanceConfig" })
        runOnUiThread { nav.back() }
        mainClock.advanceTimeBy(512)
        waitForIdle()
        assertEquals(2, ops.calls.count { it == "instanceConfig" })
        onNodeWithTag("cfg.port.input", true).performTextReplacement("18092")
        mainClock.advanceTimeBy(400)
        onNodeWithTag("dock.save.0", true).performClick()
        mainClock.advanceTimeBy(400)
        waitForIdle()
        assertEquals(1, ops.calls.count { it == "patchInstanceConfig" })
        assertFalse(nav.dirty)
        onNodeWithTag("rename", true).performScrollTo().performClick()
        mainClock.advanceTimeBy(400)
        onNodeWithContentDescription("显示名称").performTextReplacement("新名称")
        mainClock.advanceTimeByFrame()
        onNodeWithText("保存").performClick()
        mainClock.advanceTimeBy(400)
        waitForIdle()
        assertEquals(1, ops.calls.count { it == "setDisplayName" })
    }
}
