package store

// InstanceLabel 是查询里取界面名字的表达式，和 instance.Instance 的 Label 一致。
const InstanceLabel = `CASE WHEN display_name='' THEN name ELSE display_name END`

const instanceColumns = `(
 id TEXT PRIMARY KEY, name TEXT, unit_name TEXT,
 framework_version_id TEXT REFERENCES framework_versions(id), model_path TEXT,
 companion_paths_json TEXT, listen_host TEXT, listen_port INTEGER, api_key_file TEXT,
 args_json TEXT, env_json TEXT, working_dir TEXT, restart_policy_json TEXT,
 autostart INTEGER, start_order INTEGER, source TEXT, original_unit_name TEXT,
 current_revision_id TEXT REFERENCES revisions(id), last_healthy_revision_id TEXT REFERENCES revisions(id),
 last_unit_rev INTEGER, last_unit_sha256 TEXT, next_start_blocked_reason TEXT,
 deleted_at INTEGER, created_at INTEGER, updated_at INTEGER,
 description TEXT NOT NULL DEFAULT '', documentation_json TEXT NOT NULL DEFAULT '[]',
 display_name TEXT NOT NULL DEFAULT ''
);
`

const schema = `
CREATE TABLE IF NOT EXISTS framework_versions (
 id TEXT PRIMARY KEY, framework TEXT, version TEXT, binary_path TEXT,
 lib_paths_json TEXT, binary_digest TEXT, capabilities_json TEXT, unknown_flags_json TEXT,
 probe_status TEXT, probe_error TEXT, created_at INTEGER, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS framework_version_meta (
 version_id TEXT PRIMARY KEY REFERENCES framework_versions(id),
 install_kind TEXT NOT NULL DEFAULT 'binary', install_root TEXT NOT NULL DEFAULT '',
 digest_version INTEGER NOT NULL DEFAULT 1,
 components_json TEXT NOT NULL DEFAULT '{}', source_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS framework_download_jobs (
 id TEXT PRIMARY KEY, framework TEXT NOT NULL DEFAULT 'llama.cpp', tag TEXT NOT NULL DEFAULT '',
 asset_id INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, stage_detail TEXT NOT NULL DEFAULT '',
 target_dir TEXT NOT NULL DEFAULT '', repair_version_id TEXT NOT NULL DEFAULT '', stage_marker TEXT NOT NULL DEFAULT '',
 cleanup_pending INTEGER NOT NULL DEFAULT 0, source_summary TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
 payload_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS strata_model_jobs (
 id TEXT PRIMARY KEY, state TEXT NOT NULL, request_json TEXT NOT NULL, payload_json TEXT NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS instances ` + instanceColumns + `
CREATE UNIQUE INDEX IF NOT EXISTS instances_active_name ON instances(name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS instances_active_unit ON instances(unit_name) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS alerts (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
 since INTEGER NOT NULL, ended_at INTEGER, text TEXT NOT NULL, episode TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS remove_alerts_on_retire AFTER UPDATE OF deleted_at ON instances
 WHEN NEW.deleted_at IS NOT NULL BEGIN DELETE FROM alerts WHERE instance_id=OLD.id; END;
CREATE TABLE IF NOT EXISTS model_ids (
 model_id TEXT PRIMARY KEY COLLATE NOCASE, instance_id TEXT NOT NULL REFERENCES instances(id), position INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS release_models_on_retire AFTER UPDATE OF deleted_at ON instances
 WHEN NEW.deleted_at IS NOT NULL BEGIN DELETE FROM model_ids WHERE instance_id=OLD.id; END;
CREATE TRIGGER IF NOT EXISTS release_models_on_delete BEFORE DELETE ON instances
 BEGIN DELETE FROM model_ids WHERE instance_id=OLD.id; END;
CREATE TABLE IF NOT EXISTS revisions (
 id TEXT PRIMARY KEY, instance_id TEXT REFERENCES instances(id), rev_num INTEGER,
 summary TEXT, config_json TEXT, start_succeeded INTEGER, created_at INTEGER
);
CREATE INDEX IF NOT EXISTS revisions_instance ON revisions(instance_id, rev_num);
CREATE TABLE IF NOT EXISTS takeover_proposals (
 id TEXT PRIMARY KEY, source_unit TEXT, source_digest TEXT, snapshot_json TEXT,
 diffs_json TEXT, blockers_json TEXT, expires_at INTEGER, consumed_at INTEGER, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS switch_jobs (
 id TEXT PRIMARY KEY, proposal_id TEXT REFERENCES takeover_proposals(id), direction TEXT,
 source_unit TEXT NOT NULL, target_unit TEXT NOT NULL, instance_id TEXT REFERENCES instances(id),
 source_was_enabled INTEGER, listen_host TEXT NOT NULL, listen_port INTEGER NOT NULL,
 state TEXT, step TEXT, error_message TEXT, tail_logs TEXT,
 created_at INTEGER, updated_at INTEGER, finished_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS switch_jobs_active_source ON switch_jobs(source_unit) WHERE finished_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS switch_jobs_active_target ON switch_jobs(target_unit) WHERE finished_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS switch_jobs_active_listen ON switch_jobs(listen_host, listen_port) WHERE finished_at IS NULL;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS unit_publish_intents (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS gpu_scope_changes (ts INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS api_keys (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, scope TEXT NOT NULL, hash TEXT NOT NULL,
 domains_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, last_used_at INTEGER, last_used_from TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS api_key_name ON api_keys(name);
CREATE TABLE IF NOT EXISTS sessions (
 id TEXT PRIMARY KEY, token_hash TEXT UNIQUE, scope TEXT, token_gen INTEGER,
 created_at INTEGER, last_seen_at INTEGER, expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS series (
 id INTEGER PRIMARY KEY, object_type TEXT NOT NULL, object_id TEXT NOT NULL, metric TEXT NOT NULL,
 UNIQUE(object_type, object_id, metric)
);
CREATE TABLE IF NOT EXISTS samples_2s (
 series_id INTEGER NOT NULL REFERENCES series(id), ts INTEGER NOT NULL,
 value REAL, delta REAL, dt_ms INTEGER, missing INTEGER NOT NULL,
 PRIMARY KEY(series_id, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS samples_1m (
 series_id INTEGER NOT NULL REFERENCES series(id), ts_min INTEGER NOT NULL,
 sum REAL, dt_ms INTEGER, avg REAL, max REAL, count INTEGER,
 PRIMARY KEY(series_id, ts_min)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS requests (
 id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES instances(id),
 invocation_id TEXT NOT NULL, task_id INTEGER NOT NULL, finished_ts INTEGER NOT NULL,
 ttft_ms REAL, ttft_no_queue INTEGER, itl_ms REAL, prompt_tokens INTEGER, predicted_tokens INTEGER, eval_ms REAL,
 UNIQUE(instance_id, invocation_id, task_id, finished_ts)
);
CREATE INDEX IF NOT EXISTS requests_finished ON requests(finished_ts);
CREATE TABLE IF NOT EXISTS instance_speed_1m (
 instance_id TEXT NOT NULL REFERENCES instances(id), ts_min INTEGER NOT NULL,
 last_finished_ts INTEGER NOT NULL, predicted_tokens INTEGER NOT NULL, eval_ms REAL NOT NULL,
 PRIMARY KEY(instance_id, ts_min)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS latency_1m (
 instance_id TEXT NOT NULL REFERENCES instances(id), ts_min INTEGER NOT NULL,
 ttft_buckets_json TEXT, itl_buckets_json TEXT, ttft_no_queue INTEGER, count INTEGER,
 PRIMARY KEY(instance_id, ts_min)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS recommendation_calibrations (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 hardware_key TEXT NOT NULL,
 framework TEXT NOT NULL,
 framework_digest TEXT NOT NULL,
 model_fingerprint TEXT NOT NULL,
 quant_key TEXT NOT NULL,
 params_key TEXT NOT NULL,
 instance_id TEXT NOT NULL,
 invocation_id TEXT NOT NULL,
 predicted_vram_bytes INTEGER NOT NULL,
 measured_vram_bytes INTEGER NOT NULL,
 vram_delta_bytes INTEGER NOT NULL,
 predicted_ram_bytes INTEGER NOT NULL,
 measured_ram_bytes INTEGER NOT NULL,
 ram_delta_bytes INTEGER NOT NULL,
 created_at INTEGER NOT NULL,
 UNIQUE(instance_id, invocation_id)
);
CREATE INDEX IF NOT EXISTS recommendation_calibrations_lookup
 ON recommendation_calibrations(hardware_key, framework, framework_digest, model_fingerprint, created_at);
`
