package store

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"sync"

	"local-llm-monitor/internal/platform"
	_ "modernc.org/sqlite"
)

var ErrClosed = errors.New("存储层已关闭")

type writeJob struct {
	ctx    context.Context
	fn     func(*sql.Tx) error
	result chan error
}

type Store struct {
	db        *sql.DB
	writes    chan writeJob
	done      chan struct{}
	gate      sync.RWMutex
	closed    bool
	closeOnce sync.Once
	closeErr  error
}

func Open(dbPath string) (*Store, error) {
	if err := platform.EnsurePrivateDir(filepath.Dir(dbPath)); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(dbPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	if err := platform.VerifyPrivateFile(dbPath); err != nil {
		return nil, err
	}
	absolute, err := filepath.Abs(dbPath)
	if err != nil {
		return nil, err
	}
	uri := url.URL{Scheme: "file", Path: absolute}
	// These pragmas must apply to every connection, not only the first pooled connection.
	uri.RawQuery = "_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(ON)&_pragma=synchronous(FULL)"
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return nil, err
	}
	if err := migrateInstanceUnitMeta(db); err != nil {
		db.Close()
		return nil, err
	}
	if err := migrateInstanceNames(db); err != nil {
		db.Close()
		return nil, err
	}
	s := &Store{db: db, writes: make(chan writeJob), done: make(chan struct{})}
	go s.runWriter()
	if err := s.Write(context.Background(), func(tx *sql.Tx) error {
		_, err := tx.Exec(schema)
		return err
	}); err != nil {
		s.Close()
		return nil, err
	}
	return s, nil
}

// 旧库缺少单元元数据列时在表重建或正常打开前幂等补列，保持 SELECT * 列顺序一致。
func migrateInstanceUnitMeta(db *sql.DB) error {
	ctx := context.Background()
	var exists bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='instances')`).Scan(&exists); err != nil || !exists {
		return err
	}
	rows, err := db.QueryContext(ctx, `SELECT name FROM pragma_table_info('instances')`)
	if err != nil {
		return err
	}
	cols := map[string]bool{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			return err
		}
		cols[name] = true
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, col := range []struct{ name, ddl string }{
		{"description", "ALTER TABLE instances ADD COLUMN description TEXT NOT NULL DEFAULT ''"},
		{"documentation_json", "ALTER TABLE instances ADD COLUMN documentation_json TEXT NOT NULL DEFAULT '[]'"},
		{"display_name", "ALTER TABLE instances ADD COLUMN display_name TEXT NOT NULL DEFAULT ''"},
	} {
		if cols[col.name] {
			continue
		}
		if _, err := db.ExecContext(ctx, col.ddl); err != nil {
			return err
		}
	}
	return nil
}

// SQLite 不能直接删除表内的 UNIQUE 约束。重建表时仅在这条连接上暂停外键检查。
func migrateInstanceNames(db *sql.DB) error {
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	var legacy bool
	if err = conn.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pragma_index_list('instances') WHERE origin='u')`).Scan(&legacy); err != nil || !legacy {
		return err
	}
	if _, err = conn.ExecContext(ctx, "PRAGMA foreign_keys=OFF"); err != nil {
		return err
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`CREATE TABLE instances_new ` + instanceColumns + `
 INSERT INTO instances_new SELECT * FROM instances;
 DROP TABLE instances;
 ALTER TABLE instances_new RENAME TO instances;` + schema); err != nil {
		return err
	}
	var invalid bool
	if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)").Scan(&invalid); err != nil {
		return err
	}
	if invalid {
		return errors.New("实例表迁移后外键校验失败")
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	_, err = conn.ExecContext(ctx, "PRAGMA foreign_keys=ON")
	return err
}

// DB is for read-only queries; mutations must use Write.
func (s *Store) DB() *sql.DB { return s.db }

func (s *Store) Write(ctx context.Context, fn func(tx *sql.Tx) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	job := writeJob{ctx: ctx, fn: fn, result: make(chan error, 1)}
	s.gate.RLock()
	if s.closed {
		s.gate.RUnlock()
		return ErrClosed
	}
	select {
	case s.writes <- job:
		s.gate.RUnlock()
		// Once accepted, report the transaction outcome rather than an ambiguous cancellation.
		return <-job.result
	case <-ctx.Done():
		s.gate.RUnlock()
		return ctx.Err()
	}
}

func (s *Store) runWriter() {
	defer close(s.done)
	for job := range s.writes {
		job.result <- s.transact(job)
	}
}

func (s *Store) transact(job writeJob) error {
	tx, err := s.db.BeginTx(job.ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := job.fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) Close() error {
	s.closeOnce.Do(func() {
		s.gate.Lock()
		s.closed = true
		close(s.writes)
		s.gate.Unlock()
		<-s.done
		s.closeErr = s.db.Close()
	})
	return s.closeErr
}
