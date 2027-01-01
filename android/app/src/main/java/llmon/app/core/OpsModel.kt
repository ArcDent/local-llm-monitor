package llmon.app.core

import kotlinx.serialization.Serializable

@Serializable
data class ArgEntry(val flag: String, val value: String = "", val values: List<String>? = null) {
    override fun toString() = "ArgEntry"
}

// 与 internal/auth/redact.go 对齐，计数和分词类 token 参数不是凭证。
private val sensitiveArgNamePattern =
    Regex("""[\w.-]*(?:api[ -]?key|password|secret|(?:auth|access)-?token|bearer)[\w.-]*|[\w.-]*token|hft""")
private val nonSensitiveTokenFlags = setOf(
    "bucket-time-to-first-token", "tail-role-token", "stream-token", "turn-token",
    "kt-max-deferred-experts-per-token",
)

fun isSensitiveArgName(raw: String): Boolean {
    val flag = raw.trim()
    val name = flag.trimStart('-').lowercase().replace('_', '-')
    return !(flag.startsWith("--") && name in nonSensitiveTokenFlags) && sensitiveArgNamePattern.matches(name)
}

@Serializable
data class EnvPair(val key: String, val value: String) {
    override fun toString() = "EnvPair"
}

@Serializable
data class RestartPolicy(val restartSec: Int = 0, val startLimitIntervalSec: Int = 0, val startLimitBurst: Int = 0,
                         val timeoutStopSec: Int = 0, val healthTimeoutSec: Int = 0, val umask: String = "")

@Serializable
data class InstanceConfig(
    val name: String = "", val frameworkVersionId: String = "", val modelPath: String = "",
    val companionPaths: List<String> = emptyList(), val listenHost: String = "127.0.0.1", val listenPort: Int = 0,
    val apiKeyFile: String = "", val args: List<ArgEntry> = emptyList(), val env: List<EnvPair> = emptyList(),
    val workingDir: String = "", val restartPolicy: RestartPolicy = RestartPolicy(), val autostart: Boolean = false,
    val startOrder: Int = 0, val description: String = "", val documentation: List<String> = emptyList(),
) {
    override fun toString() = "InstanceConfig($name)"
}

@Serializable
data class InstanceConfigDoc(val baseRevisionId: String, val config: InstanceConfig, val lastHealthyRevisionId: String = "")

@Serializable
data class InstanceRevision(val id: String, val number: Int, val summary: String, val createdAt: Long, val startedOk: Boolean,
                            val config: InstanceConfig)

@Serializable
data class AutostartItem(val instance: String, val baseRevisionId: String, val autostart: Boolean, val startOrder: Int)

@Serializable
data class ResourceUsage(val vramTotalBytes: Long, val ramTotalBytes: Long)

@Serializable
data class Eviction(val summary: String, val canFitAfter: Boolean, val instances: List<Candidate>) {
    @Serializable
    data class Candidate(val instanceId: String, val name: String, val reclaimVramBytes: Long, val reclaimRamBytes: Long)
}

@Serializable
data class RecommendTier(
    val id: String, val label: String, val available: Boolean, val fit: Boolean, val usage: ResourceUsage,
    val contextLength: Int, val concurrency: Int, val args: List<ArgEntry>, val env: List<EnvPair>,
    val unavailableReason: String = "", val budgetIncomplete: Boolean = false, val confidence: String = "",
    val warnings: List<String> = emptyList(), val eviction: Eviction? = null,
)

@Serializable
data class RecommendResult(val eligible: Boolean, val tiers: List<RecommendTier>, val ineligibleReason: String = "",
                           val snapshotStale: Boolean = false, val warnings: List<String> = emptyList())

@Serializable
data class EstimateResult(val fit: Boolean, val usage: ResourceUsage, val budgetIncomplete: Boolean = false,
                          val snapshotStale: Boolean = false, val confidence: String = "",
                          val warnings: List<String> = emptyList(), val eviction: Eviction? = null)

@Serializable
data class ForwardModel(val modelId: String, val instanceId: String, val instanceName: String, val state: String)

@Serializable
data class ForwardInfo(val enabled: Boolean, val listen: String, val suggestedListen: String = "", val active: Int? = null,
                       val state: String = "", val reason: String = "", val models: List<ForwardModel> = emptyList(),
                       val outdated: Boolean = false, val keyFile: String = "", val tlsCert: String = "", val tlsKey: String = "")

/** null 表示不改，空字符串表示清空路径。 */
@Serializable
data class ForwardPatch(val enabled: Boolean? = null, val listen: String? = null, val keyFile: String? = null,
                        val tlsCert: String? = null, val tlsKey: String? = null)

@JvmInline @Serializable
value class ModelDir(val path: String)

@Serializable
data class ModelDirsDoc(val dirs: List<ModelDir>, val revision: String)

@Serializable
data class ModelWeight(val path: String, val name: String, val format: String, val role: String, val sizeBytes: Long)

@Serializable
data class ModelScan(val models: List<ModelWeight>, val truncated: Boolean = false, val warnings: List<String> = emptyList())

@Serializable
data class StrataSpec(val id: String, val about: String = "", val downloadBytes: Long = 0, val recommended: Boolean = false,
                      val vision: Boolean = false, val verdict: String = "", val online: Boolean = false, val onlineReason: String = "",
                      val vramBytes: Long? = null, val ramBytes: Long? = null)

@Serializable
data class StrataFamily(val id: String, val title: String, val engineReady: Boolean, val engineBytes: Long,
                        val contexts: List<Int>, val defaultContext: Int, val models: List<StrataSpec>, val about: String = "")

