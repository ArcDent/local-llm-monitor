package api

import (
	"log/slog"
	"reflect"
	"strings"
	"testing"
	"unicode"

	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/strata"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/unitgen"
)

func TestTaskSteps(t *testing.T) {
	for _, direction := range []string{"switch", "restore"} {
		if got := switchTask(takeover.SwitchJob{Direction: direction, State: "external_restored"})["state"]; got != "rolled_back" {
			t.Error(direction, got)
		}
	}
	check := func(kind, code string, item object) {
		t.Helper()
		if !strings.ContainsFunc(item["step"].(string), func(r rune) bool { return unicode.Is(unicode.Han, r) }) {
			t.Errorf("%s 的 %s 没有中文说明：%v", kind, code, item)
		}
	}
	for _, dir := range []string{"switch", "restore"} {
		for _, step := range strings.Fields("prepare render stop wait_port start ownership health cmdline auth text image enable disable refresh_chain") {
			check(dir, step, switchTask(takeover.SwitchJob{Direction: dir, Step: step}))
			back := switchTask(takeover.SwitchJob{Direction: dir, Step: "rollback_" + step})
			if back["state"] != "rolling_back" || back["step"] != "回退中："+taskStep("takeover", step) {
				t.Error(back)
			}
		}
	}
	for _, code := range strings.Fields("prepare restart listen verify rollback") {
		check("adopt", code, adoptTask(&entry.Adoption{Step: code}))
	}
	for _, code := range strings.Fields("queued downloading verifying extracting installing registering done completed failed cancelled cancelling venv resolve download install") {
		check("download", code, downloadTask(framework.DownloadJob{State: code}))
	}
	for _, code := range strings.Fields("queued engine preparing done failed cancelled interrupted") {
		check("prepare", code, prepareTask(strata.Job{State: code}))
	}
	for title, want := range map[string]string{"Downloading weights": "正在下载权重", "Checking hardware": "正在检查这台机器", "Writing config": "正在生成模型配置", "Preparing the model": "正在处理模型", "other": "other"} {
		if got := prepareTask(strata.Job{State: "preparing", StepTitle: title})["step"]; got != want {
			t.Error(title, got)
		}
	}
	for _, kind := range []string{"takeover", "restore", "adopt", "download", "prepare"} {
		if got := taskStep(kind, "rollback_unknown"); got != "rollback_unknown" {
			t.Error(kind, got)
		}
	}
}

