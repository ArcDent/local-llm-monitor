package telemetry

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"local-llm-monitor/internal/store"
)

type GPUPreference struct {
	Note          string `json:"note"`
	Monitored     bool   `json:"monitored"`
	ProcessFilter string `json:"process_filter"`
}

type GPUPreferencePatch struct {
	Note          *string `json:"note,omitempty"`
	Monitored     *bool   `json:"monitored,omitempty"`
	ProcessFilter *string `json:"process_filter,omitempty"`
}

type GPUPreferencesState struct {
	Revision  int64                    `json:"revision"`
	ChangedAt int64                    `json:"changed_at"`
	Items     map[string]GPUPreference `json:"items"`
}

func (p GPUPreferencesState) preference(id string) GPUPreference {
	if item, ok := p.Items[id]; ok {
		return item
	}
	return GPUPreference{Monitored: true, ProcessFilter: "all"}
}

const readGPUPrefs = `SELECT value FROM settings WHERE key='gpu_preferences'`

func scanGPUPrefs(row *sql.Row) (GPUPreferencesState, error) {
	state := GPUPreferencesState{Items: map[string]GPUPreference{}}
	var data []byte
	err := row.Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return state, nil
	}
	if err == nil {
		err = json.Unmarshal(data, &state)
	}
	return state, err
}

func LoadGPUPreferences(ctx context.Context, st *store.Store) (GPUPreferencesState, error) {
	return scanGPUPrefs(st.DB().QueryRowContext(ctx, readGPUPrefs))
}

func PatchGPUPreference(ctx context.Context, st *store.Store, stableID string, patch GPUPreferencePatch) (GPUPreferencesState, error) {
	var state GPUPreferencesState
	if strings.TrimSpace(stableID) == "" {
		return state, errors.New("显卡稳定设备标识不能为空")
	}
	if patch.Note != nil && utf8.RuneCountInString(*patch.Note) > 120 {
		return state, errors.New("显卡备注不能超过 120 个字符")
	}
	if f := patch.ProcessFilter; f != nil && *f != "all" && *f != "compute_managed" && *f != "hide_graphics" {
		return state, errors.New("显卡进程筛选无效")
	}
	err := st.Write(ctx, func(tx *sql.Tx) error {
		var err error
		state, err = scanGPUPrefs(tx.QueryRowContext(ctx, readGPUPrefs))
		if err != nil {
			return err
		}
		item := state.preference(stableID)
		if patch.Note != nil {
			item.Note = *patch.Note
		}
		if patch.ProcessFilter != nil {
			item.ProcessFilter = *patch.ProcessFilter
		}
		now := time.Now().UnixMilli()
		if patch.Monitored != nil && item.Monitored != *patch.Monitored {
			item.Monitored = *patch.Monitored
			state.ChangedAt = now
		}
		if previous, ok := state.Items[stableID]; ok && previous == item {
			return nil
		}
		state.Revision++
		state.Items[stableID] = item
		data, err := json.Marshal(state)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('gpu_preferences',?,?)`, string(data), now)
		return err
	})
	return state, err
}
