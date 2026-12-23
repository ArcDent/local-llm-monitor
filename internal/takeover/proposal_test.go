package takeover

import (
	"database/sql"
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
)

func direct(t *testing.T, extra ...string) SwitchDeps {
	d := fixture(t)
	root := d.ProcRoot
	fakeBinary(t, root)
	write(t, root+"/m", "m")
	write(t, root+"/key", "fake-secret\n")
	proc(t, d, 10, 1, "old.service", append([]string{"-m", "m", "--port", "8200", "--api-key-file", "key", "--alias", "demo"}, extra...), []string{"LD_LIBRARY_PATH=" + root})
	m := d.Manager.(*manager)
	p := m.units["old.service"]
	listener(t, d, p.ControlGroup, 10)
	p.DropInPaths = []string{root + "/override"}
	m.units[p.Name] = p
	write(t, p.FragmentPath, "[Service]\nExecStart=%h/llama-server\n")
	write(t, root+"/override", "[Service]\nRestartSec=3\n")
	cat, e := framework.LoadParamCatalog("llama.cpp")
	check(t, e)
	reg := framework.NewRegistry(d.Store, cat)
	return SwitchDeps{DiscoverDeps: d, Registry: reg, Locker: instance.NewOpLocker()}
}

func TestProposal(t *testing.T) {
	ctx := t.Context()
	d := direct(t)
	s := NewSwitcher(d)
	root := d.ProcRoot
	create := func() Proposal { p, e := s.CreateProposal(ctx, "old.service"); check(t, e); return p }
	reject := func(p Proposal) {
		if _, e := s.VerifyAndCommitProposal(ctx, ConfirmRequest{ProposalID: p.ID}); e == nil {
			t.Fatal("不应允许确认")
		}
	}
	if reflect.TypeOf(ConfirmRequest{}).NumField() != 3 {
		t.Fatal("确认请求不能携带服务端路径")
	}
	p := create()
	write(t, root+"/override", "[Service]\nNice=1\n")
	reject(p)
	reject(create())
	write(t, root+"/override", "")
	p = create()
	write(t, root+"/10/environ", "LD_LIBRARY_PATH=/other\x00")
	reject(p)
	write(t, root+"/10/environ", "LD_LIBRARY_PATH="+root+"\x00")
	p = create()
	check(t, d.Store.Write(ctx, func(tx *sql.Tx) error {
		_, e := tx.Exec("UPDATE takeover_proposals SET expires_at=0 WHERE id=?", p.ID)
		return e
	}))
	reject(p)
	versions, e := d.Registry.List(ctx)
	check(t, e)
	if len(versions) != 0 {
		t.Fatal("提前登记")
	}
	p = create()
	p.Preview.BinaryPath = "/client"
	p.Preview.LibPaths[0] = "/client"
	p.Preview.Config.APIKeyFile = "/client"
	var req ConfirmRequest
	check(t, json.Unmarshal([]byte(`{"proposal_id":"`+p.ID+`","binary_path":"/client"}`), &req))
	v, e := s.VerifyAndCommitProposal(ctx, req)
	check(t, e)
	reject(p)
	version, e := d.Registry.Get(ctx, v.Config.FrameworkVersionID)
	check(t, e)
	if version.BinaryPath != root+"/llama-server" || !slices.Equal(version.LibPaths, []string{root}) || v.Config.APIKeyFile != root+"/key" {
		t.Fatal("未用服务端快照")
	}
	var snap string
	check(t, d.Store.DB().QueryRow("SELECT snapshot_json FROM takeover_proposals WHERE id=?", p.ID).Scan(&snap))
	if strings.Contains(snap, "fake-secret") {
		t.Fatal("保存了 key 内容")
	}
}

func TestConfirmDiffs(t *testing.T) {
	d := direct(t)
	ctx := t.Context()
	s := NewSwitcher(d)
	write(t, d.ProcRoot+"/10/cmdline", "llama-server\x00--models-preset\x00preset\x00--port\x008200\x00")
	write(t, d.ProcRoot+"/preset", "[chatbot]\nmodel=m\n")
	p, err := s.CreateProposal(ctx, "old.service")
	check(t, err)
	if _, err := s.VerifyAndCommitProposal(ctx, ConfirmRequest{ProposalID: p.ID}); err == nil {
		t.Fatal("未确认差异")
	}
	_, err = s.VerifyAndCommitProposal(ctx, ConfirmRequest{ProposalID: p.ID, ConfirmDiffs: true})
	check(t, err)
}

func TestInlineKeyNeverEntersProposal(t *testing.T) {
	d := direct(t, "--api-key", "-private-value")
	write(t, d.ProcRoot+"/override", "[Service]\nEnvironment=AUTH=-private-value\n")
	write(t, d.ProcRoot+"/10/environ", "AUTH=-private-value\x00")
	p, err := NewSwitcher(d).CreateProposal(t.Context(), oldUnit)
	check(t, err)
	data, _ := json.Marshal(p)
	if len(p.Preview.Blockers) == 0 || strings.Contains(string(data), "private-value") {
		t.Fatal("明文 key 未阻断或被写入预览")
	}
}

