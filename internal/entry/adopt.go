package entry

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/forward"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/netlisten"
)

type Adoption struct {
	InstanceID string `json:"instance_id"`
	Listen     string `json:"listen"`
	State      string `json:"state"`
	Step       string `json:"step"`
	FailedStep string `json:"failed_step"`
	Error      string `json:"error"`
	StartedAt  int64  `json:"started_at"`
	FinishedAt int64  `json:"finished_at"`
}

var ErrBusy = &instance.ConflictError{Owner: "统一端口正在接过地址，请等操作结束后再修改"}
var ErrAdoptChanged = errors.New("生产实例的配置刚在别处改过，请重新核对后再接过地址")

type adoptionBackup struct {
	InstanceID, RevisionID, InvocationID, Listen string
	Config                                       Config
	Models                                       []string
	StartedAt                                    int64
}

func (m *Manager) CheckIdle(id string) error {
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	if m.adopt != nil && m.adopt.State == "running" && (id == "" || id == m.adopt.InstanceID) {
		return ErrBusy
	}
	return nil
}

func (m *Manager) Adopt(ctx context.Context, i instance.Instance, listen string, ids []string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.CheckIdle(""); err != nil {
		return err
	}
	if len(ids) == 0 {
		return errors.New("请至少填写一个模型标识")
	}
	if err := m.checkModels(ctx, m.Store.DB(), i.ID, ids, nil); err != nil {
		return err
	}
	st, err := m.Instances.Status(ctx, i.ID)
	if err != nil {
		return err
	}
	if st.State != "running" {
		return errors.New("请先启动要接过地址的生产实例")
	}
	if err = m.Instances.CompareRuntimeCmdline(ctx, i, st.MainPID); err != nil {
		return errors.New("运行中的启动命令和当前修订不符，请先重启生产实例")
	}
	if err = m.Instances.CheckEntryListen(ctx, listen, i.ID); err != nil {
		return err
	}
	old, err := LoadConfig(ctx, m.Store.DB())
	if err != nil {
		return err
	}
	previous, err := m.ModelIDs(ctx, i.ID)
	if err != nil {
		return err
	}
	// 回退时还要用原来的入口地址，不能让新建的实例占去。
	var keys instance.ResourceKeys
	if old.Enabled && !netlisten.ListenOverlaps(old.Listen, listen) {
		keys.ListenAddrs = []string{old.Listen}
	}
	lease, err := m.Locker.Acquire(keys, "统一端口接过地址")
	if err != nil {
		return err
	}
	b := adoptionBackup{i.ID, i.CurrentRevisionID, st.InvocationID, listen, old, previous, time.Now().UnixMilli()}
	if err = m.recordAdoption(ctx, b, ids); err != nil {
		lease.Release()
		return err
	}
	go func() {
		defer lease.Release()
		m.run(context.WithoutCancel(ctx), i, b, ids)
	}()
	return nil
}

func (m *Manager) recordAdoption(ctx context.Context, b adoptionBackup, ids []string) error {
	// 登记任务前持有实例锁，之后由 CheckIdle 拦住新操作，换端口时还会持锁核对同一修订。
	lease, err := m.Locker.Acquire(instance.ResourceKeys{InstanceIDs: []string{b.InstanceID}}, "统一端口接过地址")
	if err != nil {
		return err
	}
	defer lease.Release()
	current, err := m.Instances.Get(ctx, b.InstanceID)
	if err != nil {
		return err
	}
	if current.CurrentRevisionID != b.RevisionID {
		return ErrAdoptChanged
	}
	data, _ := json.Marshal(b)
	if err = m.Store.SetSetting(ctx, "forward_adopt", string(data)); err != nil {
		return err
	}
	m.begin(b, "prepare", ids)
	return nil
}

func (m *Manager) begin(b adoptionBackup, step string, ids []string) {
	// 原标识在回退时还要用，操作结束前也不能换给别的实例。
	reserved := map[string]bool{}
	for _, name := range slices.Concat(b.Models, ids) {
		reserved[strings.ToLower(name)] = true
	}
	m.adoptMu.Lock()
	m.reserved = reserved
	m.adopt = &Adoption{InstanceID: b.InstanceID, Listen: b.Listen, State: "running", Step: step, StartedAt: b.StartedAt}
	m.adoptMu.Unlock()
}

func (m *Manager) recoverAdoption(ctx context.Context, data string) error {
	var b adoptionBackup
	if err := json.Unmarshal([]byte(data), &b); err != nil {
		return err
	}
	m.begin(b, "rollback", nil)
	go func() {
		change, err := m.Instances.ResumePortChange(ctx, b.InstanceID, b.RevisionID, b.InvocationID)
		if err == nil {
			err = m.rollback(ctx, b, change, true)
			change.Release()
		}
		if err != nil {
			m.finish(ctx, "failed", fmt.Errorf("本工具中途重启，恢复原来的地址失败：%w", err))
		} else {
			m.finish(ctx, "rolled_back", errors.New("本工具中途重启，已退回原来的地址"))
		}
	}()
	return nil
}

