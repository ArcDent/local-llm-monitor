package takeover

import (
	"database/sql"
	"encoding/json"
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
	write(t, d.ProcRoot+"/10/cmdline", "llama-server\x00--models-preset\x00preset\x00")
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
