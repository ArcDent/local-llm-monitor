package llmon.app.net

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import llmon.app.core.*
import llmon.app.core.Address
import okhttp3.*
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test

internal fun stubApi(respond: (Request) -> Pair<Int, String>): MachineApi {
    val client = OkHttpClient.Builder().addInterceptor { chain ->
        val req = chain.request()
        val (status, text) = respond(req)
        Response.Builder().code(status).message("test").request(req).protocol(Protocol.HTTP_1_1)
            .body(text.toResponseBody(jsonType)).build()
    }.build()
    return MachineApi(client, Address.Domain("example.org"), "m", true)
}

class OpsApiTest {
    private lateinit var request: Request
    private var response = 200 to "{}"
    private val api = stubApi { request = it; response }
    private val body get() = Json.parseToJsonElement(Buffer().also { request.body!!.writeTo(it) }.readUtf8()).jsonObject
    private fun path(method: String, path: String) {
        assertEquals(method, request.method)
        assertEquals("/api/v1/$path", request.url.encodedPath)
    }
    private fun <T> Reply<T>.ok(): T = (this as Reply.Ok).value

    @Test fun rangeQueriesAcceptedAndNoContent() = runBlocking {
        api.range().ok()
        assertEquals("range=15m&max_points=90", request.url.query)
        api.range(MetricRange.H1).ok()
        assertEquals("range=1h&max_points=120", request.url.query)
        api.range(MetricRange.H24).ok()
        assertEquals("range=24h&max_points=144", request.url.query)
        response = 202 to """{"id":"download:1","kind":"download","state":"queued","title":"框架版本","total_bytes":5432101234}"""
        val task = api.downloadFramework("llama.cpp", "b1", assetId = 4321098765).ok()
        path("POST", "frameworks/downloads")
        assertEquals(4321098765L, body.getValue("asset_id").jsonPrimitive.long)
        assertTrue(task.isActive)
        assertEquals(5432101234L, task.totalBytes)
        response = 204 to ""
        assertEquals(Unit, api.deleteInstance("a/b", "rev +1").ok())
        path("DELETE", "instances/a%2Fb")
        assertEquals("rev +1", request.url.queryParameter("base_revision_id"))
        assertEquals(Unit, api.deleteFramework("fw").ok())
    }

    @Test fun revisionAndModelIdsKeepExplicitEmptyValues() = runBlocking {
        response = 200 to """{"base_revision_id":"r1","config":{"name":"A","framework_version_id":"v",
            "model_path":"a.gguf","args":[{"flag":"--x","values":["a","b"]}],"env":[{"key":"TOKEN","value":"[已隐藏]"}],
            "restart_policy":{"health_timeout_sec":60},"autostart":true}}"""
        val doc = api.instanceConfig("a").ok()
        assertEquals("", doc.lastHealthyRevisionId)
        assertEquals(60, doc.config.restartPolicy.healthTimeoutSec)
        assertEquals(listOf("a", "b"), doc.config.args.single().values)
        response = 200 to """{"id":"a","state":"running"}"""
        api.patchInstanceConfig("a", doc.copy(config = doc.config.copy(autostart = false, env = emptyList())), overwriteManualEdit = true).ok()
        path("PATCH", "instances/a/config")
        assertEquals("r1", body.getValue("base_revision_id").jsonPrimitive.content)
        assertTrue(body.getValue("overwrite_manual_edit").jsonPrimitive.boolean)
        val config = body.getValue("config").jsonObject
        assertFalse(config.getValue("autostart").jsonPrimitive.boolean)
        assertEquals("[]", config.getValue("env").toString())
        assertFalse(config.toString().contains(":null"))
        assertTrue(api.createInstance(doc.config) is Reply.Err)
        path("PATCH", "instances/a/config")
        response = 200 to """{"model_ids":["ABC"]}"""
        assertEquals(listOf("ABC"), api.setModelIds("a", listOf("ABC"), emptyList(), mapOf("ABC" to "b")).ok())
        path("PUT", "instances/a/model-ids")
        assertEquals("[]", body.getValue("base_model_ids").toString())
        assertEquals("b", body.getValue("move").jsonObject.getValue("ABC").jsonPrimitive.content)
    }

