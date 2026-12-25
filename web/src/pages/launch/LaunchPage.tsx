import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import { labelOf } from '../../api/label';
import type {
  ArgEntry, CommandPreviewResponse, CreateInstanceRequest, EstimateResponse, FrameworkID, FrameworkProvider, FrameworkVersion, InstanceConfig, InstanceInfo,
  OOMDiagnosis, RecommendationResponse, RecommendationTier, RecommendationTierID, ResourceChangeDetail, RestartPolicy, ScannedModel, StrataJob, SuggestedParamDiff,
} from '../../api/types';
import { Disclosure, Fold } from '../../components/Disclosure';
import { HelpTip } from '../../components/HelpTip';
import { useUnsaved } from '../../components/leaveGuard';
import { ModalFrame } from '../../components/ModalFrame';
import { useNotice } from '../../components/Notice';
import { LaunchLink } from '../../components/Strands';
import { t } from '../../i18n';
import { idProblem, idsOf, isLoopback, ownerOf, reasonOf, takenOf, useForward } from '../entry/forward';
import { type Move, MoveDialog } from '../entry/MoveDialog';
import { useNarrow } from '../../motion/hooks';
import { argText, ArgTable, canonicalOf, checkArgs, EnvFields, PolicyFields, policySummary, sizeFlags, TextField, usePendingArg } from '../instances/ConfigFields';
import { EvictionNote } from '../instances/FailurePanel';
import {
  applySuggestedChangesToArgs, computeStartLimitIntervalSec, DEFAULT_FRAMEWORK_PROVIDERS, defaultRestartPolicy, formatBytes, formatSignedBytes, FRAMEWORK_ORDER,
  isKnownFrameworkID, isProtectedParamFlag, needsKeyLogWarning,
} from '../instances/frameworkMeta';
import { CreatedPanel } from './CreatedPanel';
import { EstimateFigure, roomText, tightest } from './EstimateFigure';
import { resolveFitBadge, useSnapshotStale } from './fit';
import { useLiveHost, useVerdict } from './liveHost';
import {
  baselineFromPerGpu, baselineFromRecommendation, buildConfigKey, buildKTWeightDirCandidates, cleanEnvEntries, configKeyFromInstanceConfig, defaultArgsForVersion,
  filterCompatibleArgs, findMaskedSecretField, formatKTDirOptionLabel, formatModelOptionLabel, MASKED_SECRET_VALUE, mergeProviders, restoreSubmittedSecrets, type SnapshotBaseline,
} from './launchDraft';
import { StrataPrepare } from './StrataPrepare';
import { StrataTasks } from './StrataTasks';
import { TierList } from './TierList';
import { isRunning, usable, useStrataJobs, useStrataModels } from './useStrata';

export interface LaunchPageProps {
  initialFramework?: string;
  initialVersionId?: string;
  /** 从模型目录带过来的权重路径。 */
  initialModelPath?: string;
  /** 照着哪个生产实例的配置再开一个。 */
  copyFrom?: string;
  /** 打开页面就展开准备 Strata 模型的面板。 */
  prepare?: boolean;
  onNavigate?: (path: string) => void;
}

type PolicyField = keyof RestartPolicy;

interface ResourceWarningState {
  draftKey: string;
  message: string;
  detail?: ResourceChangeDetail;
}

const RECOMMEND_DEBOUNCE_MS = 400;
const ESTIMATE_DEBOUNCE_MS = 300;
/** 读数一直在变时，三档推荐最快也要隔这么久才重跑一次。 */
const RECOMPUTE_GAP_MS = 15_000;
const POLL_BASE_MS = 2000;
const POLL_BACKOFF_MAX_MS = 15000;
const MANUAL = '\u0001manual';
/** 一档推荐带来的参数和环境变量，用来看重算以后有没有变。 */
const contentOf = (tier: RecommendationTier) => JSON.stringify([tier.args, tier.env]);
type FoldID = 'args' | 'access' | 'companion' | 'other';
type Switch = { framework: FrameworkID; versionId?: string; path?: string; dropped: string[] };

/** prepared 是准备好的 Strata 模型，选的是它的模型配置文件。 */
type Format = 'gguf' | 'hf' | 'prepared';
const FORMATS: Format[] = ['gguf', 'hf', 'prepared'];
const formatFor = (framework: string): Format => (framework === 'llama.cpp' ? 'gguf' : framework === 'strata' ? 'prepared' : 'hf');
/** 这个框架装不装得了这种格式的权重。 */
const loads = (framework: string, format: Format) => formatFor(framework) === format;
const formatOfPath = (path: string): Format => (/\.gguf$/i.test(path) ? 'gguf' : /\.json$/i.test(path) ? 'prepared' : 'hf');
const NEEDS = { gguf: 'needsGGUF', hf: 'needsHF', prepared: 'needsPrepared' } as const;
const MUST = { gguf: 'launchNeedsGGUF', hf: 'launchNeedsHF', prepared: 'launchNeedsPrepared' } as const;
const PATH_HINTS = { gguf: 'launchModelPathLlamaPlaceholder', hf: 'launchModelPathHFPlaceholder', prepared: 'launchModelPathPreparedPlaceholder' } as const;
const fileName = (path: string) => path.split('/').filter(Boolean).at(-1) ?? '';

function readQuerySelection(
  initialFramework?: string,
  initialVersionId?: string,
): { framework?: string; versionId?: string } {
  const params = new URLSearchParams(window.location.search);
  return {
    framework: initialFramework ?? params.get('framework') ?? undefined,
    versionId: initialVersionId ?? params.get('version') ?? undefined,
  };
}

