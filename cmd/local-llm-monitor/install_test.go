package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"local-llm-monitor/internal/forward"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
)

type forwardStub struct{ managerStub }

func (*forwardStub) GetUnitProperties(context.Context, string) (systemd.UnitProperties, error) {
	return systemd.UnitProperties{ActiveState: "active"}, nil
}

func TestPurgeKeepsSharedForwardKey(t *testing.T) {
	root := t.TempDir()
	p, _ := platform.ResolvePathsWithEnv(func(k string) string { return filepath.Join(root, k) }, root)
	key := filepath.Join(p.SecretsDir, "forward.key")
	if err := platform.WritePrivateFileAtomic(key, []byte(rand.Text())); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(p.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	err = db.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO framework_versions(id) VALUES('v');
 INSERT INTO instances(id,name,unit_name,framework_version_id,model_path,companion_paths_json,listen_host,listen_port,api_key_file,args_json,env_json,working_dir,restart_policy_json,autostart,start_order,source,original_unit_name,last_unit_rev,last_unit_sha256,created_at,updated_at,display_name) VALUES('one','one','llm-one.service','v','m','[]','localhost',8000,'forward.key','[]','[]',?,'{}',0,0,'','',1,'',0,0,'日常聊天');
 INSERT INTO revisions(id,instance_id) VALUES('r','one'); UPDATE instances SET current_revision_id='r';`, p.SecretsDir)
		return err
	})
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	tool := toolService{paths: p, manager: &forwardStub{}, name: serviceName, out: &out}
	if err := tool.uninstall(t.Context(), []string{"--purge-data"}, strings.NewReader("")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(key); err != nil || !strings.Contains(out.String(), "保留 "+key+"，生产实例 日常聊天 还在用") {
		t.Fatal(err, out.String())
	}
	if _, err := os.Stat(p.DBPath); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestUninstallForward(t *testing.T) {
	root := t.TempDir()
	p, _ := platform.ResolvePathsWithEnv(func(k string) string { return filepath.Join(root, k) }, root)
	unit := filepath.Join(p.SystemdUserDir, forward.UnitName)
	table := forward.NewPaths(p.DataDir, p.RuntimeDir).Table
	key := filepath.Join(p.SecretsDir, "forward.key")
	apiKey := filepath.Join(p.SecretsDir, "api-tls.key")
	custom := filepath.Join(p.SecretsDir, "custom.key")
	for _, file := range []string{unit, key, apiKey, custom} {
		if err := platform.WritePrivateFileAtomic(file, []byte(rand.Text())); err != nil {
			t.Fatal(err)
		}
	}
	if err := forward.WriteTable(table, forward.Table{KeyFile: custom}); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	m := &forwardStub{}
	tool := toolService{paths: p, manager: m, name: serviceName, out: &out}
	if err := tool.uninstall(t.Context(), []string{"--purge-data"}, strings.NewReader("")); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "直连地址") || !strings.Contains(strings.Join(m.calls, ","), "stop "+forward.UnitName+",disable "+forward.UnitName) {
		t.Fatal(m.calls, out.String())
	}
	for _, file := range []string{unit, key, apiKey, table} {
		if _, err := os.Stat(file); !os.IsNotExist(err) {
			t.Fatal(file, err)
		}
	}
	if _, err := os.Stat(custom); err != nil {
		t.Fatal("误删用户指定的密钥文件", err)
	}
}

func TestUninstallCorruptAndMissingDB(t *testing.T) {
	root := t.TempDir()
	p, _ := platform.ResolvePathsWithEnv(func(k string) string { return filepath.Join(root, k) }, root)
	key := filepath.Join(p.SecretsDir, "forward.key")
	if err := platform.WritePrivateFileAtomic(key, []byte(rand.Text())); err != nil {
		t.Fatal(err)
	}
	if err := platform.WritePrivateFileAtomic(p.DBPath, []byte("corrupt-db-bytes")); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	tool := toolService{paths: p, manager: &forwardStub{}, name: serviceName, out: &out}
	if err := tool.uninstall(t.Context(), []string{"--delete-instances", "--purge-data"}, strings.NewReader("")); err == nil {
		t.Fatal("数据库损坏且带 --delete-instances 时应报错")
	}
	if err := tool.uninstall(t.Context(), []string{"--purge-data"}, strings.NewReader("")); err != nil {
		t.Fatal("数据库损坏时 --purge-data 应成功", err)
	}
	if _, err := os.Stat(key); err != nil || !strings.Contains(out.String(), "读不到生产实例，保留") {
		t.Fatal("数据库损坏时应保留 forward.key 并提示", err, out.String())
	}
	if _, err := os.Stat(p.DBPath); !os.IsNotExist(err) {
		t.Fatal("损坏的数据库未被清理", err)
	}

	emptyRoot := t.TempDir()
	ep, _ := platform.ResolvePathsWithEnv(func(k string) string { return filepath.Join(emptyRoot, k) }, emptyRoot)
	var emptyOut bytes.Buffer
	emptyTool := toolService{paths: ep, manager: &forwardStub{}, name: serviceName, out: &emptyOut}
	if err := emptyTool.uninstall(t.Context(), []string{"--delete-instances"}, strings.NewReader("")); err != nil {
		t.Fatal("数据库不存在时卸载应成功", err)
	}
	if _, err := os.Stat(ep.DBPath); !os.IsNotExist(err) {
		t.Fatal("数据库不存在时卸载过程不应新建数据库", err)
	}
	ekey := filepath.Join(ep.SecretsDir, "forward.key")
	if err := platform.WritePrivateFileAtomic(ekey, []byte(rand.Text())); err != nil {
		t.Fatal(err)
	}
	if err := emptyTool.uninstall(t.Context(), []string{"--purge-data"}, strings.NewReader("")); err != nil {
		t.Fatal("数据库不存在时 --purge-data 应成功", err)
	}
	if _, err := os.Stat(ekey); !os.IsNotExist(err) {
		t.Fatal("数据库不存在时 --purge-data 应清理 forward.key", err)
	}
	if _, err := os.Stat(ep.DBPath); !os.IsNotExist(err) {
		t.Fatal("数据库不存在时 --purge-data 不应残留数据库", err)
	}
}