    @Test fun previewAndEstimateOmitCredentialsButCreationSendsRealValues() = runBlocking {
        val flags = listOf("--bucket-time-to-first-token", "--tail-role-token", "--stream-token", "--turn-token",
            "--kt-max-deferred-experts-per-token", "--max-tokens", "--tokenizer")
        val config = InstanceConfig(name = "demo", args = flags.map { ArgEntry(it, "1") } + listOf(
            ArgEntry("--api_key", values = listOf("synthetic-first", "synthetic-second")),
            ArgEntry("--hf-token", "synthetic-token"), ArgEntry("-hft", "synthetic-hft"),
            ArgEntry("--auth-token-file", "synthetic-path")),
            env = listOf(EnvPair("MAX_TOKENS", "100"), EnvPair("HTTP_PROXY", "proxy.invalid:8080"),
                EnvPair("DB_PASSWORD", "synthetic-password"), EnvPair("SECRET_KEY", "synthetic-secret"),
                EnvPair("MY_BEARER_KEY", "synthetic-bearer"), EnvPair("STREAM_TOKEN", "synthetic-stream"),
                EnvPair("http_proxy", "user:synthetic-pass@proxy.invalid"), EnvPair("HTTPS_PROXY", "https://synthetic@proxy.invalid"),
                EnvPair("ALL_PROXY", "synthetic@proxy.invalid")))
        val masked = config.copy(args = config.args + ArgEntry("--x", values = listOf("a", "[已隐藏]")))
        fun checkFiltered(sent: JsonObject) {
            assertEquals(flags, sent.getValue("args").jsonArray.map { it.jsonObject.getValue("flag").jsonPrimitive.content })
            assertEquals(listOf("MAX_TOKENS", "HTTP_PROXY"), sent.getValue("env").jsonArray.map { it.jsonObject.getValue("key").jsonPrimitive.content })
            assertFalse(sent.toString().contains("synthetic"))
            assertFalse(sent.toString().contains("[已隐藏]"))
        }
        response = 200 to """{"command":"demo"}"""
        api.previewInstance(masked).ok()
        checkFiltered(body.getValue("config").jsonObject)
        response = 200 to """{"fit":true,"usage":{"vram_total_bytes":1,"ram_total_bytes":2}}"""
        api.estimateModel(masked).ok()
        checkFiltered(body)
        assertTrue(api.createInstance(masked) is Reply.Err)
        path("POST", "models/estimate")
        response = 200 to """{"id":"a"}"""
        api.createInstance(config).ok()
        path("POST", "instances")
        val created = body.getValue("config").jsonObject
        assertEquals(config.args, Json.decodeFromJsonElement<List<ArgEntry>>(created.getValue("args")))
        assertEquals(config.env, Json.decodeFromJsonElement<List<EnvPair>>(created.getValue("env")))
    }

    @Test fun partialForwardAndLegacyFields() = runBlocking {
        response = 200 to """{"enabled":true,"listen":":8888","active":null,"models":[]}"""
        val old = api.forward().ok()
        assertFalse(old.outdated)
        assertNull(old.active)
        assertEquals("", old.keyFile + old.tlsCert + old.tlsKey)
        api.updateForward(ForwardPatch(enabled = false, tlsKey = "")).ok()
        path("PUT", "forward")
        assertEquals(Json.parseToJsonElement("""{"enabled":false,"tls_key":""}"""), body)
        response = 200 to """{"enabled":true,"listen":":8888","outdated":true,"key_file":"k","tls_cert":"c","tls_key":"t"}"""
        val full = api.forward().ok()
        assertTrue(full.outdated)
        assertEquals("kct", full.keyFile + full.tlsCert + full.tlsKey)
    }

    @Test fun modelDirectoriesEstimatesAndPreparation() = runBlocking {
        response = 200 to """{"dirs":["/models"],"revision":"r2"}"""
        val dirs = api.setModelDirs(listOf(ModelDir("/models")), "r1").ok()
        assertEquals("/models", dirs.dirs.single().path)
        assertEquals("r1", body.getValue("base_revision").jsonPrimitive.content)
        assertEquals("/models", body.getValue("dirs").jsonArray.single().jsonPrimitive.content)
        val config = InstanceConfig(frameworkVersionId = "v", modelPath = "path", env = listOf(EnvPair("TOKEN", "[已隐藏]")))
        response = 200 to """{"eligible":true,"tiers":[]}"""
        api.recommendModel(config).ok()
        assertEquals(setOf("framework_version_id", "model_path", "companion_paths", "working_dir"), body.keys)
        response = 200 to """{"fit":false,"usage":{"vram_total_bytes":9000000000,"ram_total_bytes":10}}"""
        assertEquals(9000000000L, api.estimateModel(config).ok().usage.vramTotalBytes)
        assertEquals("[]", body.getValue("env").toString())
        response = 202 to """{"id":"prepare:1","kind":"prepare","title":"A","state":"running"}"""
        api.prepareStrata(StrataPreparation("v", "f", "a", "/models", "hf-mirror")).ok()
        path("POST", "strata/prepare")
        assertEquals("hf-mirror", body.getValue("mirror").jsonPrimitive.content)
        assertEquals("v", body.getValue("framework_version_id").jsonPrimitive.content)
    }

