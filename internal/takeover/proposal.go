package takeover

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/platform"
)

type SwitchDeps struct {
	DiscoverDeps
	Registry   *framework.Registry
	Instances  *instance.Service
	Locker     *instance.OpLocker
	UnitPrefix string
}

type Switcher struct{ SwitchDeps }

func NewSwitcher(d SwitchDeps) *Switcher {
	if d.UnitPrefix == "" {
		d.UnitPrefix = "llm-"
	}
	return &Switcher{d}
}

type ConfirmRequest struct {
	ProposalID       string `json:"proposal_id"`
	ConfirmDiffs     bool   `json:"confirm_diffs"`
	HealthTimeoutSec int    `json:"health_timeout_sec"`
}

type Proposal struct {
	ID           string `json:"proposal_id"`
	SourceDigest string
	Preview      TakeoverPreview
	ExpiresAt    int64
}

type VerifiedProposal struct {
	Config       instance.InstanceConfig
	SourceDigest string
}

func encoded(v any) string { b, _ := json.Marshal(v); return string(b) }

func (s *Switcher) versionDigest(ctx context.Context, v framework.FrameworkVersion, bypassCache bool) (string, error) {
	paths, _ := platform.ResolvePaths()
	dir, err := (&framework.FrameworkDirManager{Store: s.Store, Paths: paths}).Get(ctx)
	if err != nil {
		return "", err
	}
	// 与登记基线一致，外部共享库按文件元数据核对，自管目录按内容核对。
	digest, _, err := framework.ComputeVersionDigest(v, framework.DigestOptions{FrameworksDir: dir.Dir, BypassCache: bypassCache})
	return digest, err
}

func (s *Switcher) source(ctx context.Context, name string) (DiscoveredService, string, error) {
	list, err := NewDiscoverer(s.DiscoverDeps).scan(ctx, name)
	if err != nil {
		return DiscoveredService{}, "", err
	}
	var target DiscoveredService
	for _, item := range list {
		if item.UnitName == name && item.TakeoverEligible {
			target = item
			break
		}
	}
	p, ok := readProcess(s.proc(), target.PID)
	u, err := s.Manager.GetUnitProperties(ctx, name)
	if target.PID == 0 || !ok || err != nil || !p.independent(u) || u.ActiveState != "active" {
		return target, "", errors.New("未找到可接管的运行中服务")
	}
	h := sha256.New()
	enc := json.NewEncoder(h)
	enc.Encode(target)
	enc.Encode(u.InvocationID)
	enc.Encode(u.ControlGroup)
	enc.Encode(p.umask)
	dir := filepath.Join(s.proc(), strconv.Itoa(p.PID))
	paths := append([]string{dir + "/cmdline", dir + "/environ", u.FragmentPath}, u.DropInPaths...)
	if p.preset != "" {
		paths = append(paths, p.preset)
	}
	for _, path := range paths {
		b, err := os.ReadFile(path)
		if err != nil {
			return target, "", errors.New("无法核对原服务文件")
		}
		enc.Encode(path)
		enc.Encode(b)
	}
	digest, err := s.versionDigest(ctx, framework.FrameworkVersion{
		Framework: framework.FrameworkLlamaCpp, InstallKind: "binary", BinaryPath: p.BinaryPath, LibPaths: p.LibPaths,
	}, false)
	if err != nil {
		return target, "", err
	}
	enc.Encode(digest)
	return target, fmt.Sprintf("%x", h.Sum(nil)), nil
}

