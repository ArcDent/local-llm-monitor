package strata

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/store"
)

const fakeCatalog = `
from types import SimpleNamespace as NS
class Catalog:
    def __init__(self, **kwargs): self.strata = self
    def setup_module(self):
        return NS(FAMILIES={'family':dict(arch='qwen35moe', by='作者', shape='hy4')},
                  hy4_gguf=NS(FAMILY='family', is_build=lambda name: name=='gguf'))
    def tables(self): return None, {}
    def contexts_for(self,*a): return [8192,32768]
    def max_context(self,*a): return 8192
    def kv_gb(self,n,family): return n*512/1e9
    def model_name_of(self,*a): return 'model'
    def rows(self,hw):
        row=NS(custom=False,offered=True,family='family',model='size',id='tag',
            title='测试规格',family_title='测试系列',download_gb=2,about='',credit='',recommended=True,
            images=True,experimental=False,mem_verdict='',verdict='fits',need_ram_gb=hw['ram_gb'],
            need_vram_gb=hw['gpus'][0]['vram_gb'] if hw['gpus'] else 0,spill_gb=0)
        return [NS(custom=True), row, NS(**{**vars(row),'model':'gguf','id':'other'})]
`
const fakeScan = `
from pathlib import Path
class Registry:
    def __init__(self, setup): self.setup=setup

def scan(path, *, verify, setup, registry):
    assert verify=='size' and setup is registry.setup
    folder=Path(path)
    files=[dict(role='model',name=p.name,path=str(p),arch=p.read_text(),bytes=p.stat().st_size,
                verified='not_pinned') for p in sorted(folder.glob('*.gguf'))]
    result=dict(kind='folder',files=files,builds=[],choices=[],problems=[])
    if not files:
        result['choices']=[str(p) for p in sorted(folder.iterdir()) if p.is_dir() and any(p.glob('*.gguf'))][:40]
        result['problems']=['This folder holds several folders with model files. Choose one of them.'
                            if result['choices'] else f'No model files (.gguf or .strata) in {folder}.']
    elif len(files)>1:
        result['builds']=[dict(family='family',model='size',title='测试规格',custom=True,
                               can_start=True,files=files,missing=[])]
    else:
        result['problems']=['Strata does not know this model, or its files are a different build than any Strata publishes.']
    return result
`
const fakeSetup = `
import json, os, signal, subprocess, sys
from pathlib import Path
assert os.environ['STRATA_SOURCE']=='huggingface' and os.environ['STRATA_CONTROL_INSTALL']=='1'
assert os.environ['STRATA_UPDATE_FEED']==os.devnull and os.environ['HF_ENDPOINT']=='https://hf-mirror.com'
assert not any(k in os.environ for k in ['STRATA_ALLOW_UNPINNED','STRATA_SKIP_SHA256','HF_TOKEN','STRATA_NO_ACQUIRE'])
try: sys.audit('urllib.Request','https://www.modelscope.ai/example')
except OSError: pass
else: raise AssertionError('没有拦住备用下载来源')
assert '--no-start' in sys.argv and '--setup' in sys.argv and '--update' not in sys.argv
folder=Path(sys.argv[sys.argv.index('--data-dir')+1])
def event(name, **kw): print(json.dumps(dict(event=name,**kw)),flush=True)
print('忽略这行')
event('step',n=5,title='download')
event('warning',message='token=example')
event('progress',label='weight',done_bytes=5,total_bytes=10)
if folder.name=='cancel':
    child=subprocess.Popen([sys.executable,'-c','import signal;signal.pause()'])
    event('progress',label=str(child.pid),done_bytes=6,total_bytes=10)
    signal.pause()
if folder.name=='offline' and not (folder/'weight.part').exists():
    (folder/'weight.part').touch()
    event('error',message='could not connect to huggingface.co',hint='Set HTTPS_PROXY or use ModelScope')
    sys.exit(1)
weight=folder/'part.gguf'
if '--gguf-dir' in sys.argv: weight=Path(sys.argv[sys.argv.index('--gguf-dir')+1])/'own.gguf'
else:
    weight.touch()
    if folder.name!='no-hash': Path(str(weight)+'.done').write_text('sha256 '+'a'*64)
cfg=dict(model_name='model',exe='component:strata-hy4',args=['--model',str(weight)])
if '--context' in sys.argv: cfg['args']+=['--max-context',sys.argv[sys.argv.index('--context')+1]]
if '--custom-label' in sys.argv:
    cfg.update(custom=True,custom_source=sys.argv[sys.argv.index('--gguf-dir')+1],base_family='family',base_model='size')
path=Path(os.environ['STRATA_INSTALL_DIR'])/('strata-family-custom-test.json' if cfg.get('custom') else 'strata-tag.json')
cfg.update(log=str(path.with_suffix('.log')),cwd=str(path.parent/'control'))
path.write_text(json.dumps(cfg))
event('done',exit_code=0,run_config=str(path))
`

