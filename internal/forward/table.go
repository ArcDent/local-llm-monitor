// Package forward 是转发入口：在一个地址上按请求里的模型标识，把请求转给对应的生产实例。
// 它在独立的 systemd 服务里运行，只读转发表文件，不读数据库。
package forward

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// UnitName 是转发入口的 systemd 用户服务，不带生产实例的前缀，不会和实例的服务名冲突。
const UnitName = "local-llm-monitor-forward.service"

// TableFormat 在字段含义改变时加一。只新增字段不用改，因为升级后旧入口还会继续读新文件。
const TableFormat = 1

// Table 是 WebUI 写给转发入口的全部内容，不含密钥，也不含实例地址。
type Table struct {
	Format   int      `json:"format"`
	Revision int64    `json:"revision"` // 内容每变一次加一，用来判断入口有没有读到最新的表。
	Listen   string   `json:"listen"`   // IP:端口。
	TLSCert  string   `json:"tls_cert"`
	TLSKey   string   `json:"tls_key"`
	KeyFile  string   `json:"key_file"` // 调用方的密钥，一行一个，# 开头的行是注释。
	Targets  []Target `json:"targets"`
}

// Target 是一个挂了模型标识的生产实例。
type Target struct {
	InstanceID string   `json:"instance_id"`
	Label      string   `json:"label"` // 报错里用的名字。
	Unit       string   `json:"unit"`
	Framework  string   `json:"framework"`
	KeyFile    string   `json:"key_file"` // 实例自己的密钥文件，空表示没有密钥。
	Models     []string `json:"models"`
}

const (
	ListenOK      = "listening"
	ListenWaiting = "waiting" // 地址还没就绪或还被占着，正在重试。
	ListenError   = "error"
)

const (
	TargetReady   = "ready"
	TargetLoading = "loading"
	TargetStopped = "stopped"
	TargetError   = "error" // 服务在运行，但地址、归属或模型名核对不上。
)

// Status 由运行中的转发入口通过本机套接字给出。
type Status struct {
	Version  string         `json:"version"`
	Revision int64          `json:"revision"` // 正在使用的转发表。
	Listen   string         `json:"listen"`
	State    string         `json:"state"`  // 取值见 Listen*。
	Reason   string         `json:"reason"` // 监听不上或新的转发表读不懂时的原因。
	Active   int            `json:"active"` // 正在转发的请求数。
	Targets  []TargetStatus `json:"targets"`
	// 最近通过了密钥检查、却没有对应标识的请求，新的在前。只放内存。
	UnknownModels []UnknownModel `json:"unknown_models"`
}

type UnknownModel struct {
	Model string `json:"model"`
	At    int64  `json:"at"` // 最近一次的 Unix 毫秒。
}

type TargetStatus struct {
	InstanceID string `json:"instance_id"`
	State      string `json:"state"` // 取值见 Target*。
	Model      string `json:"model"` // 框架自己公布的模型名。
	Reason     string `json:"reason"`
}

// Paths 是转发入口用到的固定位置。
type Paths struct {
	Table  string // 数据目录下，转发表。
	Socket string // 运行时目录下，状态套接字。
}

func NewPaths(dataDir, runtimeDir string) Paths {
	return Paths{Table: filepath.Join(dataDir, "forward", "table.json"), Socket: filepath.Join(runtimeDir, "forward.sock")}
}

const maxTableBytes = 1 << 20

func ReadTable(path string) (Table, error) {
	var t Table
	st, err := os.Stat(path)
	if err != nil {
		return t, fmt.Errorf("无法读取转发表：%w", err)
	}
	if st.Size() > maxTableBytes {
		return t, errors.New("转发表超过 1 MiB")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return t, fmt.Errorf("无法读取转发表：%w", err)
	}
	if err := json.Unmarshal(data, &t); err != nil {
		return t, fmt.Errorf("转发表格式不正确：%w", err)
	}
	if t.Format != TableFormat {
		return t, fmt.Errorf("转发表的格式是 %d，这个版本的统一端口只认 %d，请重启统一端口", t.Format, TableFormat)
	}
	return t, nil
}

// WriteTable 整份替换转发表，入口不会读到写了一半的内容。
func WriteTable(path string, t Table) error {
	t.Format = TableFormat
	data, err := json.MarshalIndent(t, "", " ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".table-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(append(data, '\n'))
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

// ReadStatus 询问运行中的转发入口。入口没在运行时返回错误。
func ReadStatus(ctx context.Context, socket string) (Status, error) {
	var s Status
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	tr := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}
	req, err := http.NewRequestWithContext(ctx, "GET", "http://forward/status", nil)
	if err != nil {
		return s, err
	}
	resp, err := tr.RoundTrip(req)
	if err != nil {
		return s, fmt.Errorf("连不上转发入口：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return s, fmt.Errorf("转发入口返回 HTTP %d", resp.StatusCode)
	}
	return s, json.NewDecoder(resp.Body).Decode(&s)
}