    @Test fun frameworkParametersRegistrationAndReleaseQuery() = runBlocking {
        response = 200 to """{"id":"v","framework":"llama.cpp","version":"b1","state":"ready","params":[
            {"flag":"--host","type":"string","editable":false,"multiple":false,"repeatable":false,"min":null},
            {"flag":"--labels","type":"string","editable":true,"multiple":true,"repeatable":true}]}"""
        val version = api.frameworkDetail("v").ok()
        assertFalse(version.params.first().editable)
        assertTrue(version.params.last().multiple && version.params.last().repeatable)
        api.registerFramework(InstalledFramework("llama.cpp", "/bin/llama", version = "b1")).ok()
        assertEquals(setOf("framework", "binary_path", "install_root", "lib_paths"), body.keys)
        response = 200 to """{"framework":"vllm","cached":false,"fetched_at":12,"index_presets":[{"id":"tuna","name":"清华"}],
            "releases":[{"tag":"1","name":"A","installable":false,"recommended":false,"published_at":null}]}"""
        val releases = api.frameworkReleases("vllm", refresh = true).ok()
        assertEquals("framework=vllm&refresh=true", request.url.query)
        assertFalse(releases.releases.single().installable)
        assertEquals("tuna", releases.indexPresets.single().id)
    }

    @Test fun takeoverAndAutostartUseTheExpectedIdentifiers() = runBlocking {
        response = 200 to """{"preview_id":"p","expires_at":10,"config":{"name":"abc"},"ignored":["X"],"blockers":[],
            "differences":[{"flag":"--x","expected":"1","actual":"2","source":"A"}]}"""
        val preview = api.previewTakeover("abc.service").ok()
        assertEquals("abc.service", body.getValue("unit_name").jsonPrimitive.content)
        assertEquals("2", preview.differences.single().actual)
        response = 202 to """{"id":"takeover:1","kind":"takeover","state":"running","title":"abc.service"}"""
        val task = api.switchTakeover(preview.previewId, acceptDifferences = true).ok()
        assertEquals("p", body.getValue("preview_id").jsonPrimitive.content)
        assertTrue(body.getValue("accept_differences").jsonPrimitive.boolean)
        api.restoreTakeover(task.id).ok()
        assertEquals("takeover:1", body.getValue("task_id").jsonPrimitive.content)
        response = 200 to """{"instances":[]}"""
        api.setAutostartOrder(listOf(AutostartItem("i", "r", false, 1))).ok()
        assertEquals(Json.parseToJsonElement("""{"instance":"i","base_revision_id":"r","autostart":false,"start_order":1}"""),
            body.getValue("items").jsonArray.single())
    }

    @Test fun conflictDetailsSurviveExchange() = runBlocking {
        suspend fun conflict(code: String, details: String): ApiConflict {
            response = 409 to """{"code":"$code","error":"冲突","details":$details}"""
            val err = api.changePort("a") as Reply.Err
            assertEquals(Json.parseToJsonElement(details), err.details)
            assertFalse(err.toString().contains("差异"))
            return err.conflict()!!
        }
        assertEquals("差异", conflict("manual_edit", """{"diff":"差异"}""").diff)
        assertEquals(TakenModelId("m", "i", "n"), conflict("model_id_taken",
            """{"taken":[{"model_id":"m","instance_id":"i","instance_name":"n"}]}""").taken.single())
        assertEquals("r", conflict("revision_conflict", """{"current_revision_id":"r"}""").currentRevisionId)
        val memory = conflict("resource_changed", """{"previous_free_vram_bytes":100,"current_free_vram_bytes":5,"reason":"显存不足"}""")
        assertEquals(100L, memory.previousFreeVramBytes)
        assertEquals(5L, memory.currentFreeVramBytes)
        assertEquals("显存不足", memory.reason)
        for (code in listOf("busy", "port_in_use", "conflict")) assertEquals(code, conflict(code, "{}").code)
        assertNull(Reply.Err(Failure.Http(403, "forbidden")).conflict())
    }
}
