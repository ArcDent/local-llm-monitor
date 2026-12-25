package instance

import (
	"cmp"
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"time"
)

type AutostartOrderItem struct {
	InstanceID     string
	BaseRevisionID string `json:"BaseRevisionID"`
	Autostart      bool
	StartOrder     int
}

func (s *Service) SetAutostartOrder(ctx context.Context, items []AutostartOrderItem) error {
	return s.apply(ctx, nil, SaveOptions{Summary: "调整开机顺序"}, items, "", "")
}

func (s *Service) RefreshAutostartChain(ctx context.Context) error {
	return s.SetAutostartOrder(ctx, nil)
}

// 调用方已持有顺序和恢复实例的锁，并已在库中关闭该实例的自启。
func (s *Service) RefreshAutostartChainLocked(ctx context.Context, restored string) error {
	return s.apply(ctx, nil, SaveOptions{Summary: "更新开机顺序"}, nil, "", restored)
}

func (s *Service) Delete(ctx context.Context, id string) error {
	return s.DeleteWithRevision(ctx, id, "")
}

func (s *Service) DeleteWithRevision(ctx context.Context, id, base string) error {
	if s.hasActiveLaunch(id) {
		return launchConflict()
	}
	if err := checkPendingSwitch(ctx, s.d.Store.DB(), id); err != nil {
		return err
	}
	return s.apply(ctx, nil, SaveOptions{Summary: "更新开机顺序", BaseRevisionID: base}, nil, id, "")
}

func predecessors(list []Instance, include string) map[string][]string {
	slices.SortFunc(list, func(a, b Instance) int {
		if n := cmp.Compare(a.Config.StartOrder, b.Config.StartOrder); n != 0 {
			return n
		}
		return cmp.Compare(a.Config.Name, b.Config.Name)
	})
	after := map[string][]string{}
	var prev []string
	for _, i := range list {
		if (i.Config.Autostart || i.ID == include) && i.DeletedAt == nil {
			after[i.ID] = prev
			prev = []string{i.UnitName}
		}
	}
	return after
}

// 先锁定顺序和受影响的实例，全部通过手改检查后才改文件。普通参数保存只持有目标锁。
func (s *Service) apply(ctx context.Context, target *Instance, opts SaveOptions, items []AutostartOrderItem, remove, restored string) error {
	if target == nil && restored == "" {
		lease, err := s.d.Locker.Acquire(chainKey, "更新开机顺序")
		if err != nil {
			return err
		}
		defer lease.Release()
	}
	list, err := s.List(ctx, false)
	if err != nil {
		return err
	}
	// 恢复时数据库已关闭自启，计算旧顺序时才把该实例算进去。
	before := predecessors(list, restored)
	old := map[string]Instance{}
	for _, i := range list {
		old[i.ID] = i
	}
	order := map[string]AutostartOrderItem{}
	for _, item := range items {
		if current, ok := old[item.InstanceID]; !ok || item.BaseRevisionID != "" && current.CurrentRevisionID != item.BaseRevisionID {
			return ErrRevisionConflict
		}
		order[item.InstanceID] = item
	}
	now := time.Now().UnixMilli()
	if remove != "" && old[remove].ID == "" {
		return sql.ErrNoRows
	}
	if target != nil {
		if err := checkConflicts(*target, list); err != nil {
			return err
		}
		if target.LastUnitRev == 0 {
			list = append(list, *target)
		} else if old[target.ID].CurrentRevisionID != target.CurrentRevisionID || opts.BaseRevisionID != "" && old[target.ID].CurrentRevisionID != opts.BaseRevisionID {
			return ErrRevisionConflict
		}
	}
	refresh := restored == "" && target == nil && remove == "" && len(items) == 0
	for n, i := range list {
		// 恢复原服务会先在 systemd 关闭托管实例自启，刷新时不能再把它打开。
		if refresh && i.Config.Autostart {
			p, err := s.d.Manager.GetUnitProperties(ctx, i.UnitName)
			if err != nil {
				return err
			}
			if p.UnitFileState == "disabled" {
				list[n].Config.Autostart = false
			}
		}
		if target != nil && i.ID == target.ID {
			list[n] = *target
		}
		if item, ok := order[i.ID]; ok {
			list[n].Config.Autostart = item.Autostart
			list[n].Config.StartOrder = item.StartOrder
		}
		if i.ID == remove {
			list[n].DeletedAt = &now
			list[n].Config.Autostart = false
		}
	}
	after := predecessors(list, "")
	var keys ResourceKeys
	var affected []Instance
	for _, i := range list {
		direct := target != nil && i.ID == target.ID
		_, requested := order[i.ID]
		unchanged := old[i.ID].Config.Autostart == i.Config.Autostart && slices.Equal(before[i.ID], after[i.ID])
		if i.ID == restored || !direct && !requested && i.ID != remove && unchanged {
			continue
		}
		if i.ID == remove {
			keys.add(i)
		} else if !direct {
			// 后继只改服务定义，不启动或停止监听进程。
			keys.InstanceIDs = append(keys.InstanceIDs, i.ID)
			keys.Units = append(keys.Units, i.UnitName)
		}
		affected = append(affected, i)
	}
	lease, err := s.d.Locker.Acquire(keys, "更新开机顺序")
	if err != nil {
		return err
	}
	defer lease.Release()
	var changes []*unitChange
	var deletion *unitChange
	for _, i := range affected {
		if s.hasActiveLaunch(i.ID) {
			return launchConflict()
		}
		direct := target != nil && i.ID == target.ID
		if !direct {
			current, err := s.Get(ctx, i.ID)
			if err != nil {
				return err
			}
			if current.CurrentRevisionID != i.CurrentRevisionID || current.DeletedAt != nil ||
				i.ID == remove && opts.BaseRevisionID != "" && current.CurrentRevisionID != opts.BaseRevisionID {
				return ErrRevisionConflict
			}
		}
		_, requested := order[i.ID]
		ch, err := s.planUnit(ctx, i, old[i.ID], after[i.ID], direct, requested, opts)
		if err != nil {
			return err
		}
		if ch == nil {
			continue
		}
		if i.ID == remove {
			deletion = ch
			continue
		}
		ch.summary = opts.Summary
		if direct {
			*target = ch.next
		} else if target != nil {
			ch.summary = "更新开机顺序"
		}
		changes = append(changes, ch)
	}
	// 停服前的复核也可能拒绝删除，此时不能写入任何后继服务定义。
	if deletion != nil {
		changes = append([]*unitChange{deletion}, changes...)
	}
	if len(changes) == 0 {
		return nil
	}
	if err := s.publish(ctx, changes, func() error { return s.recordChanges(ctx, changes) }); err != nil {
		return err
	}
	// 删除失败可能恢复原服务，提交成功后才清理，且不能提前释放服务名锁。
	if deletion != nil && s.d.StrataDirs.Base != "" && instanceName.MatchString(deletion.next.Config.Name) {
		dir := s.d.StrataDirs.Instance(deletion.next.Config.Name)
		if err := os.RemoveAll(dir); err != nil {
			slog.Warn("生产实例已删除，请手动清理 Strata 引擎日志目录", "目录", dir, "错误", err)
		}
	}
	return nil
}