func TestProposalRestoresLayerRange(t *testing.T) {
	d := direct(t, "--control-vector-layer-range", "2", "18", "--metrics")
	list, err := NewDiscoverer(d.DiscoverDeps).Scan(t.Context())
	check(t, err)
	if len(list) != 1 || !list[0].TakeoverEligible {
		t.Fatal(list)
	}
	p, err := NewSwitcher(d).CreateProposal(t.Context(), oldUnit)
	check(t, err)
	a := p.Preview.Config.Args
	if len(a) < 2 || a[0].Value != "" || !slices.Equal(a[0].Values, []string{"2", "18"}) || a[1].Flag != "--metrics" {
		t.Fatal(a)
	}
}

func TestProposalVersionDigest(t *testing.T) {
	for _, scenario := range []string{"unchanged", "before-preview", "after-preview"} {
		t.Run(scenario, func(t *testing.T) {
			d := direct(t)
			ctx, root := t.Context(), d.ProcRoot
			bin, lib := root+"/bin", root+"/cudart/libcudart.so.12"
			fakeBinary(t, bin)
			check(t, os.Remove(root+"/10/exe"))
			check(t, os.Symlink(bin+"/llama-server", root+"/10/exe"))
			managed := t.TempDir()
			check(t, d.Store.SetSetting(ctx, "framework_dir", managed))
			write(t, lib, "original")
			write(t, managed+"/libmanaged.so", "managed")
			write(t, root+"/external/libexternal.so", "external")
			libs := []string{bin, root + "/cudart", managed, root + "/external"}
			write(t, root+"/10/environ", "LD_LIBRARY_PATH="+strings.Join(libs, ":")+"\x00")
			if scenario != "after-preview" {
				_, err := d.Registry.Register(ctx, bin+"/llama-server", libs)
				check(t, err)
			}
			if scenario == "before-preview" {
				write(t, lib, "replaced")
			}
			s := NewSwitcher(d)
			p, err := s.CreateProposal(ctx, oldUnit)
			check(t, err)
			if scenario == "after-preview" {
				check(t, os.Remove(lib))
			}
			_, err = s.VerifyAndCommitProposal(ctx, ConfirmRequest{ProposalID: p.ID})
			switch scenario {
			case "unchanged":
				check(t, err)
			case "before-preview":
				if err == nil || !strings.Contains(err.Error(), "框架安装文件已变更") {
					t.Fatal("未核对已登记运行库", err)
				}
				if _, err := s.proposal(ctx, p.ID); err != nil {
					t.Fatal("核对失败不应消费提案", err)
				}
			case "after-preview":
				if err == nil || !strings.Contains(err.Error(), "原服务已变更") {
					t.Fatal("未在登记前识别快照变化", err)
				}
			}
		})
	}
}

func TestProposalUpgradesLegacyOriginVersion(t *testing.T) {
	d := direct(t)
	ctx := t.Context()
	v, err := d.Registry.Register(ctx, d.ProcRoot+"/llama-server", []string{"$ORIGIN"})
	check(t, err)
	check(t, d.Store.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec("UPDATE framework_version_meta SET digest_version=1 WHERE version_id=?", v.ID); err != nil {
			return err
		}
		_, err := tx.Exec("UPDATE framework_versions SET binary_digest='legacy' WHERE id=?", v.ID)
		return err
	}))
	s := NewSwitcher(d)
	p, err := s.CreateProposal(ctx, oldUnit)
	check(t, err)
	if len(p.Preview.Blockers) != 0 {
		t.Fatal(p.Preview.Blockers)
	}
	got, err := s.VerifyAndCommitProposal(ctx, ConfirmRequest{ProposalID: p.ID})
	check(t, err)
	updated, err := d.Registry.Get(ctx, got.Config.FrameworkVersionID)
	check(t, err)
	if updated.ID != v.ID || updated.DigestVersion != v.DigestVersion || updated.BinaryDigest != v.BinaryDigest {
		t.Fatal(updated)
	}
}

func TestTakeoverRejectsNonLlamaBeforeInsert(t *testing.T) {
	ctx := t.Context()
	d := direct(t)
	s := NewSwitcher(d)
	before, err := s.CreateProposal(ctx, oldUnit)
	check(t, err)
	v, err := d.Registry.Register(ctx, d.ProcRoot+"/llama-server", []string{d.ProcRoot})
	check(t, err)
	registered, err := s.CreateProposal(ctx, oldUnit)
	check(t, err)
	if before.Preview.Config.FrameworkVersionID != "" || registered.Preview.Config.FrameworkVersionID != v.ID {
		t.Fatal("未覆盖登记前后的提案")
	}
	check(t, d.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec("UPDATE framework_versions SET framework=? WHERE id=?", framework.FrameworkSGLang, v.ID)
		return err
	}))
	if _, err := s.CreateProposal(ctx, oldUnit); err == nil || !strings.Contains(err.Error(), "llama.cpp") {
		t.Fatal("不应创建非 llama.cpp 提案", err)
	}
	for _, p := range []Proposal{before, registered} {
		if _, err := s.StartSwitch(ctx, ConfirmRequest{ProposalID: p.ID}); err == nil || !strings.Contains(err.Error(), "llama.cpp") {
			t.Fatal("不应开始切换", err)
		}
	}
	var proposals, jobs int
	check(t, d.Store.DB().QueryRow("SELECT (SELECT count(*) FROM takeover_proposals), (SELECT count(*) FROM switch_jobs)").Scan(&proposals, &jobs))
	if proposals != 2 || jobs != 0 {
		t.Fatal(proposals, jobs)
	}
}