type fakeEngines struct{}

func (fakeEngines) EnsureStrataEngine(_ context.Context, _ framework.FrameworkVersion, shape string, progress func(int64, int64)) error {
	if shape != "hy4" {
		return errors.New("独立引擎包选择错误")
	}
	progress(2, 3)
	return nil
}
func (fakeEngines) StrataEnginePackage(context.Context, framework.FrameworkVersion, string) (int64, bool, error) {
	return 128, false, nil
}

func fixture(t *testing.T) (*Manager, Request) {
	t.Helper()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	check(err)
	db, err := store.Open(filepath.Join(root, "db", "test.db"))
	check(err)
	t.Cleanup(func() { db.Close() })
	version := framework.NewStrataPaths(filepath.Join(root, "version"))
	py, err := exec.LookPath("python3")
	check(err)
	check(os.MkdirAll(filepath.Dir(version.Python), 0700))
	check(os.Symlink(py, version.Python))
	for name, src := range map[string]string{
		"setup.py": fakeSetup, "strata_cli/launch/catalog.py": fakeCatalog,
		"strata_control/models.py": `INKLING_ARCHS=set()`,
		"strata_control/__init__.py": `from types import SimpleNamespace as NS
custom_models=NS(SUPPORTED_FAMILIES={'family'})`,
		"strata_control/model_scan.py": fakeScan,
	} {
		p := filepath.Join(version.ControlDir, name)
		check(os.MkdirAll(filepath.Dir(p), 0700))
		check(os.WriteFile(p, []byte(src), 0600))
	}
	_, err = db.DB().Exec(`INSERT INTO framework_versions VALUES('v','strata','1','/test','[]','','{}','[]','ready','',0,0);`)
	check(err)
	_, err = db.DB().Exec(`INSERT INTO framework_version_meta(version_id,install_kind,install_root) VALUES('v','bundle',?)`, version.Root)
	check(err)
	dir := filepath.Join(root, "models")
	check(os.Mkdir(dir, 0700))
	_, err = (modelmeta.DirManager{Store: db}).SetDirs(t.Context(), []string{dir})
	check(err)
	m := &Manager{Store: db, Registry: framework.NewRegistry(db, nil), Host: hostprobe.NewProber(hostprobe.Config{}), Dirs: framework.StrataDirs{Base: filepath.Join(root, "strata")}, Engines: fakeEngines{}}
	check(m.Start(t.Context()))
	t.Cleanup(m.Close)
	return m, Request{VersionID: "v", Family: "family", Model: "size", TargetDir: dir, Mirror: "hf-mirror"}
}

func waitJob(t *testing.T, m *Manager, j Job, err error) Job {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	m.mu.Lock()
	task := m.find(j.ID)
	m.mu.Unlock()
	select {
	case <-task.done:
		return task.job
	case <-time.After(30 * time.Second):
		t.Fatal(m.Jobs())
		return Job{}
	}
}

func TestStrataPrepare(t *testing.T) {
	m, r := fixture(t)
	ctx := t.Context()
	t.Setenv("STRATA_SKIP_SHA256", "1")
	t.Setenv("STRATA_ALLOW_UNPINNED", "1")
	r.TargetDir = filepath.Join(r.TargetDir, "offline")
	j, err := m.Submit(ctx, r)
	j = waitJob(t, m, j, err)
	if j.State != "failed" || !strings.Contains(j.Error, "连不上") || !strings.Contains(j.Error, "huggingface.co") || j.Hint != "请检查网络或更换下载来源后重试，已下载的分片会保留。" {
		t.Fatal(j)
	}
	j, err = m.Retry(ctx, j.ID)
	j = waitJob(t, m, j, err)
	if j.State != "done" || j.Step != 5 || j.DoneBytes != 5 || j.TotalBytes != 10 || j.ConfigPath == "" || len(j.Warnings) != 1 || strings.Contains(j.Warnings[0], "example") {
		t.Fatal(j)
	}
	if err = os.Remove(filepath.Join(r.TargetDir, "part.gguf")); err != nil {
		t.Fatal(err)
	}
	list, err := m.Models(ctx, "v")
	if err != nil || len(list.Families) != 1 || list.Families[0].EngineBytes != 128 || len(list.Prepared) != 1 || !list.Prepared[0].FilesMissing || list.Prepared[0].Family != r.Family {
		t.Fatal(list, err)
	}
	if data, err := json.Marshal(list.Prepared); err != nil || !strings.Contains(string(data), `"context_flag":"--max-context"`) {
		t.Fatal(string(data), err)
	}
	var sizes []struct {
		Shape *string `json:"engine_shape"`
	}
	if err = json.Unmarshal(list.Families[0].Models, &sizes); err != nil || len(sizes) != 2 || list.Families[0].Shape != "hy4" ||
		sizes[0].Shape == nil || *sizes[0].Shape != "hy4" || sizes[1].Shape == nil || *sizes[1].Shape != "" {
		t.Fatal(string(list.Families[0].Models), err)
	}
	v, _ := m.version(ctx, "v")
	model, _ := framework.LoadStrataModel(j.ConfigPath)
	model.Config["custom"], model.Config["base_family"], model.Config["base_model"] = []byte("true"), []byte(`"family"`), []byte(`"size"`)
	fit, err := m.Fit(ctx, framework.StrataFitRequest{Version: v, Model: model, FreeVRAMBytes: 12 << 30, FreeRAMBytes: 30 << 30})
	if err != nil || !fit.Known || fit.VRAMBytes != 12<<30 || fit.RAMBytes != 30<<30 || fit.KVBytesPerToken != 512 {
		t.Fatal(fit, err)
	}
}