func (s *Switcher) CreateProposal(ctx context.Context, unitName string) (Proposal, error) {
	target, digest, err := s.source(ctx, unitName)
	if err != nil {
		return Proposal{}, err
	}
	v, err := BuildPreview(ctx, target, PreviewDeps{s.DiscoverDeps, s.Registry})
	if err != nil {
		return Proposal{}, err
	}
	now := time.Now()
	p := Proposal{rand.Text(), digest, v, now.Add(15 * time.Minute).UnixMilli()}
	err = s.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO takeover_proposals(id,source_unit,source_digest,snapshot_json,
 diffs_json,blockers_json,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)`,
			p.ID, unitName, digest, encoded(v), encoded(v.ModelArgDiffs), encoded(v.Blockers), p.ExpiresAt, now.UnixMilli())
		return err
	})
	return p, err
}

var ErrPreviewExpired = errors.New("快照不存在、已过期或已消费")

func (s *Switcher) proposal(ctx context.Context, id string) (Proposal, error) {
	p := Proposal{ID: id}
	var snapshot string
	err := s.Store.DB().QueryRowContext(ctx, `SELECT snapshot_json,source_digest,expires_at FROM takeover_proposals
 WHERE id=? AND consumed_at IS NULL AND expires_at>?`,
		id, time.Now().UnixMilli()).Scan(&snapshot, &p.SourceDigest, &p.ExpiresAt)
	if err != nil {
		return p, ErrPreviewExpired
	}
	err = json.Unmarshal([]byte(snapshot), &p.Preview)
	return p, err
}

func (s *Switcher) VerifyAndCommitProposal(ctx context.Context, req ConfirmRequest) (VerifiedProposal, error) {
	p, err := s.proposal(ctx, req.ProposalID)
	if err != nil {
		return VerifiedProposal{}, err
	}
	v := p.Preview
	if len(v.Blockers) > 0 || len(v.ModelArgDiffs) > 0 && !req.ConfirmDiffs {
		return VerifiedProposal{}, errors.New("存在阻断项或待确认差异")
	}
	target, digest, err := s.source(ctx, v.Config.OriginalUnitName)
	if err != nil || digest != p.SourceDigest {
		return VerifiedProposal{}, errors.New("原服务已变更，请重新预览")
	}
	live, err := BuildPreview(ctx, target, PreviewDeps{s.DiscoverDeps, s.Registry})
	if err != nil || len(live.Blockers) > 0 || !slices.Equal(live.ModelArgDiffs, v.ModelArgDiffs) ||
		!slices.EqualFunc(live.Config.Args, v.Config.Args, func(a, b instance.ArgEntry) bool {
			return a.Flag == b.Flag && a.Value == b.Value && slices.Equal(a.Values, b.Values)
		}) {
		return VerifiedProposal{}, errors.New("运行配置与预览不符")
	}
	version, err := s.Registry.Register(ctx, v.BinaryPath, v.LibPaths)
	if err == nil && version.DigestVersion < 2 {
		if _, err = s.Registry.RefreshIfChanged(ctx, version.ID); err != nil {
			return VerifiedProposal{}, err
		}
		version, err = s.Registry.Get(ctx, version.ID)
	}
	if err != nil || version.ProbeStatus != "ready" || !equalLibPaths(version.LibPaths, v.LibPaths, version.RealPath, v.Config.WorkingDir) {
		return VerifiedProposal{}, errors.New("无法按快照登记框架版本")
	}
	current, err := s.versionDigest(ctx, version, true)
	if err != nil || version.BinaryDigest != current {
		return VerifiedProposal{}, errors.New("框架安装文件已变更")
	}
	c := v.Config
	c.FrameworkVersionID = version.ID
	c.RestartPolicy.HealthTimeoutSec = req.HealthTimeoutSec
	if err := instance.ValidateConfig(c, version, catalog); err != nil {
		return VerifiedProposal{}, err
	}
	err = s.Store.Write(ctx, func(tx *sql.Tx) error {
		now := time.Now().UnixMilli()
		res, e := tx.ExecContext(ctx, "UPDATE takeover_proposals SET consumed_at=? WHERE id=? AND consumed_at IS NULL AND expires_at>?", now, p.ID, now)
		if e != nil {
			return e
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return errors.New("快照已过期或已消费")
		}
		return nil
	})
	if err != nil {
		return VerifiedProposal{}, err
	}
	return VerifiedProposal{c, digest}, nil
}