func (s *Service) checkListenPort(ctx context.Context, old Instance, cfg InstanceConfig) error {
	if cfg.ListenPort == old.Config.ListenPort && listenHostKey(cfg.ListenHost) == listenHostKey(old.Config.ListenHost) {
		return nil
	}
	var free bool
	var err error
	switch {
	case old.ID != "" && s.d.CheckPortFreeForCgroup != nil:
		p, e := s.d.Manager.GetUnitProperties(ctx, old.UnitName)
		if e != nil {
			return fmt.Errorf("无法确认生产实例的控制组：%w", e)
		}
		free, err = s.d.CheckPortFreeForCgroup(cfg.ListenHost, cfg.ListenPort, p.ControlGroup)
	case s.d.CheckPortFree != nil:
		free, err = s.d.CheckPortFree(cfg.ListenHost, cfg.ListenPort)
	case s.d.CheckPortFreeForCgroup != nil:
		free, err = s.d.CheckPortFreeForCgroup(cfg.ListenHost, cfg.ListenPort, "")
	default:
		return nil
	}
	if err != nil {
		return fmt.Errorf("无法确认目标端口 %d 是否已被其他进程占用：%w", cfg.ListenPort, err)
	}
	if !free {
		return &ConflictError{Owner: fmt.Sprintf("目标端口 %d 已被其他进程占用", cfg.ListenPort)}
	}
	return nil
}

func (s *Service) planUnit(ctx context.Context, i, old Instance, after []string, direct, requested bool, opts SaveOptions) (*unitChange, error) {
	if i.DeletedAt != nil {
		return s.planDelete(ctx, i)
	}
	var ch *unitChange
	if direct {
		v, err := s.d.Registry.Get(ctx, i.Config.FrameworkVersionID)
		if err != nil {
			return nil, err
		}
		if old.ID == "" {
			i.Config.addInitialMetrics(v)
		}
		if err := ValidateConfig(i.Config, v, s.catalogFor(v.Framework)); err != nil {
			return nil, err
		}
		if err := s.checkListenPort(ctx, old, i.Config); err != nil {
			return nil, err
		}
		i.NextStartBlockedReason = ""
		ch, err = s.prepare(ctx, i, v, after, opts.ForceOverwrite)
		if err != nil {
			return nil, err
		}
		ch.validatedAt = &v.UpdatedAt
	} else {
		var err error
		ch, err = s.prepareAfter(ctx, i, after)
		if err != nil {
			return nil, err
		}
		if old.Config.Autostart == i.Config.Autostart && old.Config.StartOrder == i.Config.StartOrder && sameBody(ch) {
			return nil, nil
		}
	}
	if ch.previousState == "" {
		ch.wasEnabled = old.Config.Autostart
	}
	ch.toggle = (direct || requested) && old.Config.Autostart != i.Config.Autostart && ch.wasEnabled != i.Config.Autostart
	ch.next.CurrentRevisionID = rand.Text()
	ch.next.UpdatedAt = time.Now().UnixMilli()
	return ch, nil
}
