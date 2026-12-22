package telemetry

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"strconv"
	"time"

	"local-llm-monitor/internal/hostprobe"
)

func mergeKnownGPUs(static, seen []hostprobe.GPUInfo) []hostprobe.GPUInfo {
	known := slices.Clone(seen)
	for _, g := range static {
		i := slices.IndexFunc(known, func(c hostprobe.GPUInfo) bool { return c.StableID == g.StableID })
		if i < 0 {
			known = append(known, g)
			continue
		}
		c := &known[i]
		c.StableIDSource = cmp.Or(c.StableIDSource, g.StableIDSource)
		c.Name, c.Vendor = cmp.Or(c.Name, g.Name), cmp.Or(c.Vendor, g.Vendor)
		c.TotalVRAMBytes = cmp.Or(c.TotalVRAMBytes, g.TotalVRAMBytes)
		c.UnsupportedReason = g.UnsupportedReason
	}
	return known
}

type recordedScope struct {
	IDs                    []string
	PreferenceAt, SampleAt int64
}

// 范围和切点与样本一起提交，重启后不会把同一份偏好再算成一次切换。
func (s *Scheduler) writeWithGPUScope(ctx context.Context, ts int64, live *LiveGPUSnapshot, write func(*sql.Tx) error) error {
	if s.scope == nil {
		var saved recordedScope
		raw, err := s.Store.GetSetting(ctx, "sampled_gpu_scope")
		if err == nil {
			if err = json.Unmarshal([]byte(raw), &saved); err != nil {
				return err
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		s.scope = &saved
	}
	prev := s.scope
	next := recordedScope{PreferenceAt: live.GPUScope.PrefsChangedAt, SampleAt: prev.SampleAt, IDs: []string{}}
	live.GPUScope.ScopeChangedAt = prev.SampleAt
	if len(live.Cards) == 0 {
		return s.Store.Write(ctx, write)
	}
	for i, c := range live.Cards {
		if c.Monitored {
			id := c.StableID
			if id == "" {
				id = strconv.Itoa(i)
			}
			next.IDs = append(next.IDs, id)
		}
	}
	slices.Sort(next.IDs)
	changed := next.PreferenceAt != prev.PreferenceAt || prev.IDs != nil && !slices.Equal(prev.IDs, next.IDs)
	if !changed && prev.IDs != nil {
		return s.Store.Write(ctx, write)
	}
	if changed {
		next.SampleAt = ts
	}
	data, err := json.Marshal(next)
	if err != nil {
		return err
	}
	err = s.Store.Write(ctx, func(tx *sql.Tx) error {
		if changed {
			if _, err := tx.ExecContext(ctx, "INSERT OR IGNORE INTO gpu_scope_changes(ts) VALUES(?)", next.SampleAt); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('sampled_gpu_scope',?,?)`, string(data), ts); err != nil {
			return err
		}
		return write(tx)
	})
	if err == nil {
		s.scope = &next
		live.GPUScope.ScopeChangedAt = next.SampleAt
	}
	return err
}

func (s *Scheduler) migrationCandidates(cards []LiveGPUCard, static []hostprobe.GPUInfo) []LiveGPUCard {
	var result []LiveGPUCard
	for _, card := range cards {
		matches := 0
		for _, c := range cards {
			if c.Index == card.Index || c.StableID == card.StableID {
				matches++
			}
		}
		confirmed := s.Snapshot == nil && len(static) == 0
		for _, c := range static {
			if c.Index == card.Index && c.StableID == card.StableID && !confirmed {
				confirmed = true
			} else if c.Index == card.Index || c.StableID == card.StableID {
				confirmed = false
				break
			}
		}
		// 仅由下标生成的标识无法区分漏报前后的两张卡。
		indexOnly := card.StableIDSource == "index" && len(static) > len(cards)
		if card.StableID == "" || matches != 1 || !confirmed || indexOnly {
			slog.Warn("无法确认显卡下标与稳定设备标识的对应关系，保留原下标的历史数据", "index", card.Index, "stable_id", card.StableID)
			continue
		}
		result = append(result, card)
	}
	for _, g := range static {
		if !slices.ContainsFunc(cards, func(c LiveGPUCard) bool { return c.Index == g.Index }) {
			slog.Warn("首次实时采集缺少显卡，保留原下标的历史数据", "index", g.Index)
		}
	}
	return result
}

func (s *Scheduler) migrateGPU(ctx context.Context, cards []LiveGPUCard, static []hostprobe.GPUInfo) error {
	return s.Store.Write(ctx, func(tx *sql.Tx) error {
		// 标记与迁移一起提交，重启后新增的卡不能认领首次探测未匹配的下标。
		result, err := tx.ExecContext(ctx, `INSERT INTO settings(key,value,updated_at) VALUES('gpu_stable_id_migrated','1',?) ON CONFLICT(key) DO NOTHING`, time.Now().UnixMilli())
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil || n == 0 {
			return err
		}
		for _, card := range s.migrationCandidates(cards, static) {
			old, id := strconv.Itoa(card.Index), card.StableID
			if id == old {
				continue
			}
			// 没有同名目标时直接保留序列编号。冲突时按时间合并，优先保留有效的稳定标识读数。
			if _, err := tx.ExecContext(ctx, `UPDATE OR IGNORE series SET object_id=? WHERE object_type='gpu' AND object_id=?`, id, old); err != nil {
				return err
			}
			rows, err := tx.QueryContext(ctx, `SELECT a.id,b.id FROM series a JOIN series b ON b.object_type=a.object_type AND b.metric=a.metric
    WHERE a.object_type='gpu' AND a.object_id=? AND b.object_id=?`, old, id)
			if err != nil {
				return err
			}
			var pairs [][2]int64
			for rows.Next() {
				var pair [2]int64
				if err := rows.Scan(&pair[0], &pair[1]); err != nil {
					rows.Close()
					return err
				}
				pairs = append(pairs, pair)
			}
			if err := rows.Close(); err != nil {
				return err
			}
			if err := rows.Err(); err != nil {
				return err
			}
			for _, pair := range pairs {
				if err := mergeGPUSeries(ctx, tx, pair[0], pair[1]); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func mergeGPUSeries(ctx context.Context, tx *sql.Tx, old, target int64) error {
	// 必须在秒级去重前分别核对两侧，过期清理可能只删掉了一侧的部分明细。
	rows, err := tx.QueryContext(ctx, `WITH conflicts AS (
 SELECT a.ts_min, a.count old_count, b.count target_count,
 coalesce((SELECT max(ts) FROM gpu_scope_changes WHERE ts>=a.ts_min AND ts<a.ts_min+60000),a.ts_min) cut
 FROM samples_1m a JOIN samples_1m b ON b.ts_min=a.ts_min
 WHERE a.series_id=?1 AND b.series_id=?2 AND a.count>0 AND b.count>0)
 SELECT ts_min FROM conflicts
 WHERE old_count=(SELECT count(`+sampleValue+`) FROM samples_2s WHERE series_id=?1 AND ts>=cut AND ts<ts_min+60000 AND NOT missing)
 AND target_count=(SELECT count(`+sampleValue+`) FROM samples_2s WHERE series_id=?2 AND ts>=cut AND ts<ts_min+60000 AND NOT missing)`, old, target)
	if err != nil {
		return err
	}
	defer rows.Close()
	var conflicts []int64
	for rows.Next() {
		var ts int64
		if err := rows.Scan(&ts); err != nil {
			return err
		}
		conflicts = append(conflicts, ts)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO samples_2s SELECT ?2,ts,value,delta,dt_ms,missing FROM samples_2s WHERE series_id=?1
 ON CONFLICT(series_id,ts) DO UPDATE SET value=excluded.value,delta=excluded.delta,dt_ms=excluded.dt_ms,missing=0 WHERE missing=1 AND excluded.missing=0`, old, target)
	if err != nil {
		return err
	}
	// 先按样本数合并，明细完整的冲突分钟再按去重后的秒级读数重算。
	_, err = tx.ExecContext(ctx, `INSERT INTO samples_1m SELECT ?2,ts_min,sum,dt_ms,avg,max,count FROM samples_1m WHERE series_id=?1
 ON CONFLICT(series_id,ts_min) DO UPDATE SET sum=coalesce(sum+excluded.sum,sum,excluded.sum),
 dt_ms=coalesce(dt_ms+excluded.dt_ms,dt_ms,excluded.dt_ms),
 avg=(coalesce(avg*count,0)+excluded.avg*excluded.count)*1.0/(coalesce(count,0)+excluded.count),
 max=coalesce(max(max,excluded.max),max,excluded.max),count=coalesce(count,0)+excluded.count WHERE excluded.count>0`, old, target)
	if err != nil {
		return err
	}
	for _, ts := range conflicts {
		if _, err := tx.ExecContext(ctx, rollupSamples+` WHERE series_id=?3 GROUP BY series_id`, ts, ts+minuteMS, target); err != nil {
			return err
		}
	}
	for _, stmt := range []string{`DELETE FROM samples_2s WHERE series_id=?`, `DELETE FROM samples_1m WHERE series_id=?`, `DELETE FROM series WHERE id=?`} {
		if _, err := tx.ExecContext(ctx, stmt, old); err != nil {
			return err
		}
	}
	return nil
}
