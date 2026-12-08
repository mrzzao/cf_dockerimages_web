CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  login TEXT NOT NULL,
  name TEXT,
  avatar_url TEXT,
  provider TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS credentials (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ct TEXT NOT NULL,
  iv TEXT NOT NULL,
  hint TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
);

CREATE TABLE IF NOT EXISTS settings (
  user_id TEXT PRIMARY KEY,
  main_owner TEXT NOT NULL DEFAULT '',
  main_repo TEXT NOT NULL DEFAULT 'docker_image_pusher',
  branch TEXT NOT NULL DEFAULT 'main',
  workflow TEXT NOT NULL DEFAULT 'api_hook.yaml',
  input_source TEXT NOT NULL DEFAULT 'source_image',
  input_target TEXT NOT NULL DEFAULT 'target_image',
  keep_repo INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  source_image TEXT NOT NULL,
  target_image TEXT NOT NULL,
  clone_repo TEXT NOT NULL,
  state TEXT NOT NULL,
  message TEXT,
  conclusion TEXT,
  run_id TEXT,
  run_url TEXT,
  meta TEXT NOT NULL DEFAULT '{}',
  repo_deleted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);

CREATE TABLE IF NOT EXISTS task_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  line TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_logs ON task_logs(task_id, id);