func TestSystemFields(t *testing.T) {
	const desc = "上下文 token 数，0 表示从模型权重读取"
	if got := paramsOf(framework.FrameworkVersion{ProbeResult: framework.ProbeResult{Capabilities: map[string]framework.ParamDef{"--ctx-size": {Description: desc}}}})[0]["description"]; got != desc {
		t.Fatal(got)
	}
	// 列出转换时看过的内部字段，包括有意不返回的字段。
	for _, tc := range []struct {
		value  any
		fields string
	}{
		{framework.RegisterRequest{}, "Framework BinaryPath InstallRoot LibPaths Source"},
		{framework.FrameworkVersion{}, "ID Framework BinaryPath RealPath LibPaths BinaryDigest InstallKind InstallRoot DigestVersion Components Source ProbeResult ProbeStatus ProbeError CreatedAt UpdatedAt"},
		{framework.ProbeResult{}, "Version Capabilities KnownCount UnknownFlags RemovedEnvVars"},
		{framework.UnknownFlag{}, "Flag TakesValue RemoteEditable Description"},
		{framework.ParamDef{}, "Canonical Aliases Negated ValueType NumberFormat OptionalValue Variadic Arity Ordered Deprecated EnumValues Min Max Repeatable Common Protected RemoteEditable Conflicts HardwareReq Description Layer Engines"},
		{framework.RefreshDiff{}, "Changed Version AddedFlags RemovedFlags AffectedInstances"},
		{framework.Discovery{}, "Truncated Candidates"},
		{framework.DiscoveredFramework{}, "Framework InstallKind InstallRoot Version Components BinaryPath RealPath Sources LibPaths Registered RegisteredID RegisteredVersion RunningPIDs"},
		{framework.FrameworkDirInfo{}, "Dir DefaultDir IsCustom"},
		{framework.DownloadRequest{}, "Framework Tag AssetID Version IndexPreset CustomIndexURL ConfirmCustomIndex"},
		{framework.DownloadJob{}, "Framework RepairVersionID StageMarker CleanupPending SourceSummary ID Tag AssetID AssetName CompanionAssetName TargetDir State StageDetail DownloadedBytes TotalBytes MainSHA256OK CompanionSHA256OK FrameworkVersionID Error CreatedAt UpdatedAt FinishedAt Progress"},
		{framework.ReleaseList{}, "Framework IndexPresets Cached FetchedAt Releases"},
		{framework.IndexPreset{}, "ID Name URL"},
		{framework.ReleaseInfo{}, "Installable UnavailableReason Recommended Components WheelSummary Tag Name Prerelease PublishedAt HTMLURL Assets"},
		{framework.AssetFile{}, "ID Name Size Digest HasDigest url"},
		{framework.ReleaseAsset{}, "AssetFile Backend Recommended RecommendReason CompanionAsset TotalSize Installable UnavailableReason"},
		{modelmeta.ScanResult{}, "Models Warnings Truncated"},
		{modelmeta.ScannedModel{}, "Dir Path Format Role SizeBytes ShardCount MissingShards"},
		{instance.ArgEntry{}, "Flag Value Values"}, {unitgen.EnvPair{}, "Key Value"},
		{strata.Request{}, "VersionID Family Model TargetDir SourceDir Label Context Vision Mirror"},
		{strata.Job{}, "ID VersionID Family Model Title State Step StepTitle Label DoneBytes TotalBytes Warnings Error Hint ConfigPath CreatedAt UpdatedAt FinishedAt"},
		{strata.Models{}, "Families Prepared"},
		{strata.Family{}, "ID Title By About License Shape Ready EngineBytes Contexts DefaultContext Models"},
		{strata.Prepared{}, "ConfigPath Name Family Model Title Custom Engine ContextFlag Shape EngineReady FilesMissing PreparedAt"},
		{strata.ScanResult{}, "Builds Unsupported Problems"},
		{strata.Build{}, "Family Model Title Custom Ready DownloadBytes Files Missing"},
		{strata.File{}, "Missing Path Verified"}, {strata.Missing{}, "Name Bytes Role"}, {strata.Unsupported{}, "Path Arch Reason"},
		{takeover.DiscoveredService{}, "PID Mode UnitName TakeoverEligible IneligibleReason ListenHost ListenPort Models BinaryPath LibPaths WorkingDir APIKeyFile"},
		{takeover.Proposal{}, "ID SourceDigest Preview ExpiresAt"},
		{takeover.TakeoverPreview{}, "Config BinaryPath LibPaths ExternalFieldChecks ModelArgDiffs Blockers IgnoredDirectives Equivalent"},
		{takeover.FieldCheck{}, "Flag Expected Actual Source"}, {takeover.ConfirmRequest{}, "ProposalID ConfirmDiffs HealthTimeoutSec"},
		{takeover.SwitchJob{}, "ID ProposalID Direction SourceUnit TargetUnit InstanceID SourceWasEnabled ListenHost ListenPort State Step ErrorMessage TailLogs CreatedAt UpdatedAt FinishedAt"},
		{entry.Config{}, "Enabled Listen TLSCert TLSKey KeyFile"},
		{entry.Adoption{}, "InstanceID Listen State Step FailedStep Error StartedAt FinishedAt"},
		{telemetry.GPUPreference{}, "Note Monitored ProcessFilter"}, {telemetry.GPUPreferencePatch{}, "Note Monitored ProcessFilter"},
		{telemetry.HostGPUCard{}, "GPUInfo GPUPreference Processes ManagedInstances"},
	} {
		typ := reflect.TypeOf(tc.value)
		t.Run(typ.String(), func(t *testing.T) {
			var got []string
			for i := range typ.NumField() {
				got = append(got, typ.Field(i).Name)
			}
			if strings.Join(got, " ") != tc.fields {
				t.Errorf("请核对管理 API 字段转换：%v", got)
			}
		})
	}
}

