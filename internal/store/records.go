package store

import (
	"context"
	"database/sql"
	"time"
)

func (s *Store) GetSetting(ctx context.Context, key string) (string, error) {
	var value string
	err := s.db.QueryRowContext(ctx, "SELECT value FROM settings WHERE key=?", key).Scan(&value)
	return value, err
}

func (s *Store) SetSetting(ctx context.Context, key, value string) error {
	return s.Write(ctx, func(tx *sql.Tx) error {
		return SetSettingTx(ctx, tx, key, value)
	})
}

func SetSettingTx(ctx context.Context, tx *sql.Tx, key, value string) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)
   ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`, key, value, time.Now().UnixMilli())
	return err
}

func (s *Store) EnsureSeries(ctx context.Context, objectType, objectID, metric string) (int64, error) {
	var id int64
	err := s.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, "INSERT INTO series(object_type,object_id,metric) VALUES(?,?,?) ON CONFLICT(object_type,object_id,metric) DO NOTHING", objectType, objectID, metric); err != nil {
			return err
		}
		return tx.QueryRowContext(ctx, "SELECT id FROM series WHERE object_type=? AND object_id=? AND metric=?", objectType, objectID, metric).Scan(&id)
	})
	return id, err
}

// TS is Unix milliseconds. Nil values preserve unavailable metrics instead of storing zero.
type Sample2s struct {
	SeriesID, TS int64
	Value, Delta *float64
	DTMs         int64
	Missing      bool
}

func (s *Store) InsertSamples2s(ctx context.Context, samples []Sample2s) error {
	return s.Write(ctx, func(tx *sql.Tx) error {
		return InsertSamples2sTx(ctx, tx, samples)
	})
}

func InsertSamples2sTx(ctx context.Context, tx *sql.Tx, samples []Sample2s) error {
	stmt, err := tx.PrepareContext(ctx, "INSERT INTO samples_2s(series_id,ts,value,delta,dt_ms,missing) VALUES(?,?,?,?,?,?)")
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, sample := range samples {
		if _, err := stmt.ExecContext(ctx, sample.SeriesID, sample.TS, sample.Value, sample.Delta, sample.DTMs, sample.Missing); err != nil {
			return err
		}
	}
	return nil
}

type Request struct {
	InstanceID, InvocationID      string
	TaskID, FinishedTS            int64
	TTFTMs, ITLMs, EvalMs         *float64
	TTFTNoQueue                   bool
	PromptTokens, PredictedTokens int64
}

func (s *Store) InsertRequest(ctx context.Context, request Request) error {
	return s.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO requests(instance_id,invocation_id,task_id,finished_ts,ttft_ms,ttft_no_queue,itl_ms,prompt_tokens,predicted_tokens,eval_ms)
   VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(instance_id,invocation_id,task_id,finished_ts) DO NOTHING`,
			request.InstanceID, request.InvocationID, request.TaskID, request.FinishedTS,
			request.TTFTMs, request.TTFTNoQueue, request.ITLMs, request.PromptTokens, request.PredictedTokens, request.EvalMs)
		return err
	})
}

// CalibrationRecord 记录一次独立启动的空载实测值，差值为实测值减预计值。
type CalibrationRecord struct {
	ID                                                        int64
	HardwareKey, Framework, FrameworkDigest, ModelFingerprint string
	QuantKey, ParamsKey, InstanceID, InvocationID             string
	PredictedVRAMBytes, MeasuredVRAMBytes, VRAMDeltaBytes     int64
	PredictedRAMBytes, MeasuredRAMBytes, RAMDeltaBytes        int64
	CreatedAt                                                 int64
}