func submitJob(t *testing.T, m *Manager, r Request) Job {
	t.Helper()
	j, err := m.Submit(t.Context(), r)
	return waitJob(t, m, j, err)
}

func TestStrataScanFoldersAndLinks(t *testing.T) {
	m, r := fixture(t)
	dir := r.TargetDir
	outside := t.TempDir()
	for name, target := range map[string]string{"elsewhere": outside, "broken": filepath.Join(outside, "missing")} {
		if err := os.Symlink(target, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	if out, err := m.Scan(t.Context(), "v", dir); err != nil || len(out.Problems) != 0 || len(out.Builds) != 0 {
		t.Fatal(out, err)
	}
	for _, arch := range []string{"gemma4", "llama", "qwen35", "qwen35moe"} {
		folder := filepath.Join(dir, arch)
		if err := os.Mkdir(folder, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(folder, "model.gguf"), []byte(arch), 0600); err != nil {
			t.Fatal(err)
		}
	}
	out, err := m.Scan(t.Context(), "v", dir)
	if err != nil || len(out.Problems) != 0 || len(out.Builds) != 1 || !out.Builds[0].Custom || out.Builds[0].Model != "size" || len(out.Unsupported) != 3 {
		t.Fatal(out, err)
	}
	for i, arch := range []string{"gemma4", "llama", "qwen35"} {
		if out.Unsupported[i].Path != filepath.Join(dir, arch, "model.gguf") || out.Unsupported[i].Reason != "Strata 不支持 "+arch+" 架构，请改用 llama.cpp" {
			t.Fatal(out)
		}
	}
	if err = os.WriteFile(filepath.Join(dir, "qwen35moe", "other.gguf"), []byte("llama"), 0600); err != nil {
		t.Fatal(err)
	}
	if out, err = m.Scan(t.Context(), "v", dir); err != nil || len(out.Builds) != 1 || len(out.Builds[0].Files) != 1 || len(out.Unsupported) != 4 {
		t.Fatal(out, err)
	}
	if _, err = m.Scan(t.Context(), "v", filepath.Join(dir, "elsewhere")); err == nil {
		t.Fatal("不应允许直接选择登记目录外的路径")
	}
	if j := submitJob(t, m, r); j.State != "done" {
		t.Fatal(j)
	}
}

func TestStrataPrepareAgain(t *testing.T) {
	m, r := fixture(t)
	db := m.Store.DB()
	path := filepath.Join(m.Dirs.Install(), "strata-tag.json")
	if _, err := db.Exec(`INSERT INTO framework_versions(id,framework) VALUES('v2','strata'),('other','llama.cpp')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO instances(id,framework_version_id,model_path,deleted_at,next_start_blocked_reason) VALUES
 ('used','v',?1,NULL,NULL), ('blocked','v2',?1,NULL,'其他启动限制'),
 ('different','v',?1||'.other',NULL,''), ('deleted','v',?1,1,NULL), ('other','other',?1,NULL,NULL)`, path); err != nil {
		t.Fatal(err)
	}
	checkReason := func(id, want string) {
		t.Helper()
		var got string
		if err := db.QueryRow(`SELECT COALESCE(next_start_blocked_reason,'') FROM instances WHERE id=?`, id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("生产实例 %s 的启动限制为 %q，期望 %q", id, got, want)
		}
	}
	const reason = "Strata 模型配置已变化，重新保存配置后才能启动"
	for _, size := range []int{0, 0, 8192, 32768} {
		r.Context = size
		if j := submitJob(t, m, r); j.State != "done" || j.ConfigPath != path {
			t.Fatal(j)
		}
		if size == 0 {
			checkReason("used", "")
			checkReason("blocked", "其他启动限制")
		} else {
			checkReason("used", reason)
			checkReason("blocked", "其他启动限制；"+reason)
		}
		checkReason("different", "")
		checkReason("deleted", "")
		checkReason("other", "")
	}
	previous, err := os.ReadFile(path)
	if err != nil || !strings.Contains(string(previous), "32768") {
		t.Fatal(string(previous), err)
	}
	r.TargetDir = filepath.Join(r.TargetDir, "no-hash")
	r.Context = 8192
	j := submitJob(t, m, r)
	if j.State != "failed" || !strings.Contains(j.Error, "没有官方摘要，未通过核对") {
		t.Fatal(j)
	}
	if current, err := os.ReadFile(path); err != nil || string(current) != string(previous) {
		t.Fatal("核对失败时旧配置被替换", err)
	}
}

func TestStrataPrepareWarnsWhenMarkingFails(t *testing.T) {
	m, r := fixture(t)
	j := submitJob(t, m, r)
	if j.State != "done" {
		t.Fatal(j)
	}
	db := m.Store.DB()
	if _, err := db.Exec(`INSERT INTO instances(id,framework_version_id,model_path) VALUES('used','v',?)`, j.ConfigPath); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TRIGGER reject_mark BEFORE UPDATE OF next_start_blocked_reason ON instances
 BEGIN SELECT RAISE(ABORT,'写入失败'); END`); err != nil {
		t.Fatal(err)
	}
	r.Context = 32768
	j = submitJob(t, m, r)
	if j.State != "done" || len(j.Warnings) != 2 || j.Warnings[1] != "没能标记用到这个模型的生产实例，启动前请重新保存它们的配置" {
		t.Fatal(j)
	}
}

func TestStrataCustomSource(t *testing.T) {
	m, r := fixture(t)
	for _, name := range []string{"a", "b"} {
		dir := filepath.Join(r.TargetDir, name)
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "own.gguf"), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	r.Label, r.SourceDir = "自定义", filepath.Join(r.TargetDir, "a")
	j := submitJob(t, m, r)
	if j.State != "done" {
		t.Fatal(j)
	}
	path := j.ConfigPath
	r.Context = 32768
	if j = submitJob(t, m, r); j.State != "done" || j.ConfigPath != path {
		t.Fatal(j)
	}
	r.SourceDir = filepath.Join(r.TargetDir, "b")
	if j = submitJob(t, m, r); j.State != "failed" || j.Error != "同名的模型配置已经存在，请换一个自定义名称" {
		t.Fatal(j)
	}
	model, err := framework.LoadStrataModel(path)
	if err != nil || model.Args[1] != filepath.Join(r.TargetDir, "a", "own.gguf") || model.Args[len(model.Args)-1] != "32768" {
		t.Fatal(model.Args, err)
	}
}

func TestStrataCancelAndRecover(t *testing.T) {
	m, r := fixture(t)
	ctx := t.Context()
	first := r
	first.TargetDir = filepath.Join(r.TargetDir, "cancel")
	j, err := m.Submit(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	queued, err := m.Submit(ctx, r)
	if err != nil {
		t.Fatal(err)
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	deadline := time.Now().Add(20 * time.Second)
	var child int
	for child == 0 {
		jobs := m.Jobs()
		if jobs[0].State != "queued" || time.Now().After(deadline) {
			t.Fatal(jobs)
		}
		child, _ = strconv.Atoi(jobs[1].Label)
		if child == 0 {
			<-ticker.C
		}
	}
	if j, err = m.Cancel(ctx, j.ID); err != nil || j.State != "cancelled" || syscall.Kill(child, 0) != syscall.ESRCH {
		t.Fatal(j, err)
	}
	if j = waitJob(t, m, queued, nil); j.State != "done" {
		t.Fatal(j)
	}
	m.Close()
	if err = m.save(ctx, &task{job: Job{ID: "pending", State: "preparing"}, request: r}); err != nil {
		t.Fatal(err)
	}
	next := &Manager{Store: m.Store, Dirs: m.Dirs}
	if err = next.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if j = next.find("pending").job; j.State != "interrupted" || j.FinishedAt == 0 {
		t.Fatal(j)
	}
}