func TestRecommendationFields(t *testing.T) {
	e := recommend.EvictionSuggestion{Instances: []recommend.EvictionCandidate{{}}}
	for _, pair := range []struct {
		src any
		out object
	}{
		{recommend.RecommendationResponse{}, recommendationOf(recommend.RecommendationResponse{})},
		{recommend.EstimateResponse{}, estimateOf(recommend.EstimateResponse{})},
		{recommend.RecommendationTier{}, tierOf(recommend.RecommendationTier{})},
		{recommend.ModelMetaSummary{}, recommendationOf(recommend.RecommendationResponse{})["model"].(object)},
		{recommend.ResourceUsageBreakdown{}, usageOf(recommend.ResourceUsageBreakdown{})},
		{recommend.PerGPUAllocation{}, allocationOf(recommend.PerGPUAllocation{})},
		{e, evictionOf(&e)}, {e.Instances[0], evictionOf(&e)["instances"].([]object)[0]},
	} {
		typ := reflect.TypeOf(pair.src)
		t.Run(typ.Name(), func(t *testing.T) {
			for i := range typ.NumField() {
				f := typ.Field(i)
				name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
				v, ok := pair.out[name]
				if !ok || name == "" || f.Type.Kind() == reflect.Slice && reflect.ValueOf(v).IsNil() {
					t.Errorf("请核对 %s 的字段转换或空数组", f.Name)
				}
			}
		})
	}
}

func TestForwardPathsByScope(t *testing.T) {
	s, _ := fixture(t)
	check(t, s.Store.SetSetting(t.Context(), "forward", `{"listen":"127.0.0.1:8000","tls_cert":"/demo/cert","tls_key":"/demo/tls-key","key_file":"/demo/key"}`))
	h := s.handler(address)
	for _, scope := range []string{"read", "operate", "full", "local"} {
		handler, token, host := h, "", address
		if scope == "local" {
			handler, host = s.Control(), "ctl"
		} else {
			token, _ = issue(t, s, scope, scope)
		}
		w := call(handler, "GET", "/api/v1/forward", "", token, host)
		out := expect(t, w, 200, "")
		if out["outdated"] != false {
			t.Fatal(scope, out)
		}
		for field, path := range map[string]string{"key_file": "/demo/key", "tls_cert": "/demo/cert", "tls_key": "/demo/tls-key"} {
			got, ok := out[field]
			if scope == "full" || scope == "local" {
				if got != path {
					t.Errorf("%s 未返回正确的 %s 路径", scope, field)
				}
			} else if ok || strings.Contains(w.Body.String(), path) {
				t.Errorf("%s 不应看到 %s 路径", scope, field)
			}
		}
	}
}

func TestForwardPatchAndAudit(t *testing.T) {
	s, _ := fixture(t)
	h := s.handler(address)
	token, id := issue(t, s, "手机操作", "full")
	var logs strings.Builder
	defer slog.SetDefault(slog.Default())
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	for _, op := range []string{"stop", "start", "restart"} {
		expect(t, call(h, "POST", "/api/v1/instances/demo/"+op, "", token, address), 200, "")
	}
	check(t, s.Store.SetSetting(t.Context(), "forward", `{"listen":"127.0.0.1:8000","tls_cert":"a","tls_key":"b","key_file":"c"}`))
	out := expect(t, call(h, "PUT", "/api/v1/forward", `{"listen":"127.0.0.1:8900"}`, token, address), 200, "")
	cfg, err := entry.LoadConfig(t.Context(), s.Store.DB())
	check(t, err)
	if cfg != (entry.Config{Listen: "127.0.0.1:8900", TLSCert: "a", TLSKey: "b", KeyFile: "c"}) || out["listen"] != cfg.Listen || out["suggested_listen"] != cfg.Listen || out["key_file"] != nil {
		t.Fatal(cfg, out)
	}
	for _, line := range strings.Split(strings.TrimSpace(logs.String()), "\n") {
		if !strings.Contains(line, id) || !strings.Contains(line, "手机操作") || strings.Contains(line, token) || strings.Contains(line, cfg.Listen) {
			t.Fatal("操作日志缺少身份或包含请求内容")
		}
	}
	for _, op := range []string{"/stop", "/start", "/restart", "/forward"} {
		if !strings.Contains(logs.String(), op) {
			t.Error(op)
		}
	}
	for _, op := range []string{"cancel", "retry"} {
		expect(t, call(h, "POST", "/api/v1/tasks/takeover:task/"+op, "", token, address), 409, "conflict")
	}
	out = expect(t, call(h, "POST", "/api/v1/forward/adopt", `{"instance":"demo","base_revision_id":"stale","model_ids":["chat"]}`, token, address), 409, "revision_conflict")
	if out["error"] != "生产实例的配置刚在别处改过，请重新核对后再接过地址" {
		t.Fatal(out)
	}
}