@Serializable
data class StrataModel(val configPath: String, val name: String, val family: String, val model: String,
                       val title: String, val engine: String, val contextFlag: String, val engineReady: Boolean,
                       val filesMissing: Boolean, val preparedAt: Long)

@Serializable
data class StrataCatalog(val families: List<StrataFamily>, val prepared: List<StrataModel>)

@Serializable
data class StrataScan(val builds: List<Build>, val unsupported: List<Unsupported>, val problems: List<String>) {
    @Serializable
    data class Build(val family: String, val model: String, val title: String, val custom: Boolean, val ready: Boolean,
                     val downloadBytes: Long, val files: List<File>, val missing: List<File>)
    @Serializable
    data class File(val name: String, val bytes: Long, val role: String, val path: String = "", val verified: String = "")
    @Serializable
    data class Unsupported(val path: String, val arch: String, val reason: String)
}

@Serializable
data class StrataPreparation(val frameworkVersionId: String, val family: String, val model: String, val targetDir: String,
                             val mirror: String, val sourceDir: String = "", val label: String = "", val context: Int = 0,
                             val vision: Boolean = false)

@Serializable
data class FrameworkVersion(
    val id: String, val framework: String, val version: String, val state: String, val installKind: String = "",
    val problem: String = "", val binaryPath: String = "", val installRoot: String = "", val params: List<Param> = emptyList(),
    val addedFlags: List<String> = emptyList(), val removedFlags: List<String> = emptyList(),
) {
    @Serializable
    data class Param(val flag: String, val type: String, val editable: Boolean, val multiple: Boolean, val repeatable: Boolean,
                     val aliases: List<String> = emptyList(), val values: List<String> = emptyList(), val min: Double? = null,
                     val max: Double? = null, val description: String = "")
}

@Serializable
data class FrameworkRelease(val tag: String, val name: String, val installable: Boolean, val recommended: Boolean,
                            val unavailableReason: String = "", val prerelease: Boolean = false, val publishedAt: Long? = null,
                            val assets: List<Asset> = emptyList()) {
    @Serializable
    data class Asset(val id: Long, val name: String, val size: Long, val totalSize: Long, val backend: String,
                     val recommended: Boolean, val recommendReason: String, val installable: Boolean, val unavailableReason: String)
}

@Serializable
data class FrameworkReleases(val framework: String, val releases: List<FrameworkRelease>, val cached: Boolean,
                             val fetchedAt: Long, val indexPresets: List<Index>) {
    @Serializable
    data class Index(val id: String, val name: String)
}

@Serializable
data class InstalledFramework(val framework: String, val binaryPath: String = "", val installRoot: String = "",
                              val libPaths: List<String> = emptyList(), val installKind: String = "", val version: String = "")

@Serializable
data class FrameworkScan(val candidates: List<InstalledFramework>, val truncated: Boolean)

@Serializable
data class FrameworkDirDoc(val dir: String, val defaultDir: String)

@Serializable
data class TakeoverService(val unitName: String, val eligible: Boolean, val problem: String, val listen: String, val models: List<String>)

@Serializable
data class TakeoverPreview(val previewId: String, val expiresAt: Long, val config: InstanceConfig,
                           val differences: List<Difference>, val blockers: List<String>, val ignored: List<String>) {
    @Serializable
    data class Difference(val flag: String, val expected: String, val actual: String, val source: String) {
        override fun toString() = "Difference"
    }
}

@Serializable
data class BgTask(val id: String, val kind: String, val title: String, val state: String, val step: String = "",
                  val doneBytes: Long = 0, val totalBytes: Long = 0, val error: String = "", val createdAt: Long = 0,
                  val finishedAt: Long = 0) {
    val isActive get() = state == "queued" || state == "running" || state == "rolling_back"
    val isFailed get() = state == "failed"
}

@Serializable
data class GpuPref(val id: String, val monitored: Boolean, val note: String, val processFilter: String = "")

@Serializable
data class HostInfo(val cpuModel: String?, val cpuThreads: Int?, val memoryBytes: Long?, val gpus: List<Card>) {
    @Serializable
    data class Card(val index: Int, val name: String?, val driverVersion: String?, val totalVramBytes: Long?, val usedVramBytes: Long?)
}

@Serializable
data class TakenModelId(val modelId: String, val instanceId: String, val instanceName: String)

data class ApiConflict(val code: String, val message: String, val diff: String = "", val taken: List<TakenModelId> = emptyList(),
                       val currentRevisionId: String = "", val previousFreeVramBytes: Long? = null,
                       val currentFreeVramBytes: Long? = null, val reason: String = "") {
    override fun toString() = "ApiConflict($code)"
}

data class OpsSnapshot(
    val loading: Boolean = false, val error: String = "", val conflict: ApiConflict? = null,
    val configs: Map<String, InstanceConfigDoc> = emptyMap(), val revisions: Map<String, List<InstanceRevision>> = emptyMap(),
    val commands: Map<String, String> = emptyMap(), val forward: ForwardInfo? = null, val tasks: List<BgTask> = emptyList(),
    val modelDirs: ModelDirsDoc? = null, val models: ModelScan? = null, val strata: StrataCatalog? = null,
    val frameworks: List<FrameworkVersion> = emptyList(), val frameworkDetail: FrameworkVersion? = null,
    val installed: FrameworkScan? = null, val releases: FrameworkReleases? = null, val frameworkDir: FrameworkDirDoc? = null,
    val services: List<TakeoverService> = emptyList(), val takeover: TakeoverPreview? = null,
    val host: HostInfo? = null, val gpuSettings: List<GpuPref> = emptyList(),
) {
    override fun toString() = "OpsSnapshot(loading=$loading)"
}
