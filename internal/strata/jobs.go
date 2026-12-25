package strata

import (
	"cmp"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
)

type Request struct {
	VersionID string `json:"version_id"`
	Family    string `json:"family"`
	Model     string `json:"model"`
	TargetDir string `json:"target_dir"`
	SourceDir string `json:"source_dir"`
	Label     string `json:"label"`
	Context   int    `json:"context"`
	Vision    bool   `json:"vision"`
	Mirror    string `json:"mirror"`
}

func (r Request) Complete() bool {
	return r.VersionID != "" && r.Family != "" && r.Model != "" && r.TargetDir != ""
}

type Job struct {
	ID         string   `json:"id"`
	VersionID  string   `json:"version_id"`
	Family     string   `json:"family"`
	Model      string   `json:"model"`
	Title      string   `json:"title"`
	State      string   `json:"state"`
	Step       int      `json:"step"`
	StepTitle  string   `json:"step_title"`
	Label      string   `json:"label"`
	DoneBytes  int64    `json:"done_bytes"`
	TotalBytes int64    `json:"total_bytes"`
	Warnings   []string `json:"warnings"`
	Error      string   `json:"error"`
	Hint       string   `json:"hint"`
	ConfigPath string   `json:"config_path"`
	CreatedAt  int64    `json:"created_at"`
	UpdatedAt  int64    `json:"updated_at"`
	FinishedAt int64    `json:"finished_at"`
}

type task struct {
	job        Job
	request    Request
	spec       spec
	release    func()
	unverified []string
	cancel     context.CancelFunc
	done       chan struct{}
	err        error
}

// 失败分片随任务保存，不随任务列表返回。
type jobRecord struct {
	Job
	Unverified []string `json:"unverified,omitempty"`
}

type Manager struct {
	Store    *store.Store
	Registry *framework.Registry
	Host     *hostprobe.Prober
	Dirs     framework.StrataDirs
	Engines  interface {
		EnsureStrataEngine(context.Context, framework.FrameworkVersion, string, func(int64, int64)) error
		StrataEnginePackages(context.Context, framework.FrameworkVersion, []string) (map[string]bool, map[string]framework.AssetFile, error)
	}

	mu     sync.Mutex
	tasks  []*task
	active *task
	closed bool
}