func (m *Manager) run(ctx context.Context, i instance.Instance, b adoptionBackup, ids []string) {
	step := func(name string) { m.adoptMu.Lock(); m.adopt.Step = name; m.adoptMu.Unlock() }
	cfg := Config{Enabled: true, Listen: b.Listen, KeyFile: instanceKey(i.Config.WorkingDir, i.Config.APIKeyFile)}
	var change *instance.PortChange
	err := m.ensureKey(&cfg)
	if err == nil {
		change, err = m.Instances.ChangePort(ctx, i)
	}
	if err == nil {
		err = m.save(ctx, cfg, i.ID, ids)
	}
	configured := err == nil
	if err == nil {
		err = m.Sync(ctx)
	}
	if err == nil {
		err = m.start(ctx)
	}
	if err == nil {
		step("restart")
		if err = change.Restart(ctx); err != nil {
			slog.Warn("转发入口接过地址时重启生产实例失败", "实例", i.ID, "错误", auth.ScrubText(err.Error()))
			err = errors.New("生产实例在新地址上没有启动成功，请看它的日志")
		}
	}
	if err == nil {
		step("listen")
		err = m.waitListening(ctx, cfg.Listen)
	}
	if err == nil {
		step("verify")
		err = m.verify(ctx, cfg, ids)
	}
	state := "done"
	if err != nil {
		m.adoptMu.Lock()
		m.adopt.FailedStep = m.adopt.Step
		m.adopt.Error = auth.ScrubText(err.Error())
		m.adopt.Step = "rollback"
		m.adoptMu.Unlock()

		var rollback error
		if configured {
			rollback = m.rollback(ctx, b, change, false)
		} else if change != nil {
			rollback = change.Restore(ctx)
		}
		state = "rolled_back"
		if rollback != nil {
			state = "failed"
			err = fmt.Errorf("%w；恢复失败：%w", err, rollback)
		}
	}
	if change != nil {
		change.Release()
	}
	m.finish(ctx, state, err)
}

func (m *Manager) rollback(ctx context.Context, b adoptionBackup, change *instance.PortChange, recovering bool) error {
	if err := m.save(ctx, b.Config, b.InstanceID, b.Models); err != nil {
		return err
	}
	err := m.Sync(ctx)
	restart := recovering && b.Config.Enabled
	if !b.Config.Enabled {
		err = errors.Join(err, m.stop(ctx, nil))
	} else if waitErr := change.WaitForAddress(ctx); errors.Is(waitErr, context.DeadlineExceeded) {
		// 原入口地址被占用时入口会保留新监听，先停掉它让生产实例取回地址。
		err = errors.Join(err, m.Units.StopUnit(ctx, forward.UnitName, 75*time.Second))
		restart = true
	} else if waitErr != nil {
		return errors.Join(err, waitErr)
	}
	err = errors.Join(err, change.Restore(ctx))
	if restart {
		err = errors.Join(err, m.start(ctx))
	}
	return err
}

func (m *Manager) finish(ctx context.Context, state string, err error) {
	if clearErr := m.Store.Write(ctx, func(tx *sql.Tx) error {
		_, e := tx.ExecContext(ctx, `DELETE FROM settings WHERE key='forward_adopt'`)
		return e
	}); clearErr != nil {
		state, err = "failed", errors.Join(err, fmt.Errorf("无法清除接过地址的恢复记录：%w", clearErr))
	}
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	m.adopt.State, m.adopt.FinishedAt = state, time.Now().UnixMilli()
	if err != nil {
		m.adopt.Error = auth.ScrubText(err.Error())
	}
	m.reserved = nil
}

func (m *Manager) waitListening(ctx context.Context, addr string) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	for {
		st, err := m.status(ctx)
		if err == nil {
			t, err := forward.ReadTable(m.paths().Table)
			if err != nil {
				return err
			}
			if st.State == forward.ListenOK && st.Listen == addr && st.Revision == t.Revision {
				return nil
			}
			if st.State == forward.ListenError && st.Revision == t.Revision {
				return errors.New("统一端口监听失败：" + st.Reason)
			}
		}
		select {
		case <-ctx.Done():
			return errors.New("等待统一端口监听原地址并读到最新转发表超过 30 秒")
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func (m *Manager) verify(ctx context.Context, cfg Config, ids []string) error {
	key, err := readKey(cfg.KeyFile)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", "http://"+cfg.Listen+"/v1/models", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+key)
	// 只向已核对的本机地址发密钥，不使用环境里的代理，也不跟随重定向。
	transport := m.transport
	if transport == nil {
		transport = &http.Transport{DisableKeepAlives: true}
	}
	for {
		err = verifyModels(transport, req, ids)
		if err == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func verifyModels(transport http.RoundTripper, req *http.Request, ids []string) error {
	resp, err := transport.RoundTrip(req)
	if err != nil {
		return errors.New("无法经统一端口读取模型列表，请检查统一端口的运行状态")
	}
	defer resp.Body.Close()
	var out struct{ Data []struct{ ID string } }
	if resp.StatusCode != 200 || json.NewDecoder(resp.Body).Decode(&out) != nil {
		return errors.New("统一端口没有返回有效的模型列表，请检查密钥和服务状态")
	}
	for _, id := range ids {
		if !slices.ContainsFunc(out.Data, func(model struct{ ID string }) bool { return model.ID == id }) {
			return fmt.Errorf("统一端口的模型列表里没有标识 %s，请检查生产实例是否已就绪", id)
		}
	}
	return nil
}
