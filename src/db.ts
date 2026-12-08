import type { Env, SettingsRow, TaskRow, UserRow } from './types';

export const DEFAULT_SETTINGS: Omit<SettingsRow, 'user_id' | 'updated_at'> = {
  main_owner: '',
  main_repo: 'docker_image_pusher',
  branch: 'main',
  workflow: 'api_hook.yaml',
  input_source: 'source_image',
  input_target: 'target_image',
  input_arch: 'arch',
  default_github_id: '',
  default_aliyun_id: '',
  keep_repo: 0,
};

export async function getSettings(env: Env, userId: string): Promise<SettingsRow> {
  const row = await env.DB.prepare('SELECT * FROM settings WHERE user_id = ?')
    .bind(userId)
    .first<SettingsRow>();
  if (row) return row;
  return { user_id: userId, ...DEFAULT_SETTINGS, updated_at: Date.now() };
}

export async function saveSettings(
  env: Env,
  userId: string,
  patch: Partial<Omit<SettingsRow, 'user_id'>>,
): Promise<SettingsRow> {
  const current = await getSettings(env, userId);
  const next: SettingsRow = {
    ...current,
    ...patch,
    user_id: userId,
    updated_at: Date.now(),
  };
  await env.DB.prepare(
    `INSERT INTO settings (user_id, main_owner, main_repo, branch, workflow, input_source, input_target, input_arch, default_github_id, default_aliyun_id, keep_repo, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       main_owner = excluded.main_owner,
       main_repo = excluded.main_repo,
       branch = excluded.branch,
       workflow = excluded.workflow,
       input_source = excluded.input_source,
       input_target = excluded.input_target,
       input_arch = excluded.input_arch,
       default_github_id = excluded.default_github_id,
       default_aliyun_id = excluded.default_aliyun_id,
       keep_repo = excluded.keep_repo,
       updated_at = excluded.updated_at`,
  )
    .bind(
      next.user_id,
      next.main_owner,
      next.main_repo,
      next.branch,
      next.workflow,
      next.input_source,
      next.input_target,
      next.input_arch,
      next.default_github_id,
      next.default_aliyun_id,
      next.keep_repo,
      next.updated_at,
    )
    .run();
  return next;
}

export async function getUser(env: Env, userId: string): Promise<UserRow | null> {
  return env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<UserRow>();
}

export async function listTasks(env: Env, userId: string, limit = 30): Promise<TaskRow[]> {
  const res = await env.DB.prepare(
    'SELECT * FROM tasks WHERE user_id = ? ORDER BY created_at DESC LIMIT ?',
  )
    .bind(userId, limit)
    .all<TaskRow>();
  return res.results ?? [];
}

export async function getTask(env: Env, id: string): Promise<TaskRow | null> {
  return env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first<TaskRow>();
}

export async function addLog(
  env: Env,
  taskId: string,
  line: string,
  level: 'info' | 'warn' | 'error' | 'ok' = 'info',
): Promise<void> {
  await env.DB.prepare('INSERT INTO task_logs (task_id, ts, level, line) VALUES (?, ?, ?, ?)')
    .bind(taskId, Date.now(), level, line)
    .run();
}

export async function updateTask(
  env: Env,
  id: string,
  patch: Partial<Pick<TaskRow, 'state' | 'message' | 'conclusion' | 'run_id' | 'run_url' | 'meta' | 'repo_deleted'>>,
): Promise<void> {
  const task = await getTask(env, id);
  if (!task) return;
  const next = { ...task, ...patch };
  await env.DB.prepare(
    `UPDATE tasks SET state = ?, message = ?, conclusion = ?, run_id = ?, run_url = ?, meta = ?, repo_deleted = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(
      next.state,
      next.message,
      next.conclusion,
      next.run_id,
      next.run_url,
      next.meta,
      next.repo_deleted,
      Date.now(),
      id,
    )
    .run();
}