export function LaunchPage({ initialFramework, initialVersionId, initialModelPath, copyFrom, prepare = false, onNavigate }: LaunchPageProps = {}) {
  const [providers, setProviders] = useState<FrameworkProvider[]>(DEFAULT_FRAMEWORK_PROVIDERS);
  const [frameworks, setFrameworks] = useState<FrameworkVersion[]>([]);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [metaError, setMetaError] = useState('');

  const [selectedFramework, setSelectedFramework] = useState<FrameworkID>(() => {
    const { framework } = readQuerySelection(initialFramework, initialVersionId);
    return isKnownFrameworkID(framework) ? framework : 'llama.cpp';
  });
  const [selectedVersionId, setSelectedVersionId] = useState<string>(
    () => readQuerySelection(initialFramework, initialVersionId).versionId ?? '',
  );

  // Protected base fields
  const [name, setName] = useState('');
  const [modelPath, setModelPath] = useState(initialModelPath ?? '');
  const [manualModel, setManualModel] = useState(false);
  const [llamaCompanionsText, setLlamaCompanionsText] = useState('');
  const [ktWeightPath, setKtWeightPath] = useState('');
  const [listenHost, setListenHost] = useState('127.0.0.1');
  const [listenPort, setListenPort] = useState(0);
  /** 直连地址默认由工具选端口，只在本机可用。 */
  const [autoPort, setAutoPort] = useState(true);
  /** 模型标识，null 表示跟着服务名走。 */
  const [modelID, setModelID] = useState<string | null>(null);
  /** 被占时先留空的那个标识，启动成功后可以换过来。 */
  const [wantedID, setWantedID] = useState('');
  const [move, setMove] = useState<Move | null>(null);
  const [moving, setMoving] = useState(false);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const forward = useForward(5000);
  const [apiKeyFile, setApiKeyFile] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [autostart, setAutostart] = useState(false);
  const [description, setDescription] = useState('');

  // Restart / timeout policy with per-field manual-edit tracking
  const [restartPolicy, setRestartPolicy] = useState<RestartPolicy>(() => {
    const { framework } = readQuerySelection(initialFramework, initialVersionId);
    return defaultRestartPolicy(isKnownFrameworkID(framework) ? framework : 'llama.cpp');
  });
  const editedPolicyFields = useRef(new Set<PolicyField>());

  // Args & Env
  const [args, setArgs] = useState<ArgEntry[]>([]);
  const [argError, setArgError] = useState('');
  const [envList, setEnvList] = useState<{ Key: string; Value: string }[]>([]);

  // Preview state
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewResult, setPreviewResult] = useState<CommandPreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState('');

  // Scanned local model directory weights
  const [scannedDirs, setScannedDirs] = useState<string[]>([]);
  const [scannedModels, setScannedModels] = useState<ScannedModel[]>([]);
  const [scanLoaded, setScanLoaded] = useState(false);
  const [scanFailed, setScanFailed] = useState(false);
  const [rescanning, setRescanning] = useState(false);

  // Recommendations & debounced live estimate
  const [recommendationState, setRecommendationState] = useState<{ inputKey: string; data: RecommendationResponse } | null>(null);
  const [recLoading, setRecLoading] = useState(false);
  const [recError, setRecError] = useState('');
  const [selectedTierId, setSelectedTierId] = useState<RecommendationTierID | null>(null);
  const [estimateState, setEstimateState] = useState<{ inputKey: string; draftKey: string; data: EstimateResponse } | null>(null);
  const [estimateBusy, setEstimateBusy] = useState(false);
  const [estimateError, setEstimateError] = useState('');
  const [draftEstimateActive, setDraftEstimateActive] = useState(false);
  const [snapshotBaseline, setSnapshotBaseline] = useState<SnapshotBaseline | null>(null);
  const [resourceWarning, setResourceWarning] = useState<ResourceWarningState | null>(null);

  // Submit & async launch lifecycle state
  const [writeAction, setWriteAction] = useState<'none' | 'submit' | 'save_retry' | 'reload'>('none');
  const [submitError, setSubmitError] = useState('');
  const [created, setCreated] = useState<InstanceInfo | null>(null);
  const [draftBaseRevisionId, setDraftBaseRevisionId] = useState<string | null>(null);
  const [revisionConflictBlocked, setRevisionConflictBlocked] = useState(false);
  const [createdConfigKey, setCreatedConfigKey] = useState<string | null>(null);
  const [oomBackfilledForCreated, setOomBackfilledForCreated] = useState(false);
  const [pollRestartNonce, setPollRestartNonce] = useState(0);
  const [statusOpBusy, setStatusOpBusy] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [oomDiagnosis, setOomDiagnosis] = useState<OOMDiagnosis | null>(null);
  const [oomApplied, setOomApplied] = useState(false);

  // 只跟界面有关的状态
  const [folds, setFolds] = useState<Partial<Record<FoldID, boolean>>>({});
  const [handEdited, setHandEdited] = useState(false);
  const [baseTier, setBaseTier] = useState<RecommendationTierID | null>(null);
  const [pulse, setPulse] = useState(0);
  const [touched, setTouched] = useState(false);
  const [switching, setSwitching] = useState<Switch | null>(null);
  const [copied, setCopied] = useState('');
  const [copyError, setCopyError] = useState('');
  const [preparing, setPreparing] = useState(prepare);
  const [strataError, setStrataError] = useState('');
  const { pending: pendingArg, dialog: pendingDialog, guard: guarded } = usePendingArg();
  const root = useRef<HTMLDivElement>(null), figure = useRef<HTMLDivElement>(null);
  const notice = useNotice();
  const narrow = useNarrow();
  const reveal = (id: FoldID) => setFolds(now => ({ ...now, [id]: true }));

  const submitting = writeAction === 'submit';
  const savingAndRetrying = writeAction === 'save_retry';
  const reloadingLatestConfig = writeAction === 'reload';
  const formBusy = submitting || savingAndRetrying || reloadingLatestConfig;
  const statusActionBusy = statusOpBusy || savingAndRetrying || reloadingLatestConfig;

  const mountedRef = useRef(true);
  const metaSeqRef = useRef(0);
  const scanSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const pollSeq = useRef(0);
  const writeActionSeqRef = useRef(0);
  const statusOpSeqRef = useRef(0);
  const createdIdRef = useRef('');
  /** 失败的那个生产实例，端口是不是自动分的。 */
  const assigned = useRef(true);
  const recommendSeqRef = useRef(0);
  const recommendTimerRef = useRef<number | undefined>(undefined);
  const estimateSeqRef = useRef(0);
  const estimateTimerRef = useRef<number | undefined>(undefined);
  const draftEstimateActiveRef = useRef(false);
  const snapshotBaselineRef = useRef<SnapshotBaseline | null>(null);
  /** 基线到哪一刻仍与实时读数相符。 */
  const baselineUntil = useRef(0);
  const resourceWarningRef = useRef<ResourceWarningState | null>(null);
  const autoRecommendedInputKeyRef = useRef<string | null>(null);
  const autoEstimatedDraftKeyRef = useRef<string | null>(null);
  const currentDraftKeyRef = useRef('');
  const appliedTierEnvKeysRef = useRef<string[]>([]);
  /** 采用那一刻的档位内容。 */
  const adoptedTier = useRef<{ id: RecommendationTierID; content: string } | null>(null);
  const userEditedArgsRef = useRef(false);
  draftEstimateActiveRef.current = draftEstimateActive;
  resourceWarningRef.current = resourceWarning;
  createdIdRef.current = created?.instance.ID ?? '';

  const updateSnapshotBaseline = useCallback((next: SnapshotBaseline | null) => {
    snapshotBaselineRef.current = next;
    setSnapshotBaseline(next);
  }, []);

  const updateResourceWarning = useCallback((next: ResourceWarningState | null) => {
    resourceWarningRef.current = next;
    setResourceWarning(next);
  }, []);

  const navigateTo = useCallback((path: string) => {
    if (onNavigate) {
      onNavigate(path);
    } else {
      window.history.pushState(null, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }, [onNavigate]);

  const applyFrameworkDefaults = useCallback((fwId: FrameworkID) => {
    const defaults = defaultRestartPolicy(fwId);
    setRestartPolicy(prev => {
      const edited = editedPolicyFields.current;
      const next: RestartPolicy = {
        HealthTimeoutSec: edited.has('HealthTimeoutSec') ? prev.HealthTimeoutSec : defaults.HealthTimeoutSec,
        TimeoutStopSec: edited.has('TimeoutStopSec') ? prev.TimeoutStopSec : defaults.TimeoutStopSec,
        RestartSec: edited.has('RestartSec') ? prev.RestartSec : defaults.RestartSec,
        StartLimitBurst: edited.has('StartLimitBurst') ? prev.StartLimitBurst : defaults.StartLimitBurst,
        StartLimitIntervalSec: prev.StartLimitIntervalSec,
        UMask: edited.has('UMask') ? prev.UMask : defaults.UMask,
      };
      if (!edited.has('StartLimitIntervalSec')) {
        next.StartLimitIntervalSec = computeStartLimitIntervalSec(next);
      }
      return next;
    });
  }, []);

  const invalidateInFlightEstimate = useCallback(() => {
    if (estimateTimerRef.current !== undefined) {
      window.clearTimeout(estimateTimerRef.current);
      estimateTimerRef.current = undefined;
    }
    estimateSeqRef.current++;
    autoEstimatedDraftKeyRef.current = null;
    setEstimateState(null);
    setEstimateError('');
    setEstimateBusy(false);
    updateSnapshotBaseline(null);
    setResourceWarning(null);
  }, [updateSnapshotBaseline]);

  const invalidateRecommendationsForInputChange = useCallback((opts?: { resetDraftEstimate?: boolean }) => {
    if (recommendTimerRef.current !== undefined) {
      window.clearTimeout(recommendTimerRef.current);
      recommendTimerRef.current = undefined;
    }
    if (estimateTimerRef.current !== undefined) {
      window.clearTimeout(estimateTimerRef.current);
      estimateTimerRef.current = undefined;
    }
    recommendSeqRef.current++;
    estimateSeqRef.current++;
    autoRecommendedInputKeyRef.current = null;
    autoEstimatedDraftKeyRef.current = null;
    if (opts?.resetDraftEstimate) {
      draftEstimateActiveRef.current = false;
      setDraftEstimateActive(false);
    }
    setRecommendationState(null);
    setRecError('');
    setRecLoading(false);
    setSelectedTierId(null);
    setBaseTier(null);
    setEstimateState(null);
    setEstimateError('');
    setEstimateBusy(false);
    updateSnapshotBaseline(null);
    setResourceWarning(null);
  }, [updateSnapshotBaseline]);

  const loadMetadata = useCallback(async () => {
    const seq = ++metaSeqRef.current;
    setLoadingMeta(true);
    setMetaError('');
    try {
      const [provRes, fwRes] = await Promise.all([
        api.frameworkProviders().catch(() => ({ providers: DEFAULT_FRAMEWORK_PROVIDERS })),
        api.frameworks(),
      ]);
      if (!mountedRef.current || seq !== metaSeqRef.current) return;
      const mergedProviders = mergeProviders(provRes.providers);
      const list = fwRes.frameworks ?? [];
      setProviders(mergedProviders);
      setFrameworks(list);

      const readyList = list.filter(fw => fw.probe_status === 'ready');
      const query = readQuerySelection(initialFramework, initialVersionId);

      let chosenFw: FrameworkID = 'llama.cpp';
      let chosenVer = '';

      const byId = query.versionId ? readyList.find(fw => fw.id === query.versionId) : undefined;
      if (byId && isKnownFrameworkID(byId.framework)) {
        chosenFw = byId.framework;
        chosenVer = byId.id;
      } else if (isKnownFrameworkID(query.framework)) {
        chosenFw = query.framework;
        chosenVer = readyList.find(fw => fw.framework === chosenFw)?.id ?? '';
      } else {
        const format = formatOfPath(initialModelPath ?? '');
        const usable = mergedProviders.filter(p => readyList.some(fw => fw.framework === p.id));
        const firstReadyProvider = (initialModelPath && usable.find(p => loads(p.id, format))) || usable[0];
        if (firstReadyProvider && isKnownFrameworkID(firstReadyProvider.id)) {
          chosenFw = firstReadyProvider.id;
          chosenVer = readyList.find(fw => fw.framework === chosenFw)?.id ?? '';
        }
      }

      const chosenVersionObj = readyList.find(fw => fw.id === chosenVer);
      setSelectedFramework(chosenFw);
      setSelectedVersionId(chosenVer);
      applyFrameworkDefaults(chosenFw);
      if (!userEditedArgsRef.current) {
        setArgs(defaultArgsForVersion(chosenVersionObj));
      } else {
        setArgs(prev => filterCompatibleArgs(prev, chosenVersionObj, false));
      }
    } catch (err) {
      if (!mountedRef.current || seq !== metaSeqRef.current) return;
      setMetaError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      if (mountedRef.current && seq === metaSeqRef.current) {
        setLoadingMeta(false);
      }
    }
  }, [initialFramework, initialVersionId, initialModelPath, applyFrameworkDefaults]);

  const loadScannedModels = useCallback(async (manual = false) => {
    const seq = ++scanSeqRef.current;
    if (manual) setRescanning(true);
    try {
      const res = await api.scanModels();
      if (!mountedRef.current || seq !== scanSeqRef.current) return;
      setScannedDirs(Array.isArray(res.dirs) ? res.dirs : []);
      setScannedModels(Array.isArray(res.models) ? res.models : []);
      setScanFailed(false);
      setScanLoaded(true);
    } catch {
      if (!mountedRef.current || seq !== scanSeqRef.current) return;
      // Silent fallback so manual path input is never blocked when scanning is unavailable.
      setScanFailed(true);
      setScanLoaded(true);
    } finally {
      if (mountedRef.current && seq === scanSeqRef.current) setRescanning(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadScannedModels(false);
    return () => {
      mountedRef.current = false;
      if (recommendTimerRef.current !== undefined) window.clearTimeout(recommendTimerRef.current);
      if (estimateTimerRef.current !== undefined) window.clearTimeout(estimateTimerRef.current);
    };
  }, [loadScannedModels]);

  const queryKey = `${initialFramework ?? ''}\0${initialVersionId ?? ''}`;
  const prevQueryKeyRef = useRef(queryKey);
  useEffect(() => {
    if (prevQueryKeyRef.current !== queryKey) {
      prevQueryKeyRef.current = queryKey;
      userEditedArgsRef.current = false;
      appliedTierEnvKeysRef.current = [];
      previewSeqRef.current++;
      writeActionSeqRef.current++;
      statusOpSeqRef.current++;
      setWriteAction('none');
      setStatusOpBusy(false);
      setArgs([]);
      setLlamaCompanionsText('');
      setKtWeightPath('');
      setArgError('');
      setHandEdited(false);
      setPreviewResult(null);
      setPreviewError('');
      setPreviewBusy(false);
      setSubmitError('');
      invalidateRecommendationsForInputChange({ resetDraftEstimate: true });
      if (isKnownFrameworkID(initialFramework)) {
        setSelectedFramework(initialFramework);
        applyFrameworkDefaults(initialFramework);
      }
      setSelectedVersionId(initialVersionId ?? '');
      void loadScannedModels(false);
    }
    void loadMetadata();
  }, [queryKey, initialFramework, initialVersionId, applyFrameworkDefaults, invalidateRecommendationsForInputChange, loadMetadata, loadScannedModels]);

  const readyByFramework = useMemo(() => {
    const map = new Map<string, FrameworkVersion[]>();
    for (const id of FRAMEWORK_ORDER) map.set(id, []);
    for (const fw of frameworks) {
      if (fw.probe_status !== 'ready') continue;
      const list = map.get(fw.framework) ?? [];
      list.push(fw);
      map.set(fw.framework, list);
    }
    return map;
  }, [frameworks]);

  const readyVersions = readyByFramework.get(selectedFramework) ?? [];
  const selectedVersion = readyVersions.find(fw => fw.id === selectedVersionId);

  const strata = selectedFramework === 'strata', strataVersionId = (strata ? selectedVersion : (readyByFramework.get('strata') ?? [])[0])?.id ?? '';
  const strataModels = useStrataModels(strataVersionId);
  const strataJobs = useStrataJobs(Boolean(strataVersionId), job => void takePrepared(job.config_path));

  const showKeyLogWarning = Boolean(apiKeyFile.trim()) && (
    needsKeyLogWarning(selectedFramework, selectedVersion) || Boolean(previewResult?.log_level_warning)
  );

  const companionPaths = useMemo((): string[] | null => {
    if (selectedFramework === 'llama.cpp') {
      const parsed = llamaCompanionsText.split('\n').map(s => s.trim()).filter(Boolean);
      return parsed.length ? parsed : null;
    }
    if (selectedFramework === 'ktransformers') {
      const trimmed = ktWeightPath.trim();
      return trimmed ? [trimmed] : null;
    }
    return null;
  }, [selectedFramework, llamaCompanionsText, ktWeightPath]);

  const companionPathsKey = useMemo(() => (companionPaths ?? []).join('\n'), [companionPaths]);
  const argsKey = useMemo(() => JSON.stringify(args), [args]);
  const cleanedEnv = useMemo(() => cleanEnvEntries(envList), [envList]);
  const envKey = useMemo(() => JSON.stringify(cleanedEnv), [cleanedEnv]);

  const mainModelCandidates = useMemo(() => {
    const onlyMain = scannedModels.filter(m => m.role === 'model');
    return onlyMain.length > 0 ? onlyMain : scannedModels;
  }, [scannedModels]);
  const preferredFormat = formatFor(selectedFramework);
  /** 下拉里的模型权重，当前框架能装的排在前面。 */
  const modelGroups = useMemo(() => {
    const all = [
      ...mainModelCandidates.map(m => ({ path: m.path, format: m.format as Format, label: formatModelOptionLabel(m), off: false })),
      ...strataModels.prepared.map(m => ({ path: m.config_path, format: 'prepared' as Format, label: [m.title, m.files_missing && t('strataFilesMissing')].filter(Boolean).join(' · '), off: m.files_missing })),
    ];
    return [preferredFormat, ...FORMATS.filter(format => format !== preferredFormat)].map(format => ({ format, models: all.filter(m => m.format === format) })).filter(group => group.models.length > 0);
  }, [mainModelCandidates, strataModels.prepared, preferredFormat]);
  const pickedPrepared = strataModels.prepared.find(m => m.config_path === modelPath.trim());
  const mmprojCandidates = useMemo(
    () => scannedModels.filter(m => m.role === 'mmproj'),
    [scannedModels],
  );
  const ktCandidates = useMemo(
    () => buildKTWeightDirCandidates(scannedModels),
    [scannedModels],
  );

  const matchedMainModel = useMemo(
    () => scannedModels.find(m => m.path === modelPath.trim()),
    [scannedModels, modelPath],
  );
  const pickedFormat: Format | undefined = matchedMainModel?.format ?? (pickedPrepared && 'prepared');
  const matchedCompanionMissing = useMemo(() => {
    if (!companionPaths?.length) return [];
    const missing: string[] = [];
    for (const p of companionPaths) {
      if (selectedFramework === 'ktransformers') {
        const ktDir = ktCandidates.find(c => c.dirPath === p);
        if (ktDir?.missingShards.length) {
          missing.push(...ktDir.missingShards);
          continue;
        }
      }
      const found = scannedModels.find(m => m.path === p);
      if (found?.missing_shards?.length) {
        missing.push(...found.missing_shards);
      }
    }
    return missing;
  }, [selectedFramework, ktCandidates, scannedModels, companionPaths]);

  const trimmedModelPath = modelPath.trim();
  const trimmedWorkingDir = workingDir.trim();
  const inputKey = useMemo(
    () => JSON.stringify([selectedVersionId, trimmedModelPath, companionPathsKey, trimmedWorkingDir]),
    [selectedVersionId, trimmedModelPath, companionPathsKey, trimmedWorkingDir],
  );
  const draftKey = useMemo(
    () => `${inputKey}|${argsKey}|${envKey}`,
    [inputKey, argsKey, envKey],
  );
  currentDraftKeyRef.current = draftKey;
  const activeRecommendation = recommendationState && recommendationState.inputKey === inputKey
    ? recommendationState.data
    : null;
  const activeEstimate = estimateState && estimateState.inputKey === inputKey && estimateState.draftKey === draftKey
    ? estimateState.data
    : null;
  const activeResourceWarning = resourceWarning && resourceWarning.draftKey === draftKey
    ? resourceWarning
    : null;

  // 自动选端口时提交 0，由服务端分配。启动失败后再存，沿用已经分到的那个。原来是手填的就重新分。
  const keptAddress = created?.status.State === 'failed' && assigned.current ? created.instance.Config : null;
  const direct = autoPort ? { host: keptAddress?.ListenHost ?? '127.0.0.1', port: keptAddress?.ListenPort ?? 0 } : { host: listenHost.trim() || '127.0.0.1', port: listenPort };
  const previewConfigKey = useMemo(
    () => buildConfigKey({
      selectedVersionId,
      name: name.trim(),
      modelPath: trimmedModelPath,
      companionPathsKey,
      listenHost: direct.host,
      listenPort: direct.port,
      apiKeyFile: apiKeyFile.trim(),
      workingDir: trimmedWorkingDir,
      autostart,
      description: description.trim(),
      restartPolicy,
      argsKey,
      envKey,
    }),
    [
      selectedVersionId, name, trimmedModelPath, companionPathsKey,
      direct.host, direct.port, apiKeyFile, trimmedWorkingDir, autostart,
      description, restartPolicy, argsKey, envKey,
    ],
  );
  const prevPreviewConfigKeyRef = useRef(previewConfigKey);
  useEffect(() => {
    if (prevPreviewConfigKeyRef.current === previewConfigKey) return;
    prevPreviewConfigKeyRef.current = previewConfigKey;
    previewSeqRef.current++;
    setPreviewResult(null);
    setPreviewError('');
    setPreviewBusy(false);
  }, [previewConfigKey]);

  const createdNonFailed = Boolean(created && created.status.State !== 'failed');

  const runRecommend = useCallback(async (
    versionId: string,
    path: string,
    companions: string[] | null,
    workDir: string,
    /** 读数变化引起的自动重算。失败时留着旧结果，让它自己过期。 */
    quiet = false,
  ) => {
    if (recommendTimerRef.current !== undefined) {
      window.clearTimeout(recommendTimerRef.current);
      recommendTimerRef.current = undefined;
    }
    const seq = ++recommendSeqRef.current;
    const reqInputKey = JSON.stringify([versionId, path, (companions ?? []).join('\n'), workDir]);
    autoRecommendedInputKeyRef.current = reqInputKey;
    setRecLoading(true);
    setRecError('');
    try {
      const res = await api.recommend({
        framework_version_id: versionId,
        model_path: path,
        ...(companions?.length ? { companion_paths: companions } : {}),
        ...(workDir ? { working_dir: workDir } : {}),
      });
      if (!mountedRef.current || seq !== recommendSeqRef.current) return;
      setRecommendationState({ inputKey: reqInputKey, data: res });
      // 采用过的那一档重算后内容变了，表单里的参数就不再是它。
      const adopted = adoptedTier.current, fresh = res.tiers?.find(tier => tier.id === adopted?.id);
      if (adopted && (!fresh || contentOf(fresh) !== adopted.content)) setSelectedTierId(null);
      const hasMatchingDraftBaseline = snapshotBaselineRef.current?.draftKey === currentDraftKeyRef.current;
      if (!draftEstimateActiveRef.current && !hasMatchingDraftBaseline) {
        updateSnapshotBaseline(baselineFromRecommendation(res));
      }
    } catch (err) {
      if (!mountedRef.current || seq !== recommendSeqRef.current || quiet) return;
      const keepDraftBaseline =
        draftEstimateActiveRef.current ||
        snapshotBaselineRef.current?.draftKey === currentDraftKeyRef.current;
      const keepResourceWarning =
        resourceWarningRef.current?.draftKey === currentDraftKeyRef.current;
      setRecommendationState(null);
      setSelectedTierId(null);
      if (!keepDraftBaseline) {
        estimateSeqRef.current++;
        setEstimateState(null);
        setEstimateError('');
        setEstimateBusy(false);
        updateSnapshotBaseline(null);
        if (!keepResourceWarning) {
          updateResourceWarning(null);
        }
      }
      setRecError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      if (mountedRef.current && seq === recommendSeqRef.current) {
        setRecLoading(false);
      }
    }
  }, [updateSnapshotBaseline, updateResourceWarning]);

  const runEstimate = useCallback(async (
    versionId: string,
    path: string,
    companions: string[] | null,
    workDir: string,
    reqInputKey: string,
    reqDraftKey: string,
    currentArgs: ArgEntry[],
    currentEnv: { Key: string; Value: string }[],
    quiet = false,
  ) => {
    if (estimateTimerRef.current !== undefined) {
      window.clearTimeout(estimateTimerRef.current);
      estimateTimerRef.current = undefined;
    }
    const seq = ++estimateSeqRef.current;
    autoEstimatedDraftKeyRef.current = reqDraftKey;
    setEstimateBusy(true);
    setEstimateError('');
    try {
      const res = await api.estimate({
        framework_version_id: versionId,
        model_path: path,
        ...(companions?.length ? { companion_paths: companions } : {}),
        ...(workDir ? { working_dir: workDir } : {}),
        args: currentArgs,
        ...(currentEnv.length ? { env: currentEnv } : {}),
      });
      if (!mountedRef.current || seq !== estimateSeqRef.current) return;
      setEstimateState({ inputKey: reqInputKey, draftKey: reqDraftKey, data: res });
      updateSnapshotBaseline({
        ...baselineFromPerGpu(res.snapshot_ts, res.per_gpu, res.selected_gpu_ids),
        draftKey: reqDraftKey,
      });
    } catch (err) {
      if (!mountedRef.current || seq !== estimateSeqRef.current || quiet) return;
      setEstimateState(null);
      updateSnapshotBaseline(null);
      if (resourceWarningRef.current?.draftKey !== currentDraftKeyRef.current) {
        updateResourceWarning(null);
      }
      setEstimateError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      if (mountedRef.current && seq === estimateSeqRef.current) {
        setEstimateBusy(false);
      }
    }
  }, [updateSnapshotBaseline, updateResourceWarning]);

  // Auto-debounce (400ms) recommendations once a ready framework version and model weight path are selected.
  useEffect(() => {
    if (recommendTimerRef.current !== undefined) {
      window.clearTimeout(recommendTimerRef.current);
      recommendTimerRef.current = undefined;
    }
    if (!selectedVersion || !trimmedModelPath) {
      invalidateRecommendationsForInputChange();
      return;
    }
    if (formBusy || createdNonFailed) return;
    if (autoRecommendedInputKeyRef.current === inputKey) return;

    const versionId = selectedVersion.id;
    const comps = companionPaths;
    const workDir = trimmedWorkingDir;
    recommendTimerRef.current = window.setTimeout(() => {
      recommendTimerRef.current = undefined;
      void runRecommend(versionId, trimmedModelPath, comps, workDir);
    }, RECOMMEND_DEBOUNCE_MS);

    return () => {
      if (recommendTimerRef.current !== undefined) {
        window.clearTimeout(recommendTimerRef.current);
        recommendTimerRef.current = undefined;
      }
    };
  }, [selectedVersion, trimmedModelPath, companionPathsKey, trimmedWorkingDir, inputKey, formBusy, createdNonFailed, runRecommend, invalidateRecommendationsForInputChange]);

  // 300ms debounced live estimate after adopting a tier or manually tweaking args/env/companions.
  useEffect(() => {
    if (estimateTimerRef.current !== undefined) {
      window.clearTimeout(estimateTimerRef.current);
      estimateTimerRef.current = undefined;
    }
    if (!draftEstimateActive || !selectedVersion || !trimmedModelPath || formBusy || createdNonFailed) {
      estimateSeqRef.current++;
      setEstimateBusy(false);
      return;
    }
    if (autoEstimatedDraftKeyRef.current === draftKey) {
      return;
    }
    // Always invalidate any in-flight estimate immediately when inputs or args/env change.
    estimateSeqRef.current++;

    const versionId = selectedVersion.id;
    const comps = companionPaths;
    const workDir = trimmedWorkingDir;
    const reqInputKey = inputKey;
    const reqDraftKey = draftKey;
    const currentArgs = args;
    const currentEnv = cleanedEnv;

    estimateTimerRef.current = window.setTimeout(() => {
      estimateTimerRef.current = undefined;
      void runEstimate(versionId, trimmedModelPath, comps, workDir, reqInputKey, reqDraftKey, currentArgs, currentEnv);
    }, ESTIMATE_DEBOUNCE_MS);

    return () => {
      if (estimateTimerRef.current !== undefined) {
        window.clearTimeout(estimateTimerRef.current);
        estimateTimerRef.current = undefined;
      }
    };
  }, [draftEstimateActive, selectedVersion, trimmedModelPath, companionPathsKey, trimmedWorkingDir, inputKey, draftKey, argsKey, envKey, formBusy, createdNonFailed, runEstimate]);

  const createdId = created?.instance.ID ?? '';
  const createdState = created?.status.State;
  const createdPollMode = createdState === 'starting'
    ? 'starting'
    : createdState === 'disconnected' || createdState === 'unavailable'
      ? 'degraded'
      : null;

  // Fetch or display startup OOM diagnosis when created instance enters failed state.
  const createdInvocationId = created?.status.InvocationID ?? '';
  const createdInlineOom = created?.status.OOMDiagnosis;
  useEffect(() => {
    if (!createdId || createdState !== 'failed') {
      setOomDiagnosis(null);
      setOomApplied(false);
      return;
    }
    if (createdInlineOom) {
      setOomDiagnosis(createdInlineOom.kind !== 'none' ? createdInlineOom : null);
      return;
    }
    let cancelled = false;
    void api.oomDiagnosis(createdId).then(res => {
      if (cancelled || !mountedRef.current) return;
      setOomDiagnosis(res && res.kind !== 'none' ? res : null);
    }).catch(() => {
      if (!cancelled && mountedRef.current) setOomDiagnosis(null);
    });
    return () => {
      cancelled = true;
    };
  }, [createdId, createdState, createdInvocationId, createdInlineOom]);

  // Poll GET /api/instances/{id} every 2s while starting, or with exponential backoff when disconnected/unavailable.
  useEffect(() => {
    if (!createdId || !createdPollMode) return;
    const seq = ++pollSeq.current;
    let disposed = false;
    let timer: number | undefined;
    let backoffAttempt = 0;
    const nextDelay = (useBackoff: boolean) => {
      if (!useBackoff) {
        backoffAttempt = 0;
        return POLL_BASE_MS;
      }
      const delay = Math.min(POLL_BACKOFF_MAX_MS, POLL_BASE_MS * (2 ** backoffAttempt));
      backoffAttempt = Math.min(backoffAttempt + 1, 4);
      return delay;
    };
    const poll = async () => {
      try {
        const detail = await api.instance(createdId);
        if (disposed || seq !== pollSeq.current || createdIdRef.current !== createdId) return;
        setStatusError('');
        setCreated({ instance: detail.instance, status: detail.status });
        if (detail.status.State === 'starting') {
          timer = window.setTimeout(() => void poll(), nextDelay(false));
        } else if (detail.status.State === 'disconnected' || detail.status.State === 'unavailable') {
          timer = window.setTimeout(() => void poll(), nextDelay(true));
        }
      } catch (err) {
        if (disposed || seq !== pollSeq.current || createdIdRef.current !== createdId) return;
        setStatusError(err instanceof ApiError ? err.message : t('requestFailed'));
        timer = window.setTimeout(() => void poll(), nextDelay(true));
      }
    };
    timer = window.setTimeout(() => void poll(), nextDelay(createdPollMode === 'degraded'));
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [createdId, createdPollMode, pollRestartNonce]);

  const providerName = (id: string) => providers.find(item => item.id === id)?.name ?? id;
  /** 换框架或版本会丢掉手改过的参数时先问一句，丢不掉就直接换。 */
  function requestSwitch(framework: FrameworkID, { versionId, path }: { versionId?: string; path?: string } = {}) {
    if (formBusy) return;
    const next = versionId ? readyVersions.find(fw => fw.id === versionId) : (readyByFramework.get(framework) ?? [])[0];
    const kept = filterCompatibleArgs(args, next, versionId === undefined);
    const dropped = handEdited ? args.filter(entry => !kept.includes(entry)).map(entry => entry.flag) : [];
    const change: Switch = { framework, versionId, path, dropped: [...new Set(dropped)] };
    if (change.dropped.length) setSwitching(change);
    else commitSwitch(change);
  }
  function commitSwitch({ framework, versionId, path }: Switch) {
    setSwitching(null);
    if (versionId !== undefined) { handleSelectVersion(versionId); return; }
    handleSelectFramework(framework);
    if (path !== undefined) {
      setModelPath(path);
      notice.show(t('launchSwitchedFor', { name: providerName(framework) }));
    } else if (pickedFormat && !loads(framework, pickedFormat)) {
      // 原来那份权重新框架装不了，留着只会提交失败。
      setModelPath('');
      setManualModel(false);
      if (framework === 'strata') setSwapping(true);
      else notice.show(t(MUST[formatFor(framework)], { name: providerName(framework) }), { tone: 'warn' });
    }
  }
  /** 刚换到 Strata，等清单读完再换上一个准备好的模型。 */
  const [swapping, setSwapping] = useState(false);
  useLayoutEffect(() => {
    if (!swapping || strataModels.loading) return;
    setSwapping(false);
    if (!strata || modelPath) return;
    const next = strataModels.prepared.find(usable), name = providerName('strata');
    if (next) { handleModelPathChange(next.config_path); notice.show(t('launchSwappedPrepared', { name, model: next.title })); }
    else notice.show(t('launchNeedsPrepared', { name }), { tone: 'warn' });
  }, [swapping, strataModels.loading]);
  /** 模型准备好以后自动选中。这时已经换去别的框架，或者正在提交，就只更新下拉。 */
  async function takePrepared(path: string) {
    await strataModels.reload();
    if (mountedRef.current) setTaken(path);
  }
  const [taken, setTaken] = useState('');
  useEffect(() => {
    if (!taken) return;
    setTaken('');
    if (!strata || formBusy || created) return;
    setManualModel(false);
    handleModelPathChange(taken);
    setTouched(true);
  }, [taken]);
  // 刚选 Strata 时一个准备好的模型都没有，直接把准备面板打开；换去别的框架时收起来。
  const strataRead = strata && strataModels.ready && strataJobs.ready;
  useEffect(() => { if (strataRead && !strataModels.prepared.length && !modelPath && !strataJobs.jobs.some(isRunning)) setPreparing(true); }, [strataRead]);
  useEffect(() => { if (!strata && !loadingMeta) setPreparing(false); }, [strata, loadingMeta]);
  function chooseModel(value: string) {
    if (formBusy) return;
    setManualModel(value === MANUAL);
    if (value === MANUAL) { window.setTimeout(() => document.getElementById('launch-model-path')?.focus({ preventScroll: true })); return; }
    const format = modelGroups.find(group => group.models.some(item => item.path === value))?.format;
    const target = format && !loads(selectedFramework, format) ? FRAMEWORK_ORDER.find(id => loads(id, format) && readyByFramework.get(id)?.length) : undefined;
    if (target) requestSwitch(target, { path: value });
    else handleModelPathChange(value);
  }

  function handleSelectFramework(nextFw: FrameworkID) {
    if (formBusy || nextFw === selectedFramework) return;
    const nextReady = readyByFramework.get(nextFw) ?? [];
    const nextVer = nextReady[0];
    const filteredArgs = filterCompatibleArgs(args, nextVer, true);
    const nextArgs = !userEditedArgsRef.current && filteredArgs.length === 0
      ? defaultArgsForVersion(nextVer)
      : filteredArgs;
    const prevTierKeys = new Set(appliedTierEnvKeysRef.current);
    const nextEnvList = prevTierKeys.size > 0
      ? envList.filter(pair => !prevTierKeys.has(pair.Key))
      : envList;
    const hasCustomDraft = (userEditedArgsRef.current && nextArgs.length > 0) || cleanEnvEntries(nextEnvList).length > 0;
    invalidateRecommendationsForInputChange({ resetDraftEstimate: !hasCustomDraft });
    previewSeqRef.current++;
    appliedTierEnvKeysRef.current = [];
    setSelectedFramework(nextFw);
    setSelectedVersionId(nextVer?.id ?? '');
    applyFrameworkDefaults(nextFw);
    setArgs(nextArgs);
    if (prevTierKeys.size > 0) {
      setEnvList(nextEnvList);
    }
    // Clear companion paths when switching frameworks so incompatible paths never leak across frameworks.
    setLlamaCompanionsText('');
    setKtWeightPath('');
    setArgError('');
    setPreviewResult(null);
    setPreviewError('');
    setPreviewBusy(false);
  }

  function handleSelectVersion(nextVerId: string) {
    if (formBusy) return;
    const nextVer = readyVersions.find(fw => fw.id === nextVerId);
    const filteredArgs = filterCompatibleArgs(args, nextVer, false);
    const nextArgs = !userEditedArgsRef.current && filteredArgs.length === 0
      ? defaultArgsForVersion(nextVer)
      : filteredArgs;
    const hasCustomDraft = (userEditedArgsRef.current && nextArgs.length > 0) || cleanedEnv.length > 0;
    invalidateRecommendationsForInputChange({ resetDraftEstimate: !hasCustomDraft });
    previewSeqRef.current++;
    appliedTierEnvKeysRef.current = [];
    setSelectedVersionId(nextVerId);
    setArgs(nextArgs);
    setArgError('');
    setPreviewResult(null);
    setPreviewError('');
    setPreviewBusy(false);
  }

  function handleModelPathChange(nextPath: string) {
    if (formBusy) return;
    if (nextPath.trim() !== trimmedModelPath) {
      invalidateRecommendationsForInputChange();
    }
    setModelPath(nextPath);
  }

  function handleAdoptTier(tier: RecommendationTier) {
    if (formBusy || !tier.available || !activeRecommendation) return;
    invalidateInFlightEstimate();
    userEditedArgsRef.current = true;
    const safeArgs = (tier.args ?? [])
      .filter(entry => !isProtectedParamFlag(selectedVersion, entry.flag))
      .map(entry => ({ ...entry, ...(entry.values ? { values: [...entry.values] } : {}) }));
    setArgs(safeArgs);

    const prevTierKeys = new Set(appliedTierEnvKeysRef.current);
    const incomingEnv = (tier.env ?? []).map(pair => ({ Key: pair.Key, Value: pair.Value }));
    const incomingKeys = new Set(incomingEnv.map(pair => pair.Key));
    const nextEnvList = [
      ...envList.filter(pair => !prevTierKeys.has(pair.Key) && !incomingKeys.has(pair.Key)),
      ...incomingEnv,
    ];
    setEnvList(nextEnvList);
    appliedTierEnvKeysRef.current = incomingEnv.map(pair => pair.Key);

    const adoptedDraftKey = `${inputKey}|${JSON.stringify(safeArgs)}|${JSON.stringify(cleanEnvEntries(nextEnvList))}`;

    adoptedTier.current = { id: tier.id, content: contentOf(tier) };
    setSelectedTierId(tier.id);
    setBaseTier(tier.id);
    setHandEdited(false);
    setTouched(true);
    setPulse(n => n + 1);
    setArgError('');
    setResourceWarning(null);
    setOomApplied(false);
    updateSnapshotBaseline({
      ...baselineFromPerGpu(activeRecommendation.snapshot_ts, tier.per_gpu, tier.selected_gpu_ids),
      draftKey: adoptedDraftKey,
    });
    setEstimateState({
      inputKey,
      draftKey: adoptedDraftKey,
      data: {
        snapshot_ts: activeRecommendation.snapshot_ts,
        snapshot_stale: activeRecommendation.snapshot_stale,
        is_wsl2: activeRecommendation.is_wsl2,
        fit: tier.fit,
        confidence: tier.confidence,
        usage: tier.usage,
        per_gpu: tier.per_gpu,
        unmanaged_vram_bytes: activeRecommendation.unmanaged_vram_bytes,
        calibration_applied: tier.calibration_applied,
        calibration_samples: tier.calibration_samples,
        warnings: tier.warnings,
        eviction: tier.eviction,
      },
    });
    draftEstimateActiveRef.current = true;
    setDraftEstimateActive(true);
  }

  function handleManualRecommend() {
    if (formBusy || !selectedVersion || !trimmedModelPath) return;
    setResourceWarning(null);
    if (draftEstimateActive) {
      void runEstimate(
        selectedVersion.id,
        trimmedModelPath,
        companionPaths,
        trimmedWorkingDir,
        inputKey,
        draftKey,
        args,
        cleanedEnv,
      );
    } else if (snapshotBaselineRef.current?.draftKey) {
      // Clear stale 409 recomputed baseline when user explicitly recalculates recommendations for an unedited draft.
      setEstimateState(null);
      updateSnapshotBaseline(null);
    }
    void runRecommend(selectedVersion.id, trimmedModelPath, companionPaths, trimmedWorkingDir);
  }

  function handleApplyOomSuggestions(changes: SuggestedParamDiff[]) {
    if (formBusy || statusActionBusy || !changes.length) return;
    invalidateInFlightEstimate();
    userEditedArgsRef.current = true;
    setArgs(prev => applySuggestedChangesToArgs(prev, changes, selectedVersion));
    setSelectedTierId(null);
    setArgError('');
    setSubmitError('');
    setStatusError('');
    setResourceWarning(null);
    draftEstimateActiveRef.current = true;
    setDraftEstimateActive(true);
    if (created?.status.State === 'failed') {
      setOomBackfilledForCreated(true);
    }
    setOomApplied(true);
    setHandEdited(true);
    reveal('args');
  }

  function updatePolicyNumber(field: Exclude<PolicyField, 'UMask'>, raw: string) {
    if (formBusy) return;
    const val = Number.parseInt(raw, 10) || 0;
    editedPolicyFields.current.add(field);
    setRestartPolicy(prev => {
      const next = { ...prev, [field]: val };
      if (field !== 'StartLimitIntervalSec' && !editedPolicyFields.current.has('StartLimitIntervalSec')) {
        next.StartLimitIntervalSec = computeStartLimitIntervalSec(next);
      }
      return next;
    });
  }

  function updatePolicyUMask(raw: string) {
    if (formBusy) return;
    editedPolicyFields.current.add('UMask');
    setRestartPolicy(prev => ({ ...prev, UMask: raw }));
  }

  /** another 表示另开一个，不沿用失败的那个分到的端口。 */
  function buildConfig(another = false): InstanceConfig {
    const fresh = another && autoPort;
    return {
      Name: name.trim(),
      FrameworkVersionID: selectedVersionId,
      ModelPath: modelPath.trim(),
      CompanionPaths: companionPaths,
      ListenHost: fresh ? '127.0.0.1' : direct.host,
      ListenPort: fresh ? 0 : direct.port,
      APIKeyFile: apiKeyFile.trim(),
      Args: args.length ? args : null,
      Env: cleanedEnv.length ? cleanedEnv : null,
      WorkingDir: workingDir.trim(),
      RestartPolicy: { ...restartPolicy },
      Autostart: autostart,
      StartOrder: 0,
      Source: 'manual',
      OriginalUnitName: '',
      ...(description.trim() ? { Description: description.trim() } : {}),
    };
  }

  /** 手改启动参数或环境变量后，旧的估算立刻作废，按新草稿重算。 */
  function markDraftEdited() {
    invalidateInFlightEstimate();
    draftEstimateActiveRef.current = true;
    setDraftEstimateActive(true);
  }
  function changeArgs(next: ArgEntry[], moved = false) {
    if (formBusy) return;
    userEditedArgsRef.current = true;
    setArgs(next);
    setTouched(true);
    markDraftEdited();
    if (moved) return;
    setSelectedTierId(null);
    setHandEdited(next.length > 0);
  }

  function changeEnv(next: { Key: string; Value: string }[], index: number) {
    if (formBusy) return;
    const prevKey = envList[index]?.Key;
    if (prevKey) {
      appliedTierEnvKeysRef.current = appliedTierEnvKeysRef.current.filter(k => k !== prevKey);
    }
    setEnvList(next);
    if (JSON.stringify(cleanEnvEntries(next)) !== envKey) {
      markDraftEdited();
      setSelectedTierId(null);
    }
  }

  function applyConfigToForm(cfg: InstanceConfig, opts?: { preserveRecommendations?: boolean }) {
    const matchedFw = frameworks.find(fw => fw.id === cfg.FrameworkVersionID);
    const nextFramework: FrameworkID = matchedFw && isKnownFrameworkID(matchedFw.framework)
      ? matchedFw.framework
      : selectedFramework;
    const nextArgs = (cfg.Args ?? []).map(entry => ({
      ...entry,
      ...(entry.values ? { values: [...entry.values] } : {}),
    }));
    const nextEnv = (cfg.Env ?? []).map(pair => ({ Key: pair.Key, Value: pair.Value }));
    const nextCompanions = (cfg.CompanionPaths ?? []).map(s => s.trim()).filter(Boolean);
    const hasCustomDraft = nextArgs.length > 0 || cleanEnvEntries(nextEnv).length > 0;

    const inputsChanged =
      cfg.FrameworkVersionID !== selectedVersionId ||
      cfg.ModelPath.trim() !== trimmedModelPath ||
      nextCompanions.join('\n') !== companionPathsKey ||
      (cfg.WorkingDir ?? '').trim() !== trimmedWorkingDir;

    if (!opts?.preserveRecommendations) {
      appliedTierEnvKeysRef.current = [];
      if (inputsChanged) {
        invalidateRecommendationsForInputChange({ resetDraftEstimate: !hasCustomDraft });
      } else {
        invalidateInFlightEstimate();
        setSelectedTierId(null);
      }
      draftEstimateActiveRef.current = hasCustomDraft;
      setDraftEstimateActive(hasCustomDraft);
    }

    setSelectedFramework(nextFramework);
    setSelectedVersionId(cfg.FrameworkVersionID);
    setName(cfg.Name);
    setModelPath(cfg.ModelPath);
    if (nextFramework === 'llama.cpp') {
      setLlamaCompanionsText(nextCompanions.join('\n'));
      setKtWeightPath('');
    } else if (nextFramework === 'ktransformers') {
      setKtWeightPath(nextCompanions[0] ?? '');
      setLlamaCompanionsText('');
    } else {
      setLlamaCompanionsText('');
      setKtWeightPath('');
    }
    if (cfg.ListenPort && !opts?.preserveRecommendations) setAutoPort(false);
    setListenHost(cfg.ListenHost || '127.0.0.1');
    setListenPort(cfg.ListenPort);
    setApiKeyFile(cfg.APIKeyFile ?? '');
    setWorkingDir(cfg.WorkingDir ?? '');
    setAutostart(Boolean(cfg.Autostart));
    setDescription(cfg.Description ?? '');
    if (cfg.RestartPolicy) {
      setRestartPolicy({ ...cfg.RestartPolicy });
    }
    userEditedArgsRef.current = true;
    if (!opts?.preserveRecommendations) setHandEdited(nextArgs.length > 0);
    setArgs(nextArgs);
    setEnvList(nextEnv);
    setArgError('');
  }

  function validateArgsBeforeWrite(): boolean {
    const error = checkArgs(args, selectedVersion);
    if (!error) return true;
    setArgError(error);
    reveal('args');
    return false;
  }

  /** 报错的那一项可能收着，先展开再把焦点放过去。 */
  function refuse(message: string, id: string, fold?: FoldID) {
    setSubmitError(message);
    if (fold) reveal(fold);
    window.setTimeout(() => {
      const field = document.getElementById(id);
      field?.scrollIntoView?.({ block: 'nearest' });
      field?.focus({ preventScroll: true });
    });
  }
  function toggleAutoPort(on: boolean) {
    if (formBusy) return;
    setAutoPort(on);
    if (on || listenPort) return;
    // 改成自己填时先给一个能用的起点。
    setListenHost('127.0.0.1');
    setListenPort(created?.instance.Config.ListenPort || 18000);
  }
  function checkBasics(): boolean {
    if (!selectedVersion) { setSubmitError(t('launchFrameworkRequired')); return false; }
    if (!name.trim()) { refuse(t('launchNameRequired'), 'launch-name'); return false; }
    if (!modelPath.trim()) { refuse(t('launchModelPathRequired'), document.getElementById('launch-model-path') ? 'launch-model-path' : 'launch-model-select'); return false; }
    if (!autoPort && (listenPort < 1 || listenPort > 65535)) { refuse(t('launchPortInvalid'), 'launch-listen-port', 'access'); return false; }
    if (!failed && idWrong) { refuse(idOwner ? t('launchModelTaken', { name: idOwner }) : `${t('modelIds')}：${idWrong}`, 'launch-model-id'); return false; }
    return validateArgsBeforeWrite();
  }

  /** 新实例跑起来以后，把先前被占的标识换过来。 */
  async function takeModel() {
    if (!move || !created) return;
    const id = created.instance.ID, [item] = move.from;
    setMoving(true);
    try {
      const now = idsOf(forward.info?.models ?? [], id), saved = await api.setModelIDs(id, [...now, item.model_id], now, { [item.model_id]: item.instance_id });
      forward.setIDs(id, saved.model_ids);
      setWantedID('');
      notice.show(t('modelMoved', { id: item.model_id, name: labelOf(created.instance) }));
    } catch (err) {
      notice.show(reasonOf(err), { tone: 'warn' });
      void forward.reload();
    } finally { setMoving(false); setMove(null); }
  }

  async function handlePreview() {
    if (formBusy) return;
    const seq = ++previewSeqRef.current;
    setPreviewError('');
    setPreviewResult(null);
    if (!selectedVersion) {
      setPreviewError(t('launchFrameworkRequired'));
      return;
    }
    if (!validateArgsBeforeWrite()) return;
    setPreviewBusy(true);
    try {
      const res = await api.previewLaunchCommand(buildConfig());
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      setPreviewResult(res);
    } catch (err) {
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      setPreviewResult(null);
      setPreviewError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) {
        setPreviewBusy(false);
      }
    }
  }

  async function submitLaunch(ignoreResourceWarning: boolean) {
    if (formBusy) return;
    if (ignoreResourceWarning && (!resourceWarning || resourceWarning.draftKey !== draftKey)) {
      return;
    }
    setSubmitError('');
    setStatusError('');
    if (!checkBasics()) return;
    const maskedField = findMaskedSecretField(args, cleanedEnv);
    if (maskedField) {
      setSubmitError(t('launchMasked', { field: maskedField, mask: MASKED_SECRET_VALUE }));
      reveal(maskedField.startsWith('-') ? 'args' : 'other');
      return;
    }

    const prevCreated = created;
    const prevCreatedId = prevCreated?.instance.ID ?? '';
    const prevWasPollable = Boolean(
      prevCreated && (
        prevCreated.status.State === 'starting' ||
        prevCreated.status.State === 'disconnected' ||
        prevCreated.status.State === 'unavailable'
      ),
    );
    const submittedInputKey = inputKey;
    const submittedDraftKey = draftKey;
    const seq = ++writeActionSeqRef.current;
    // 启动失败后不显示标识栏，另开一个时跟着服务名走，被占就先空着。
    const newID = !failed ? shownID : idProblem(name.trim(), [name.trim()], 0) || ownerOf(models, name.trim()) ? '' : name.trim();

    setWriteAction('submit');
    pollSeq.current++;
    try {
      const payload: CreateInstanceRequest = {
        config: buildConfig(true),
        summary: t('launchSummaryDefault'),
        model_ids: newID ? [newID] : [],
        ...(snapshotBaseline ? { expected_snapshot_ts: Math.max(snapshotBaseline.snapshotTs, baselineUntil.current) } : {}),
        ...(snapshotBaseline?.freeVramBytes !== undefined
          ? { expected_free_vram_bytes: snapshotBaseline.freeVramBytes }
          : {}),
        ...(snapshotBaseline?.perGpuFree
          ? { expected_per_gpu_free: snapshotBaseline.perGpuFree }
          : {}),
        ...(snapshotBaseline?.selectedGpuIds?.length
          ? { expected_selected_gpu_ids: snapshotBaseline.selectedGpuIds }
          : {}),
        ...(ignoreResourceWarning ? { ignore_resource_warning: true } : {}),
      };
      const info = await api.createInstance(payload);
      if (!mountedRef.current || seq !== writeActionSeqRef.current) return;
      const syncedConfig = restoreSubmittedSecrets(info.instance.Config ?? payload.config, payload.config);
      createdIdRef.current = info.instance.ID;
      assigned.current = autoPort;
      setResourceWarning(null);
      applyConfigToForm(syncedConfig, { preserveRecommendations: true });
      setCreated(info);
      setTouched(false);
      setCopied('');
      setOomApplied(false);
      if (window.scrollY > 0) window.scrollTo(0, 0);
      setDraftBaseRevisionId(info.instance.CurrentRevisionID);
      setRevisionConflictBlocked(false);
      setCreatedConfigKey(configKeyFromInstanceConfig(syncedConfig));
      setOomBackfilledForCreated(false);
      setPollRestartNonce(n => n + 1);
    } catch (err) {
      if (!mountedRef.current || seq !== writeActionSeqRef.current) return;
      if (err instanceof ApiError && err.status === 409 && err.code === 'resource_changed') {
        updateResourceWarning({
          draftKey: submittedDraftKey,
          message: err.message,
          detail: err.detail.resource_change,
        });
        const recomputed = err.detail.resource_change?.estimate;
        if (recomputed) {
          autoEstimatedDraftKeyRef.current = submittedDraftKey;
          setEstimateState({ inputKey: submittedInputKey, draftKey: submittedDraftKey, data: recomputed });
          updateSnapshotBaseline({
            ...baselineFromPerGpu(recomputed.snapshot_ts, recomputed.per_gpu, recomputed.selected_gpu_ids),
            draftKey: submittedDraftKey,
          });
        }
      } else {
        const taken = takenOf(err)?.[0];
        setResourceWarning(null);
        if (taken) void forward.reload();
        setSubmitError(taken ? t('launchModelTaken', { name: taken.label || nameOfID(taken.instance_id) }) : reasonOf(err));
      }
      if (prevWasPollable && prevCreated) {
        try {
          const refreshed = await api.instance(prevCreatedId);
          if (mountedRef.current && seq === writeActionSeqRef.current && createdIdRef.current === prevCreatedId) {
            setCreated({ instance: refreshed.instance, status: refreshed.status });
          }
        } catch {
          // Keep previous state and resume polling below.
        }
        if (mountedRef.current && seq === writeActionSeqRef.current && createdIdRef.current === prevCreatedId) {
          setPollRestartNonce(n => n + 1);
        }
      }
    } finally {
      if (mountedRef.current && seq === writeActionSeqRef.current) {
        setWriteAction('none');
      }
    }
  }

  function handleSubmit(e: Event) {
    e.preventDefault();
    if (!formBusy && selectedVersion) guarded(() => void submitLaunch(false));
  }

  async function handleStopLoading() {
    if (!created || formBusy || statusActionBusy) return;
    const targetId = created.instance.ID;
    const seq = ++statusOpSeqRef.current;
    pollSeq.current++;
    setStatusOpBusy(true);
    setStatusError('');
    try {
      await api.stop(targetId);
      const refreshed = await api.instance(targetId);
      if (!mountedRef.current || seq !== statusOpSeqRef.current || createdIdRef.current !== targetId) return;
      setCreated({ instance: refreshed.instance, status: refreshed.status });
      setPollRestartNonce(n => n + 1);
    } catch (err) {
      if (!mountedRef.current || seq !== statusOpSeqRef.current || createdIdRef.current !== targetId) return;
      setStatusError(err instanceof ApiError ? err.message : t('requestFailed'));
      try {
        const refreshed = await api.instance(targetId);
        if (mountedRef.current && seq === statusOpSeqRef.current && createdIdRef.current === targetId) {
          setCreated({ instance: refreshed.instance, status: refreshed.status });
        }
      } catch {
        // Keep previous state and resume polling via nonce below.
      }
      if (mountedRef.current && seq === statusOpSeqRef.current && createdIdRef.current === targetId) {
        setPollRestartNonce(n => n + 1);
      }
    } finally {
      if (mountedRef.current && seq === statusOpSeqRef.current) setStatusOpBusy(false);
    }
  }

  async function handleRestartCreated(changePort = false) {
    if (!created || formBusy || statusActionBusy) return;
    const targetId = created.instance.ID;
    const seq = ++statusOpSeqRef.current;
    pollSeq.current++;
    setStatusOpBusy(true);
    setStatusError('');
    try {
      // 直连端口被占时换一个空闲的再启动，会存成新修订。
      const next = changePort ? await api.changePort(targetId) : { status: await api.start(targetId, { async: true }) };
      if (!mountedRef.current || seq !== statusOpSeqRef.current || createdIdRef.current !== targetId) return;
      setCreated(prev => (prev && prev.instance.ID === targetId ? { ...prev, ...next } : prev));
      if ('instance' in next) {
        // 只换端口，下面没保存的改动留着。
        setListenHost(next.instance.Config.ListenHost);
        setListenPort(next.instance.Config.ListenPort);
        setDraftBaseRevisionId(next.instance.CurrentRevisionID);
        setCreatedConfigKey(configKeyFromInstanceConfig(next.instance.Config));
      }
      setPollRestartNonce(n => n + 1);
    } catch (err) {
      if (!mountedRef.current || seq !== statusOpSeqRef.current || createdIdRef.current !== targetId) return;
      setStatusError(err instanceof ApiError ? err.message : t('requestFailed'));
      try {
        const refreshed = await api.instance(targetId);
        if (mountedRef.current && seq === statusOpSeqRef.current && createdIdRef.current === targetId) {
          setCreated({ instance: refreshed.instance, status: refreshed.status });
        }
      } catch {
        // Keep previous state and error banner.
      }
      if (mountedRef.current && seq === statusOpSeqRef.current && createdIdRef.current === targetId) {
        setPollRestartNonce(n => n + 1);
      }
    } finally {
      if (mountedRef.current && seq === statusOpSeqRef.current) setStatusOpBusy(false);
    }
  }

  async function handleReloadLatestCreatedConfig() {
    if (!created || formBusy || statusActionBusy) return;
    const targetId = created.instance.ID;
    const seq = ++writeActionSeqRef.current;
    pollSeq.current++;
    setWriteAction('reload');
    setStatusError('');
    try {
      const detail = await api.instance(targetId);
      if (!mountedRef.current || seq !== writeActionSeqRef.current || createdIdRef.current !== targetId) return;
      applyConfigToForm(detail.instance.Config);
      setCreated({ instance: detail.instance, status: detail.status });
      setDraftBaseRevisionId(detail.instance.CurrentRevisionID);
      setCreatedConfigKey(configKeyFromInstanceConfig(detail.instance.Config));
      setRevisionConflictBlocked(false);
      setOomBackfilledForCreated(false);
      setOomApplied(false);
      if (
        detail.status.State === 'starting' ||
        detail.status.State === 'disconnected' ||
        detail.status.State === 'unavailable'
      ) {
        setPollRestartNonce(n => n + 1);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== writeActionSeqRef.current || createdIdRef.current !== targetId) return;
      setStatusError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      if (mountedRef.current && seq === writeActionSeqRef.current) {
        setWriteAction('none');
      }
    }
  }

  async function handleSaveAndRetryCreated() {
    if (!created || formBusy || statusActionBusy || revisionConflictBlocked) return;
    setStatusError('');
    setSubmitError('');
    if (!checkBasics()) return;

    const targetId = created.instance.ID;
    const { Description: _prevDescription, ...baseConfig } = created.instance.Config;
    const trimmedDescription = description.trim();
    const savePayloadConfig: InstanceConfig = {
      ...baseConfig,
      Name: name.trim(),
      FrameworkVersionID: selectedVersionId,
      ModelPath: modelPath.trim(),
      CompanionPaths: companionPaths,
      ListenHost: direct.host,
      ListenPort: direct.port,
      APIKeyFile: apiKeyFile.trim(),
      Args: args.length ? args : null,
      Env: cleanedEnv,
      WorkingDir: workingDir.trim(),
      RestartPolicy: { ...restartPolicy },
      Autostart: autostart,
      ...(trimmedDescription ? { Description: trimmedDescription } : {}),
    };
    const baseRevisionId = draftBaseRevisionId ?? created.instance.CurrentRevisionID;
    const seq = ++writeActionSeqRef.current;
    pollSeq.current++;
    setWriteAction('save_retry');
    try {
      const updatedInstance = await api.saveInstance(targetId, {
        config: savePayloadConfig,
        base_revision_id: baseRevisionId,
        summary: oomBackfilledForCreated ? t('launchOomRetrySummary') : t('launchConfigRetrySummary'),
      });
      if (!mountedRef.current || seq !== writeActionSeqRef.current || createdIdRef.current !== targetId) return;
      const syncedConfig = restoreSubmittedSecrets(updatedInstance.Config ?? savePayloadConfig, savePayloadConfig);
      assigned.current = autoPort;
      applyConfigToForm(syncedConfig, { preserveRecommendations: true });
      setCreatedConfigKey(configKeyFromInstanceConfig(syncedConfig));
      setDraftBaseRevisionId(updatedInstance.CurrentRevisionID);
      setRevisionConflictBlocked(false);
      setOomBackfilledForCreated(false);
      setOomApplied(false);
      setCreated(prev => (prev && prev.instance.ID === targetId ? { ...prev, instance: updatedInstance } : prev));

      const nextStatus = await api.start(updatedInstance.ID, { async: true });
      if (!mountedRef.current || seq !== writeActionSeqRef.current || createdIdRef.current !== targetId) return;
      setCreated({ instance: updatedInstance, status: nextStatus });
      setPollRestartNonce(n => n + 1);
    } catch (err) {
      if (!mountedRef.current || seq !== writeActionSeqRef.current || createdIdRef.current !== targetId) return;
      if (err instanceof ApiError && err.status === 409 && err.code === 'revision_conflict') {
        setRevisionConflictBlocked(true);
        setStatusError('');
        return;
      }
      setStatusError(err instanceof ApiError ? err.message : t('requestFailed'));
      try {
        const refreshed = await api.instance(targetId);
        if (mountedRef.current && seq === writeActionSeqRef.current && createdIdRef.current === targetId) {
          setCreated({ instance: refreshed.instance, status: refreshed.status });
        }
      } catch {
        // Keep previous state and error banner.
      }
      if (mountedRef.current && seq === writeActionSeqRef.current && createdIdRef.current === targetId) {
        setPollRestartNonce(n => n + 1);
      }
    } finally {
      if (mountedRef.current && seq === writeActionSeqRef.current) {
        setWriteAction('none');
      }
    }
  }

  const hasUnsavedChangesForCreated = Boolean(
    created &&
    created.status.State === 'failed' &&
    (revisionConflictBlocked || oomBackfilledForCreated || (createdConfigKey !== null && createdConfigKey !== previewConfigKey)),
  );
  // 照着别的生产实例再开一个：密钥文件不带过来，名称和端口给一个没被占用的。
  const copiedRef = useRef('');
  useEffect(() => {
    if (!copyFrom || loadingMeta || copiedRef.current === copyFrom) return;
    copiedRef.current = copyFrom;
    void Promise.all([api.instance(copyFrom), api.instances().catch(() => ({ instances: null }))]).then(([detail, list]) => {
      if (!mountedRef.current) return;
      const cfg = detail.instance.Config, others = (list.instances ?? []).map(item => item.instance.Config).concat(cfg);
      const stem = cfg.Name.replace(/-\d+$/, '');
      let index = 2;
      while (others.some(item => item.Name === `${stem}-${index}`)) index++;
      applyConfigToForm({ ...cfg, Name: `${stem}-${index}`, ListenHost: '127.0.0.1', ListenPort: 0, APIKeyFile: '', Autostart: false });
      setAutoPort(true);
      setCopied(labelOf(detail.instance));
    }).catch(err => { if (mountedRef.current) setCopyError(err instanceof ApiError ? err.message : t('requestFailed')); });
  }, [copyFrom, loadingMeta]);

  /* 结论过期前先核对显存和内存：没变就接着用，变了才重算。提交时服务端仍会再查一遍。 */
  const host = useLiveHost(Boolean(activeRecommendation || activeEstimate) && !formBusy && !createdNonFailed && !activeResourceWarning);
  const recCards = useMemo(() => [...new Map(activeRecommendation?.tiers.flatMap(tier => tier.per_gpu ?? []).map(card => [card.stable_id || card.index, card])).values()], [activeRecommendation]);
  const recVerdict = useVerdict(activeRecommendation, recCards, host), estVerdict = useVerdict(activeEstimate, activeEstimate?.per_gpu ?? [], host);
  const recStale = useSnapshotStale(recVerdict.until, activeRecommendation?.snapshot_stale);
  const estStale = useSnapshotStale(estVerdict.until, activeEstimate?.snapshot_stale);
  const checked = snapshotBaseline?.draftKey ? { source: activeEstimate, verdict: estVerdict } : { source: activeRecommendation, verdict: recVerdict };
  baselineUntil.current = checked.source?.snapshot_ts === snapshotBaseline?.snapshotTs ? checked.verdict.until ?? 0 : 0;
  const recomputedAt = useRef(0);
  useEffect(() => {
    if (!host || formBusy || createdNonFailed || !selectedVersion) return;
    if (estVerdict.changed && draftEstimateActive && !estimateBusy) void runEstimate(selectedVersion.id, trimmedModelPath, companionPaths, trimmedWorkingDir, inputKey, draftKey, args, cleanedEnv, true);
    if (recVerdict.changed && !recLoading && Date.now() - recomputedAt.current >= RECOMPUTE_GAP_MS) {
      recomputedAt.current = Date.now();
      void runRecommend(selectedVersion.id, trimmedModelPath, companionPaths, trimmedWorkingDir, true);
    }
  }, [host]);
  const unknownArch = Boolean(activeRecommendation?.model.unknown_architecture);
  const badgeOf = (est: EstimateResponse, stale: boolean) => resolveFitBadge({
    fit: est.fit, isWsl2: est.is_wsl2, snapshotStale: stale, unknownArchitecture: unknownArch, confidence: est.confidence, calibrated: est.calibration_applied,
  });
  const badge = activeEstimate ? badgeOf(activeEstimate, estStale) : null;
  const selectedTier = activeRecommendation?.tiers.find(tier => tier.id === selectedTierId) ?? null;
  const flags = sizeFlags(selectedFramework, pickedPrepared?.context_flag);
  const argOf = (flag: string) => args.find(entry => canonicalOf(selectedVersion, entry.flag) === flag);
  const parallel = Number.parseInt(argOf(flags.parallel)?.value ?? '', 10) || selectedTier?.concurrency || 1;
  const lastFit = useRef<'good' | 'warn' | 'bad'>('good');
  if (badge) lastFit.current = badge.cls;
  const drawn = Boolean(activeEstimate || estimateBusy);
  const ends = () => (drawn ? [root.current?.querySelector<HTMLElement>('.tier-row[aria-pressed="true"]') ?? root.current?.querySelector<HTMLElement>('[aria-controls="launch-args"]'), figure.current] : [null, null]);

  /* 提交区粘住顶部，太高时改为随页面滚动；窄屏换成吸底条。 */
  const rail = useRef<HTMLElement>(null), dock = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const view = window.visualViewport, { style } = document.documentElement;
    let sticky = true;
    const measure = () => {
      if (rail.current && !narrow) {
        const room = (view?.height || innerHeight) - (document.querySelector<HTMLElement>('.app-nav')?.offsetHeight || 64) - 36, tall = rail.current.offsetHeight;
        if (sticky && tall > room) sticky = false;
        else if (!sticky && tall <= room - 20) sticky = true;
        rail.current.classList.toggle('is-sticky', sticky);
      }
      const typing = view ? innerHeight - view.height > 150 : false;
      dock.current?.classList.toggle('is-keyboard-open', typing);
      style.setProperty('--sticky-bar-h', dock.current && !typing ? `${dock.current.offsetHeight}px` : '0px');
    };
    measure();
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    for (const part of [rail.current, dock.current]) if (part) watch?.observe(part);
    window.addEventListener('resize', measure);
    view?.addEventListener('resize', measure);
    return () => {
      watch?.disconnect();
      window.removeEventListener('resize', measure);
      view?.removeEventListener('resize', measure);
      style.setProperty('--sticky-bar-h', '0px');
    };
  }, [narrow]);
  const failed = created?.status.State === 'failed';
  /* 模型标识：默认跟着服务名变。被占时先留空，启动成功后再换。 */
  const shownID = modelID ?? name.trim(), models = forward.info?.models ?? [];
  const ownedBy = (id: string) => { const own = id ? ownerOf(models, id) : undefined; return own && own.instance_id !== created?.instance.ID ? own : undefined; };
  const nameOfID = (id: string) => names.get(id) ?? t('otherInstance');
  const own = ownedBy(shownID), idOwner = own && nameOfID(own.instance_id), idWrong = idOwner ?? (shownID ? idProblem(shownID, [shownID], 0) : '');
  const takeable = created?.status.State === 'running' ? ownedBy(wantedID) : undefined;
  const unnamed = [own, takeable].some(item => item && !names.has(item.instance_id));
  useEffect(() => {
    if (unnamed) void api.instances().then(({ instances }) => { if (mountedRef.current) setNames(new Map(instances.map(({ instance }) => [instance.ID, labelOf(instance)]))); }, () => {});
  }, [unnamed]);
  useUnsaved(touched && (!created || failed));

  const panelOpen = preparing && strata && strataModels.families.length > 0;
  const startPrepare = (request: () => Promise<StrataJob>) => {
    setStrataError('');
    return strataJobs.start(request, job => {
      setPreparing(false);
      notice.show(t('strataStarted', { name: job.title }));
    });
  };

  /* ---------- 提交区的按钮：第一个是主要的，窄屏时放进吸底条 ---------- */
  interface Action { id: string; label: string; primary: boolean; disabled: boolean; verb?: string; run: () => void }
  const warning = activeResourceWarning?.detail, warned = warning?.estimate;
  const preferRecalc = Boolean(activeResourceWarning && (!warned?.fit || warning?.snapshot_stale));
  const actions: Action[] = [];
  if (activeResourceWarning) {
    const recalc: Action = { id: 'recalc', label: t('launchRecalculateRec'), primary: preferRecalc, verb: 'refresh', disabled: formBusy || recLoading || estimateBusy, run: handleManualRecommend };
    const go: Action = { id: 'ignore', label: t(submitting ? 'launchSubmitting' : 'launchIgnoreResourceWarning'), primary: !preferRecalc, disabled: formBusy || !selectedVersion, run: () => guarded(() => void submitLaunch(true)) };
    actions.push(...(preferRecalc ? [recalc, go] : [go, recalc]));
  } else {
    if (failed) {
      actions.push(hasUnsavedChangesForCreated
        ? { id: 'retry', label: t(savingAndRetrying ? 'launchSavingAndRetrying' : 'launchSaveAndRetryBtn'), primary: true, disabled: statusActionBusy || formBusy || revisionConflictBlocked, run: () => guarded(() => void handleSaveAndRetryCreated()) }
        : { id: 'restart', label: t('launchRestartBtn'), primary: true, verb: 'refresh', disabled: statusActionBusy || formBusy, run: () => void handleRestartCreated() });
    }
    actions.push({ id: 'submit', label: t(submitting ? 'launchSubmitting' : created ? 'launchAnother' : 'launchSubmit'), primary: !created, disabled: formBusy || !selectedVersion, run: () => guarded(() => void submitLaunch(false)) });
  }
  const button = (action: Action, cls = '') => <button key={action.id} type={action.id === 'submit' && !created ? 'submit' : 'button'} class={`btn${action.primary && !panelOpen ? ' primary' : ''}${cls}`}
    data-verb={action.verb} disabled={action.disabled} onClick={action.id === 'submit' && !created ? undefined : action.run}>{action.label}</button>;

  /* ---------- 左边：模型权重、推理框架、推荐配置、其余配置 ---------- */
  const scanning = !scanLoaded || strata && strataModels.loading, hasModels = modelGroups.length > 0, listed = modelGroups.some(group => group.models.some(item => item.path === modelPath));
  const byHand = !scanning && (!hasModels || manualModel || Boolean(modelPath) && !listed);
  const link = (path: string, label: string, cls = 'accent-link') => <a class={cls} href={path} onClick={e => { e.preventDefault(); navigateTo(path); }}>{label}</a>;
  const meta = activeRecommendation?.model;
  const facts = meta ? [meta.architecture || t('recModelArchUnknown'), meta.is_moe ? t('recModelMoE', { used: meta.experts_used ?? 0, total: meta.expert_count ?? 0 }) : t('recModelDense'),
    meta.layer_count > 0 && t('recModelLayersValue', { count: meta.layer_count }), meta.max_context_length && t('recModelMaxCtx', { count: meta.max_context_length }), t('recModelTotalBytes', { size: formatBytes(meta.total_weight_bytes) })] : [];
  const parts: [string, number][] = meta ? [[t('recModelNonExpertBytes'), meta.non_expert_bytes], [t('recModelRoutedExpertBytes'), meta.routed_expert_bytes], [t('recModelVisionBytes'), meta.vision_bytes], [t('recModelCompanionBytes'), meta.companion_bytes]] : [];
  const notes = [
    (activeRecommendation?.is_wsl2 || activeEstimate?.is_wsl2) && t('recEnvWsl2Warn'), (activeRecommendation && recStale || activeEstimate && estStale) && t('recEnvStaleWarn'),
    unknownArch && t('recEnvUnknownArchWarn'), ...(meta?.warnings ?? []), ...(activeRecommendation?.warnings ?? []),
  ].filter((note): note is string => Boolean(note));
  const fold = (id: FoldID) => ({ id: `launch-${id}`, open: Boolean(folds[id]), onToggle: (open: boolean) => setFolds(now => ({ ...now, [id]: open })) });
  const context = argOf(flags.context), slots = argOf(flags.parallel), extra = args.length - (context ? 1 : 0) - (slots ? 1 : 0);
  const argSummary = [context && `${t('recTierContext')} ${argText(context)}`, slots && `${t('recTierConcurrency')} ${argText(slots)}`, extra > 0 && t(context || slots ? 'moreArgs' : 'someArgs', { count: extra })].filter(Boolean).join(' · ') || t('none');
  const exposed = !apiKeyFile.trim() && !isLoopback(direct.host), llama = selectedFramework === 'llama.cpp', kt = selectedFramework === 'ktransformers';
  const setCompanions = (text: string) => {
    if (formBusy) return;
    if (text.split('\n').map(line => line.trim()).filter(Boolean).join('\n') !== companionPathsKey) invalidateRecommendationsForInputChange();
    if (kt) setKtWeightPath(text); else setLlamaCompanionsText(text);
  };
  const missingCompanion = matchedCompanionMissing.length > 0 && <div class="banner warn span-full" role="status"><div class="banner-body">{t('launchCompanionMissingShardsWarn', { shards: matchedCompanionMissing.join('、') })}</div></div>;
  const diff = warning && !warning.snapshot_stale && (warning.previous_free_vram_bytes > 0 || warning.delta_bytes);
  const gpu = tightest(activeEstimate);

  return <main class="page-body" aria-label={t('launchTitle')}><div ref={root} class="launch">
    <div class="page-head"><div class="page-head-main"><h1>{t('launchTitle')}</h1></div></div>
    <div class="route-urgent-slot stack-sm">
      {metaError && <div class="banner bad" role="alert"><div class="banner-head"><div class="banner-body">{metaError}</div><button type="button" class="btn" data-verb="refresh" onClick={() => void loadMetadata()}>{t('retry')}</button></div></div>}
      {copyError && <div class="banner warn" role="status"><div class="banner-body">{t('launchCopyFailed', { reason: copyError })}</div></div>}
      {copied && <div class="banner accent" role="status"><div class="banner-title">{t('launchCopied', { name: copied })}</div><div class="banner-body">{t('launchCopiedNote')}</div></div>}
      {created && <CreatedPanel created={created} diagnosis={oomDiagnosis} applied={oomApplied} busy={statusActionBusy || formBusy} conflict={revisionConflictBlocked} reloading={reloadingLatestConfig} error={statusError}
        onStop={() => void handleStopLoading()} onRestart={() => void handleRestartCreated()} onReload={() => void handleReloadLatestCreatedConfig()} onApply={handleApplyOomSuggestions} onNavigate={navigateTo}
        onChangePort={() => void handleRestartCreated(true)} take={takeable ? { id: takeable.model_id, run: () => setMove({ from: [takeable], to: labelOf(created.instance), idle: false }) } : undefined} />}
    </div>
    <form class="launch-grid" noValidate onSubmit={handleSubmit} onInput={() => setTouched(true)} onChange={() => setTouched(true)}>
      <div class="launch-main">
        <section class="pick" aria-label={t('modelWeights')}><div class="pick-head"><h2>{t('modelWeights')}</h2>
          {scannedDirs.length > 0 && <button type="button" class="btn ghost sm" data-verb="refresh" disabled={formBusy || rescanning} onClick={() => void loadScannedModels(true)}>{t(rescanning ? 'scanning' : 'launchModelRescan')}</button>}</div>
          {(scanning || hasModels) && <select id="launch-model-select" class="select" aria-label={t('launchModelSelectLabel')} value={byHand ? MANUAL : modelPath} disabled={formBusy || scanning} onChange={e => chooseModel(e.currentTarget.value)}>
            <option value="" disabled>{t(scanning ? 'launchModelScanning' : 'launchModelSelectPlaceholder')}</option>
            {modelGroups.map(({ format, models }) => <optgroup key={format} label={format === 'gguf' ? 'GGUF' : format === 'hf' ? 'Hugging Face' : t('strataPreparedGroup')}>
              {models.map(model => <option key={model.path} value={model.path} disabled={model.off && model.path !== modelPath}>{model.label}</option>)}</optgroup>)}
            {hasModels && <option value={MANUAL}>{t('launchModelManual')}</option>}</select>}
          <Disclosure open={byHand}><div class={hasModels ? 'by-hand' : undefined}><input id="launch-model-path" class="input mono" type="text" aria-label={t('launchModelPath')} value={modelPath} disabled={formBusy}
            placeholder={t(PATH_HINTS[preferredFormat])} onInput={e => handleModelPathChange(e.currentTarget.value)} /></div></Disclosure>
          {scanLoaded && !scanFailed && scannedDirs.length === 0 && <p class="model-meta">{t('launchModelNoDirsHint')}{link('/settings#models', t('launchModelGoToSettings'))}</p>}
          <div class={strata ? 'row-between model-foot' : undefined}>{meta ? <p class="model-meta facts">{facts.map(fact => fact && <span key={fact}>{fact}</span>)}
            <HelpTip label={t('modelDetail')}><dl class="plain-kv">{meta.attention_kind && <div><dt>{t('recModelAttention')}</dt><dd>{meta.attention_kind}</dd></div>}
              {parts.map(([label, bytes]) => bytes > 0 && <div key={label}><dt>{label}</dt><dd class="num">{formatBytes(bytes)}</dd></div>)}</dl></HelpTip></p>
            : strata && <p class="model-meta">{pickedPrepared && t('strataModelFacts', { family: strataModels.families.find(item => item.id === pickedPrepared.family)?.title ?? pickedPrepared.family, engine: t(pickedPrepared.shape ? 'strataOwnEngine' : 'strataMainEngine') })}</p>}
            {strata && Boolean(selectedVersion) && <button type="button" class="btn ghost sm" aria-expanded={panelOpen} aria-controls="strata-prepare" disabled={formBusy || strataModels.loading} onClick={() => setPreparing(!panelOpen)}>{t(panelOpen ? 'collapse' : 'strataPrepare')}</button>}</div>
          {strata && pickedPrepared && !usable(pickedPrepared) && <div class="banner warn gap-top" role="status"><div class="banner-body">{t(pickedPrepared.files_missing ? 'strataFilesMissingWarn' : 'strataEngineMissingWarn')}</div></div>}
          {strata && strataModels.loading && scanLoaded && <p class="model-meta" role="status">{t('strataLoading')}</p>}
          {strata && (strataModels.error || strataError) && <div class="banner bad gap-top" role="alert"><div class="banner-head"><div class="banner-body">{strataError || strataModels.error}</div>
            {!strataError && <button type="button" class="btn" data-verb="refresh" onClick={() => void strataModels.reload()}>{t('retry')}</button>}</div></div>}
          <Disclosure open={panelOpen} id="strata-prepare">{panelOpen && <StrataPrepare version={strataVersionId} families={strataModels.families} prepared={strataModels.prepared} dirs={scannedDirs} busy={strataJobs.busy || formBusy}
            settingsLink={link('/settings#models', t('launchModelGoToSettings'), 'btn')} onStart={startPrepare} />}</Disclosure>
          <Disclosure open={strata && strataJobs.jobs.length > 0}><div class="prepare-tasks"><StrataTasks state={strataJobs} onError={setStrataError} /></div></Disclosure>
          {Boolean(matchedMainModel?.missing_shards?.length) && <div class="banner warn gap-top" role="status"><div class="banner-body">{t('launchModelMissingShardsWarn', { count: matchedMainModel!.missing_shards!.length, shards: matchedMainModel!.missing_shards!.join('、') })}</div></div>}
        </section>

        <section class="pick" aria-label={t('frameworkSelectLabel')}><div class="pick-head"><h2>{t('frameworkSelectLabel')}</h2>{link('/frameworks', t('launchManageFrameworks'), 'btn ghost sm')}</div>
          <div class="fw-grid" role="group" aria-label={t('launchFrameworkSection')}>{providers.map(provider => {
            const own = readyByFramework.get(provider.id) ?? [], fits = !pickedFormat || loads(provider.id, pickedFormat);
            return <button key={provider.id} type="button" class={`fw-card${own.length && fits ? '' : ' is-off'}`} aria-pressed={selectedFramework === provider.id} disabled={formBusy} onClick={() => { if (provider.id !== selectedFramework) requestSwitch(provider.id); }}>
              <span class="fw-card-name">{provider.name}</span><span class="fw-card-meta">{loadingMeta ? ' ' : !own.length ? t('launchNoReadyShort') : !fits ? t(NEEDS[formatFor(provider.id)]) : own.length > 1 ? t('launchReadyCount', { count: own.length }) : own[0].version}</span></button>;
          })}</div>
          <Disclosure open={readyVersions.length > 1}><div class="inline-field"><label for="launch-framework-version">{t('framework')}</label>
            <select id="launch-framework-version" class="select" value={selectedVersionId} disabled={formBusy} onChange={e => requestSwitch(selectedFramework, { versionId: e.currentTarget.value })}>
              {readyVersions.map(fw => <option key={fw.id} value={fw.id}>{fw.framework} {fw.version} · {fw.install_root || fw.binary_path}</option>)}</select></div></Disclosure>
          {!loadingMeta && !metaError && readyVersions.length === 0 && <div class="banner warn gap-top" role="status"><div class="banner-head"><div class="banner-body">{t('launchNoReadyVersions')}</div>{link('/frameworks', t('launchGoToFrameworks'), 'btn')}</div></div>}
        </section>

        <section class="pick" aria-label={t('recSectionTitle')}><div class="pick-head"><h2>{t('recSectionTitle')}</h2>
          <button type="button" class="btn ghost sm" data-verb="refresh" disabled={formBusy || !selectedVersion || !trimmedModelPath || recLoading} onClick={() => { setPulse(n => n + 1); handleManualRecommend(); }}>{t(recLoading ? 'recCalculating' : 'recCalcButton')}</button></div>
          {!activeRecommendation && !recError && <p class="soft">{t(recLoading ? 'recCalculating' : 'recNeedInputHint')}</p>}
          {recError && <div class="banner warn" role="status"><div class="banner-body">{recError}</div></div>}
          <TierList recommendation={activeRecommendation} stale={recStale} selected={selectedTierId} tweaked={baseTier} confirmFirst={handEdited} disabled={formBusy} quiet={Boolean(activeEstimate)} onAdopt={handleAdoptTier} />
          {notes.length > 0 && <div class="tier-notes" role="status">{notes.map(note => <p key={note} class="field-hint warn-fg">{note}</p>)}</div>}
        </section>

        <div class="fold-list">
          <Fold {...fold('args')} keep title={t('launchArgsSection')} summary={argSummary}><div class="fold-body">
            <ArgTable prefix="launch-" args={args} framework={selectedVersion} engine={strata ? pickedPrepared?.engine : undefined} disabled={formBusy} error={argError} onError={setArgError} onChange={changeArgs} pending={pendingArg} /></div></Fold>
          <Fold {...fold('access')} title={t('address')} summary={<>{autoPort ? t('autoPort') : <span class="mono">{listenHost || t('none')}:{listenPort || t('none')}</span>}<span class={exposed ? 'warn-fg' : ''}>{apiKeyFile.trim() ? ` · ${t('keyFileSet')}` : exposed ? ` · ${t('keyFileExposed')}` : ''}</span></>}>
            <div class="fold-body field-grid">
              <div class="span-full"><label class="check-row"><input id="launch-auto-port" type="checkbox" checked={autoPort} disabled={formBusy} onChange={e => toggleAutoPort(e.currentTarget.checked)} />{t('autoPort')}</label>
                <Disclosure open={!autoPort}><div class="field-grid own-addr">
                  <TextField id="launch-listen-host" label={t('listenHost')} value={listenHost} disabled={formBusy} onInput={setListenHost} />
                  <TextField id="launch-listen-port" label={t('listenPort')} type="number" min={1} max={65535} value={listenPort || ''} disabled={formBusy} onInput={value => setListenPort(Number.parseInt(value, 10) || 0)} /></div></Disclosure></div>
              <TextField id="launch-api-key-file" label={t('keyFilePath')} wide value={apiKeyFile} placeholder={t('launchApiKeyFilePlaceholder')} hint={t('keyFileHint')} disabled={formBusy} onInput={setApiKeyFile} />
              {showKeyLogWarning && <div class="banner warn span-full" role="status"><div class="banner-body">{t('launchApiKeyLogWarning')}</div></div>}</div></Fold>
          {(llama || kt) && <Fold {...fold('companion')} title={t('companionPaths')} mono={Boolean(companionPaths)} summary={companionPaths?.map(fileName).join('、') || t(kt ? 'companionFollowsMain' : 'companionNone')}>
            <div class="fold-body field-grid">
              {llama && mmprojCandidates.length > 0 && <div class="field span-full"><label for="launch-mmproj-select">{t('launchCompanionSelectLlamaLabel')}</label>
                <select id="launch-mmproj-select" class="select" value="" disabled={formBusy} onChange={e => {
                  const chosen = e.currentTarget.value.trim(), now = llamaCompanionsText.split('\n').map(line => line.trim()).filter(Boolean);
                  if (chosen && !now.includes(chosen)) setCompanions([...now, chosen].join('\n'));
                }}><option value="">{t('launchCompanionSelectPlaceholder')}</option>{mmprojCandidates.map(item => <option key={item.path} value={item.path}>{formatModelOptionLabel(item)}</option>)}</select></div>}
              {llama && <div class="field span-full"><label for="launch-companions">{t('companionPathsLlama')}</label>
                <textarea id="launch-companions" class="textarea mono" value={llamaCompanionsText} placeholder={t('companionPathsHint')} disabled={formBusy} onInput={e => setCompanions(e.currentTarget.value)} /></div>}
              {kt && ktCandidates.length > 0 && <div class="field span-full"><label for="launch-kt-weight-select">{t('launchCompanionSelectKTLabel')}</label>
                <select id="launch-kt-weight-select" class="select" value={ktCandidates.some(item => item.dirPath === ktWeightPath.trim()) ? ktWeightPath.trim() : ''} disabled={formBusy}
                  onChange={e => { const chosen = e.currentTarget.value.trim(); if (chosen && chosen !== ktWeightPath.trim()) setCompanions(chosen); }}>
                  <option value="">{t('launchCompanionSelectPlaceholder')}</option>{ktCandidates.map(item => <option key={item.dirPath} value={item.dirPath}>{formatKTDirOptionLabel(item)}</option>)}</select></div>}
              {kt && <TextField id="launch-kt-weight" label={t('companionPathsKT')} wide value={ktWeightPath} hint={t('companionPathsKTHint')} disabled={formBusy} onInput={setCompanions} />}
              {missingCompanion}</div></Fold>}
          <Fold {...fold('other')} title={t('otherConfigTitle')} summary={[description.trim(), policySummary(restartPolicy), cleanedEnv.length > 0 && t('envCount', { count: cleanedEnv.length })].filter(Boolean).join(' · ')}>
            <div class="fold-body stack">
              <div class="field-grid"><TextField id="launch-description" label={t('launchDescriptionLabel')} value={description} disabled={formBusy} onInput={setDescription} />
                <TextField id="launch-working-dir" label={t('workingDir')} value={workingDir} placeholder={t('launchWorkingDirPlaceholder')} disabled={formBusy} onInput={value => {
                  if (value.trim() !== trimmedWorkingDir) invalidateRecommendationsForInputChange();
                  setWorkingDir(value);
                }} /></div>
              <PolicyFields prefix="launch-" policy={restartPolicy} disabled={formBusy} onChange={(field, raw) => (field === 'UMask' ? updatePolicyUMask(raw) : updatePolicyNumber(field, raw))} />
              <p class="field-hint">{t('launchPolicyAutoHint')}</p>
              <div role="group" aria-label={t('envSectionTitle')}><span class="field-label">{t('envSectionTitle')}</span><EnvFields list={envList} disabled={formBusy} hint={t('launchEnvHint')} onChange={changeEnv} /></div></div></Fold>
        </div>
      </div>

      {narrow ? null : <div class="link-box"><LaunchLink n={parallel} fit={lastFit.current} token={`${selectedTierId ?? baseTier}|${lastFit.current}|${parallel}|${drawn}|${selectedFramework}`} pulse={pulse} ends={ends} /></div>}

      <aside ref={rail} class="estimate-rail" aria-label={t('launchRail')}>
        <TextField id="launch-name" label={t('launchInstanceName')} value={name} placeholder={t('launchInstanceNameHint')} disabled={formBusy} onInput={setName} />
        {!failed && <div class="field"><label for="launch-model-id">{t('modelIdsOptional')}</label>
          <input id="launch-model-id" class="input mono" value={shownID} placeholder={t('launchModelPlaceholder')} autocomplete="off" spellcheck={false} disabled={formBusy} aria-invalid={idWrong ? true : undefined} aria-describedby="launch-model-id-hint"
            onInput={e => { setModelID(e.currentTarget.value.trim()); setWantedID(''); }} />
          <span id="launch-model-id-hint" class={`field-hint${idWrong ? ' warn-fg' : ''}`}>{idOwner ? t('launchModelTaken', { name: idOwner }) : idWrong || t(shownID ? 'launchModelHint' : 'launchModelEmpty')}</span>
          {idOwner && <div><button type="button" class="btn ghost sm" data-verb="cancel" disabled={formBusy} onClick={() => { setWantedID(shownID); setModelID(''); document.getElementById('launch-model-id')?.focus({ preventScroll: true }); }}>{t('launchModelClear')}</button></div>}</div>}
        <EstimateFigure figure={figure} estimate={activeEstimate} badge={badge} busy={estimateBusy} error={estimateError} tier={selectedTier} />
        {activeResourceWarning && <div class="banner warn" role="alert">
          <div class="banner-title">{diff && warning.delta_bytes < 0 ? t('launchFreeDropped', { size: formatBytes(-warning.delta_bytes) }) : t('launchResourceChangedTitle')}</div>
          {activeResourceWarning.message && <div class="banner-body">{activeResourceWarning.message}</div>}
          {warning?.snapshot_stale ? <div class="banner-body">{t('launchResourceSnapshotStale')}</div>
            : diff ? <div class="banner-body num">{t('launchResourceChangedDiff', { prev: formatBytes(warning.previous_free_vram_bytes), curr: formatBytes(warning.current_free_vram_bytes) })}</div>
            : warning && warning.current_free_vram_bytes > 0 && <div class="banner-body num">{t('launchResourceCurrentFree', { curr: formatBytes(warning.current_free_vram_bytes) })}</div>}
          {!warning?.snapshot_stale && Boolean(warning?.per_gpu_changes?.length) && <ul class="banner-sublist">{warning!.per_gpu_changes!.map(change => <li key={change.stable_id} class="num">{t('launchResourceChangedPerGpuLine', {
            gpu: change.name || change.stable_id, prev: formatBytes(change.previous_free_vram_bytes), curr: formatBytes(change.current_free_vram_bytes), delta: formatSignedBytes(change.delta_bytes) })}</li>)}</ul>}
          {warned && warned !== activeEstimate && <><div class="banner-body num">{t('launchResourceChangedEstimate', { vram: formatBytes(warned.usage.vram_total_bytes), ram: formatBytes(warned.usage.ram_total_bytes), fit: badgeOf(warned, warned.snapshot_stale || Boolean(warning?.snapshot_stale)).label })}</div>
            {warned.warnings?.map(text => <p key={text} class="field-hint">{text}</p>)}<EvictionNote eviction={warned.eviction} unmanagedBytes={warned.unmanaged_vram_bytes} /></>}</div>}
        <label class="check-row"><input id="launch-autostart" type="checkbox" checked={autostart} disabled={formBusy} onChange={e => setAutostart(e.currentTarget.checked)} />{t('launchAutostartLabel')}</label>
        {submitError && <div class="banner bad" role="alert"><div class="banner-body">{submitError}</div></div>}
        {(narrow ? actions.slice(1) : actions).length > 0 && <div class="stack-sm">{(narrow ? actions.slice(1) : actions).map(action => button(action, action.primary ? ' lg' : ''))}</div>}
        <div><button type="button" class="btn ghost sm" aria-expanded={Boolean(previewResult || previewError)} aria-controls="launch-preview" disabled={formBusy || previewBusy || !selectedVersion}
          onClick={() => { if (previewResult) setPreviewResult(null); else void handlePreview(); }}>{t(previewBusy ? 'launchPreviewing' : previewResult ? 'launchPreviewHide' : 'launchPreviewButton')}</button>
          <Disclosure open={Boolean(previewResult || previewError)} id="launch-preview"><div class="gap-top">{previewError ? <div class="banner warn" role="status"><div class="banner-body">{previewError}</div></div> : <pre class="well">{previewResult?.command}</pre>}</div></Disclosure></div>
      </aside>
      {narrow && <div ref={dock} class="mobile-sticky-bar is-active"><div class="stack-xs"><div class="row">{badge && <span class={`badge ${badge.cls}`}>{badge.label}</span>}<strong class="num">{activeEstimate ? formatBytes(activeEstimate.usage.vram_total_bytes) : t('estimateNone')}</strong></div>
        {gpu && <span class="soft num dock-room">GPU {gpu.index} {roomText(gpu)}</span>}</div>{button(actions[0])}</div>}
    </form>
    {notice.node}

    <ModalFrame open={switching !== null} label={t('launchSwitchTitle')}>{switching && <>
      <h2>{t('launchSwitchTitle')}</h2>
      <p>{t('launchSwitchBody', { flags: switching.dropped.join('、') })}</p>
      <div class="modal-actions"><button type="button" class="btn" onClick={() => setSwitching(null)}>{t('cancel')}</button>
        <button type="button" class="btn primary" onClick={() => commitSwitch(switching)}>{t(switching.versionId ? 'launchSwitchVersion' : 'launchSwitchFramework')}</button></div></>}
    </ModalFrame>
    {pendingDialog}
    <MoveDialog move={move} nameOf={nameOfID} busy={moving} onCancel={() => setMove(null)} onConfirm={() => void takeModel()} />
  </div></main>;
}