func (m *Manager) Start(ctx context.Context) error {
	for _, path := range []string{m.Dirs.Base, m.Dirs.Home(), m.Dirs.Install()} {
		if err := platform.EnsurePrivateDir(path); err != nil {
			return err
		}
	}
	rows, err := m.Store.DB().QueryContext(ctx, `SELECT rowid,request_json,payload_json FROM strata_model_jobs ORDER BY created_at,rowid`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		t := new(task)
		var row int64
		var req, payload []byte
		if err := rows.Scan(&row, &req, &payload); err != nil {
			return err
		}
		var record jobRecord
		if json.Unmarshal(req, &t.request) != nil || json.Unmarshal(payload, &record) != nil || record.ID == "" {
			slog.Warn("已跳过无法读取的 Strata 准备任务", "行号", row)
			continue
		}
		t.job, t.unverified = record.Job, record.Unverified
		if t.job.FinishedAt == 0 {
			t.job.State = "interrupted"
			t.job.Error = "工具退出时没有完成准备，请重试。已下载的权重分片会保留"
			t.job.UpdatedAt = time.Now().UnixMilli()
			t.job.FinishedAt = t.job.UpdatedAt
			if err := m.save(ctx, t); err != nil {
				return err
			}
		}
		m.tasks = append(m.tasks, t)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return m.trim(ctx)
}

func (m *Manager) trim(ctx context.Context) error {
	var finished []*task
	for _, t := range m.tasks {
		if t.job.FinishedAt != 0 {
			finished = append(finished, t)
		}
	}
	if len(finished) <= 20 {
		return nil
	}
	slices.SortStableFunc(finished, func(a, b *task) int { return cmp.Compare(a.job.FinishedAt, b.job.FinishedAt) })
	old, keep := finished[:len(finished)-20], finished[len(finished)-20:]
	if err := m.Store.Write(ctx, func(tx *sql.Tx) error {
		for _, t := range old {
			if _, err := tx.ExecContext(ctx, `DELETE FROM strata_model_jobs WHERE id=?`, t.job.ID); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return err
	}
	m.tasks = slices.DeleteFunc(m.tasks, func(t *task) bool { return t.job.FinishedAt != 0 && !slices.Contains(keep, t) })
	return nil
}

func (m *Manager) save(ctx context.Context, t *task) error {
	j := t.job
	req, _ := json.Marshal(t.request)
	data, _ := json.Marshal(jobRecord{j, t.unverified})
	return m.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO strata_model_jobs(id,state,request_json,payload_json,created_at,updated_at,finished_at)
 VALUES(?,?,?,?,?,?,NULLIF(?,0)) ON CONFLICT(id) DO UPDATE SET state=excluded.state,payload_json=excluded.payload_json,
 updated_at=excluded.updated_at,finished_at=excluded.finished_at`, j.ID, j.State, string(req), string(data), j.CreatedAt, j.UpdatedAt, j.FinishedAt)
		return err
	})
}

func (m *Manager) Jobs() []Job {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]Job, 0, len(m.tasks))
	for _, t := range slices.Backward(m.tasks) {
		out = append(out, t.job)
	}
	return out
}

func (m *Manager) find(id string) *task {
	for _, t := range m.tasks {
		if t.job.ID == id {
			return t
		}
	}
	return nil
}

var ErrNotRetryable = errors.New("只能重试失败、取消或中断的准备任务")
var ErrFinished = errors.New("准备任务已经结束，不能取消")

func (m *Manager) Retry(ctx context.Context, id string) (Job, error) {
	m.mu.Lock()
	t := m.find(id)
	m.mu.Unlock()
	if t == nil {
		return Job{}, sql.ErrNoRows
	}
	return m.submit(ctx, t.request, t, false)
}

func (m *Manager) Submit(ctx context.Context, r Request) (Job, error) {
	return m.submit(ctx, r, nil, false)
}

func (m *Manager) SubmitUnique(ctx context.Context, r Request) (Job, error) {
	return m.submit(ctx, r, nil, true)
}

func (m *Manager) submit(ctx context.Context, r Request, old *task, unique bool) (Job, error) {
	if r.Mirror != "official" && r.Mirror != "hf-mirror" {
		return Job{}, errors.New("请选择 Hugging Face 官方或 hf-mirror 下载模型权重")
	}
	if r.Label != "" && (r.SourceDir == "" || strings.TrimSpace(r.Label) == "") {
		return Job{}, errors.New("自定义模型需要提供已有权重和名称")
	}
	for _, text := range []string{r.Label, r.SourceDir, r.TargetDir} {
		if auth.ScrubText(text) != text {
			return Job{}, errors.New("模型名称和路径不能包含密钥，请移除后重试")
		}
	}
	v, err := m.version(ctx, r.VersionID)
	if err != nil {
		return Job{}, err
	}
	c, err := m.catalog(ctx, v)
	if err != nil {
		return Job{}, err
	}
	idx := slices.IndexFunc(c.Specs, func(s spec) bool { return s.Family == r.Family && s.Model == r.Model })
	if idx < 0 {
		return Job{}, errors.New("所选规格不在这个 Strata 框架版本的清单里，请重新选择")
	}
	s := c.Specs[idx]
	if r.SourceDir == "" && s.OnlineReason != "" {
		return Job{}, errors.New(s.OnlineReason)
	}
	r.TargetDir = filepath.Clean(r.TargetDir)
	if r.SourceDir != "" {
		r.SourceDir = filepath.Clean(r.SourceDir)
	}
	if err = m.checkPaths(ctx, r.TargetDir, r.SourceDir); err != nil {
		return Job{}, err
	}
	now := time.Now().UnixMilli()
	j := Job{ID: rand.Text(), VersionID: v.ID, Family: s.Family, Model: s.Model, Title: cmp.Or(r.Label, s.Title),
		State: "queued", Warnings: []string{}, CreatedAt: now, UpdatedAt: now}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return Job{}, errors.New("工具正在退出，请重新打开后再准备模型")
	}
	// 在入队锁内比较清理过的路径，两个管理 API 请求不能同时通过。
	if unique {
		for _, t := range m.tasks {
			q := t.request
			if t.job.FinishedAt == 0 && q.VersionID == r.VersionID && q.Family == r.Family && q.Model == r.Model &&
				q.SourceDir == r.SourceDir && q.Mirror == r.Mirror && q.TargetDir == r.TargetDir {
				if q != r {
					return Job{}, &instance.ConflictError{Owner: "这个模型正在按别的设置准备，请等它完成后再提交"}
				}
				return t.job, nil
			}
		}
	}
	if old != nil {
		if m.find(old.job.ID) != old || old.job.FinishedAt == 0 || old.job.State == "done" {
			return Job{}, ErrNotRetryable
		}
		j.ID, j.CreatedAt = old.job.ID, old.job.CreatedAt
	}
	t := &task{job: j, request: r, spec: s, done: make(chan struct{})}
	if old != nil {
		t.unverified = old.unverified
	}
	t.release, err = m.Registry.TrackStrataPreparation(ctx, v.ID, j.ID, j.Title)
	if err != nil {
		return Job{}, err
	}
	if err = m.save(ctx, t); err != nil {
		t.release()
		return Job{}, err
	}
	if old != nil {
		m.tasks = slices.DeleteFunc(m.tasks, func(t *task) bool { return t == old })
	}
	m.tasks = append(m.tasks, t)
	m.next()
	return j, nil
}

func (m *Manager) next() {
	if m.active != nil || m.closed {
		return
	}
	for _, t := range m.tasks {
		if t.job.State != "queued" {
			continue
		}
		// 入队时上一个任务可能还在下载，等轮到本任务才继承未核对的分片。
		for _, prev := range m.tasks {
			if prev.job.FinishedAt != 0 && prev.request.TargetDir == t.request.TargetDir {
				t.unverified = append(t.unverified, prev.unverified...)
			}
		}
		slices.Sort(t.unverified)
		t.unverified = slices.Compact(t.unverified)
		ctx, cancel := context.WithCancel(context.Background())
		m.active, t.cancel = t, cancel
		go m.run(ctx, t, t.job)
		return
	}
}

func (m *Manager) finish(t *task, j Job) {
	j.UpdatedAt = time.Now().UnixMilli()
	j.FinishedAt = j.UpdatedAt
	t.job = j
	t.err = m.save(context.Background(), t)
	t.release()
	if t.err == nil {
		t.err = m.trim(context.Background())
	}
	if t.err != nil {
		slog.Error("保存 Strata 准备任务失败", "id", j.ID)
	}
	close(t.done)
}

func (m *Manager) Cancel(ctx context.Context, id string) (Job, error) {
	m.mu.Lock()
	t := m.find(id)
	if t == nil {
		m.mu.Unlock()
		return Job{}, sql.ErrNoRows
	}
	if t == m.active {
		t.cancel()
	} else if t.job.State == "queued" {
		j := t.job
		j.State = "cancelled"
		m.finish(t, j)
	} else {
		m.mu.Unlock()
		return Job{}, ErrFinished
	}
	m.mu.Unlock()
	select {
	case <-ctx.Done():
		return Job{}, ctx.Err()
	case <-t.done:
		return t.job, t.err
	}
}

func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	running := m.active
	if running != nil {
		running.cancel()
	}
	for _, t := range slices.Clone(m.tasks) {
		if t != running && t.job.State == "queued" {
			j := t.job
			j.State = "interrupted"
			m.finish(t, j)
		}
	}
	m.mu.Unlock()
	if running != nil {
		<-running.done
	}
}

func (m *Manager) run(ctx context.Context, t *task, j Job) {
	var last time.Time
	update := func(force bool) error {
		m.mu.Lock()
		defer m.mu.Unlock()
		j.UpdatedAt = time.Now().UnixMilli()
		t.job = j
		if !force && time.Since(last) < time.Second {
			return nil
		}
		last = time.Now()
		return m.save(context.Background(), t)
	}
	j.State = "engine"
	err := update(true)
	if err == nil {
		var v framework.FrameworkVersion
		v, err = m.version(ctx, j.VersionID)
		if err == nil {
			err = m.Engines.EnsureStrataEngine(ctx, v, t.spec.Shape, func(done, total int64) { j.DoneBytes, j.TotalBytes = done, total; update(false) })
		}
		if err == nil && ctx.Err() == nil {
			j.State, j.DoneBytes, j.TotalBytes = "preparing", 0, 0
			if err = update(true); err == nil {
				err = m.prepare(ctx, v, t, &j, func() { update(false) })
			}
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	switch {
	case ctx.Err() != nil && j.ConfigPath == "" && (j.State == "engine" || err == nil || errors.Is(err, context.Canceled)):
		j.State = "cancelled"
		if m.closed {
			j.State = "interrupted"
		}
	case err != nil:
		j.State = "failed"
		j.Error = auth.ScrubText(err.Error())
	default:
		j.State = "done"
	}
	t.cancel()
	m.finish(t, j)
	m.active = nil
	m.next()
}
