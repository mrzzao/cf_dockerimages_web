import { Hono } from 'hono';
import type { Env, LogRow, TaskRow, UserRow } from './types';
import {
  clearCookie,
  createSession,
  currentUser,
  destroySession,
  exchangeCode,
  loginWithPassword,
  oauthAuthorizeUrl,
  oauthEnabled,
  parseCookies,
  sessionCookie,
  upsertGithubUser,
} from './auth';
import {
  createProfile,
  deleteProfile,
  hintFor,
  listProfiles,
  type AliyunCredential,
  type GithubCredential,
} from './credentials';
import { getSettings, listTasks, getTask, saveSettings } from './db';
import { advance, createTask, isDemoMode, syncAllTasks } from './runner';
import { randomHex } from './crypto';

const app = new Hono<{ Bindings: Env; Variables: { user: UserRow } }>();

const OAUTH_STATE_COOKIE = 'cfdi_oauth_state';

interface LoginBody {
  username?: string;
  password?: string;
}

interface SettingsBody {
  mainOwner?: string;
  mainRepo?: string;
  branch?: string;
  workflow?: string;
  inputSource?: string;
  inputTarget?: string;
  inputArch?: string;
  defaultGithubId?: string;
  defaultAliyunId?: string;
  keepRepo?: boolean;
}

interface TaskBody {
  source?: string;
  target?: string;
  arch?: string;
  githubId?: string;
  aliyunId?: string;
}

app.use('/api/*', async (c, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
    const origin = c.req.header('origin');
    if (origin) {
      try {
        if (new URL(origin).host !== new URL(c.req.url).host) {
          return c.json({ error: '跨站请求被拒绝' }, 403);
        }
      } catch {
        return c.json({ error: '非法 Origin' }, 403);
      }
    }
  }
  await next();
});

app.get('/api/health', (c) => c.json({ ok: true, name: 'cf-dockerimage-web' }));

app.post('/api/login', async (c) => {
  const body = await c.req.json<LoginBody>().catch((): LoginBody => ({}));
  const username = (body.username ?? '').trim();
  const password = body.password ?? '';
  if (!username || !password) return c.json({ error: '请输入用户名与密码' }, 400);
  const user = await loginWithPassword(c.env, username, password);
  if (!user) return c.json({ error: '用户名或密码错误' }, 401);
  const token = await createSession(c.env, user.id);
  const secure = new URL(c.req.url).protocol === 'https:';
  c.header('Set-Cookie', sessionCookie(token, secure));
  return c.json({ ok: true, user: publicUser(user) });
});

app.post('/api/logout', async (c) => {
  await destroySession(c.env, c.req.raw);
  c.header('Set-Cookie', clearCookie());
  return c.json({ ok: true });
});

app.get('/auth/github', (c) => {
  if (!oauthEnabled(c.env)) return c.redirect('/?error=oauth_not_configured');
  const state = randomHex(16);
  const origin = new URL(c.req.url).origin;
  const secure = new URL(c.req.url).protocol === 'https:';
  c.header(
    'Set-Cookie',
    `${OAUTH_STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`,
  );
  return c.redirect(oauthAuthorizeUrl(c.env, origin, state));
});

app.get('/auth/github/callback', async (c) => {
  const code = c.req.query('code');
  const state = c.req.query('state');
  const expected = parseCookies(c.req.header('cookie') ?? null)[OAUTH_STATE_COOKIE];
  if (!code) return c.redirect('/?error=oauth_cancelled');
  if (!state || !expected || state !== expected) return c.redirect('/?error=oauth_state_mismatch');

  const origin = new URL(c.req.url).origin;
  const result = await exchangeCode(c.env, code, origin);
  if ('error' in result) return c.redirect(`/?error=${encodeURIComponent(result.error)}`);

  const res = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${result.token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'cf-dockerimage-web',
    },
  });
  if (!res.ok) return c.redirect('/?error=github_profile_failed');
  const profile = (await res.json()) as { id: number; login: string; name: string | null; avatar_url: string | null };
  const user = await upsertGithubUser(c.env, profile, result.token);
  const token = await createSession(c.env, user.id);
  const secure = new URL(c.req.url).protocol === 'https:';
  c.header('Set-Cookie', sessionCookie(token, secure));
  return c.redirect('/');
});

app.use('/api/*', async (c, next) => {
  if (c.req.path === '/api/login' || c.req.path === '/api/health') return next();
  const user = await currentUser(c.env, c.req.raw);
  if (!user) return c.json({ error: '未登录' }, 401);
  c.set('user', user);
  await next();
});

app.get('/api/state', async (c) => {
  const user = c.get('user');
  const [settings, profiles, tasks] = await Promise.all([
    getSettings(c.env, user.id),
    listProfiles(c.env, user.id),
    listTasks(c.env, user.id, 12),
  ]);

  const withLogs = [];
  for (const task of tasks) {
    const logs = await c.env.DB.prepare(
      'SELECT * FROM task_logs WHERE task_id = ? ORDER BY id DESC LIMIT 40',
    )
      .bind(task.id)
      .all<LogRow>();
    withLogs.push({
      ...publicTask(task),
      logs: (logs.results ?? []).reverse().map((l) => ({
        ts: l.ts,
        level: l.level,
        line: l.line,
      })),
    });
  }

  return c.json({
    user: publicUser(user),
    appName: c.env.APP_NAME || '镜像转存控制台',
    demo: isDemoMode(c.env, user),
    oauthEnabled: oauthEnabled(c.env),
    settings: {
      mainOwner: settings.main_owner,
      mainRepo: settings.main_repo,
      branch: settings.branch,
      workflow: settings.workflow,
      inputSource: settings.input_source,
      inputTarget: settings.input_target,
      inputArch: settings.input_arch,
      defaultGithubId: settings.default_github_id,
      defaultAliyunId: settings.default_aliyun_id,
      keepRepo: settings.keep_repo === 1,
    },
    profiles: {
      github: profiles.filter((p) => p.kind === 'github').map(publicProfile),
      aliyun: profiles.filter((p) => p.kind === 'aliyun').map(publicProfile),
    },
    tasks: withLogs,
  });
});

app.post('/api/settings', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<SettingsBody>().catch((): SettingsBody => ({}));
  const current = await getSettings(c.env, user.id);
  const mainRepo = (body.mainRepo ?? '').trim();
  if (!mainRepo) return c.json({ error: '仓库名不能为空' }, 400);
  const settings = await saveSettings(c.env, user.id, {
    main_owner: (body.mainOwner ?? '').trim(),
    main_repo: mainRepo,
    branch: (body.branch ?? 'main').trim() || 'main',
    workflow: (body.workflow ?? 'api_hook.yaml').trim() || 'api_hook.yaml',
    input_source: (body.inputSource ?? 'source_image').trim() || 'source_image',
    input_target: (body.inputTarget ?? 'target_image').trim() || 'target_image',
    input_arch: (body.inputArch ?? current.input_arch ?? 'arch').trim(),
    default_github_id: body.defaultGithubId ?? current.default_github_id,
    default_aliyun_id: body.defaultAliyunId ?? current.default_aliyun_id,
    keep_repo: body.keepRepo ? 1 : 0,
  });
  return c.json({ ok: true, settings });
});

app.post('/api/credentials', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<Record<string, string>>().catch(() => ({}) as Record<string, string>);
  const kind = body.kind;
  if (kind === 'github') {
    const token = (body.token ?? '').trim();
    if (!token) return c.json({ error: 'Token 不能为空' }, 400);
    const label = (body.label ?? '').trim() || 'GitHub 账号';
    const cred: GithubCredential = { token, source: 'pat' };
    const id = await createProfile(c.env, user.id, 'github', label, cred, hintFor(token));
    return c.json({ ok: true, id });
  }
  if (kind === 'aliyun') {
    const registry = (body.registry ?? '').trim();
    const namespace = (body.namespace ?? '').trim();
    const username = (body.username ?? '').trim();
    const password = body.password ?? '';
    if (!registry || !namespace || !username || !password) {
      return c.json({ error: 'registry / 命名空间 / 用户名 / 密码 均为必填' }, 400);
    }
    const cred: AliyunCredential = {
      registry,
      namespace,
      username,
      password,
      accessKeyId: (body.accessKeyId ?? '').trim() || undefined,
      accessKeySecret: (body.accessKeySecret ?? '').trim() || undefined,
    };
    const label = (body.label ?? '').trim() || '阿里云仓库';
    const id = await createProfile(c.env, user.id, 'aliyun', label, cred, hintFor(password));
    return c.json({ ok: true, id });
  }
  return c.json({ error: '未知的凭据类型' }, 400);
});

app.delete('/api/credentials/:id', async (c) => {
  const user = c.get('user');
  const ok = await deleteProfile(c.env, user.id, c.req.param('id'));
  if (!ok) return c.json({ error: '凭据不存在' }, 404);
  return c.json({ ok: true });
});

app.post('/api/tasks', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<TaskBody>().catch((): TaskBody => ({}));
  const source = (body.source ?? '').trim();
  if (!source) return c.json({ error: '请输入源镜像地址' }, 400);
  try {
    const arch = body.arch === 'arm64' ? 'arm64' : 'amd64';
    const task = await createTask(c.env, user, {
      source,
      target: body.target,
      arch,
      githubId: body.githubId,
      aliyunId: body.aliyunId,
    });
    return c.json({ ok: true, task: publicTask(task) });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/tasks/:id/sync', async (c) => {
  const user = c.get('user');
  const task = await getTask(c.env, c.req.param('id'));
  if (!task || task.user_id !== user.id) return c.json({ error: '任务不存在' }, 404);
  await advance(c.env, task.id);
  const updated = await getTask(c.env, task.id);
  return c.json({ ok: true, task: updated ? publicTask(updated) : null });
});

app.onError((err, c) => {
  console.error('worker error', err);
  return c.json({ error: err instanceof Error ? err.message : '服务器内部错误' }, 500);
});

function publicUser(user: UserRow) {
  return {
    id: user.id,
    login: user.login,
    name: user.name,
    avatarUrl: user.avatar_url,
    provider: user.provider,
  };
}

function publicTask(task: TaskRow) {
  return {
    id: task.id,
    seq: task.seq,
    source: task.source_image,
    target: task.target_image,
    cloneRepo: task.clone_repo,
    arch: task.arch,
    githubProfile: task.github_profile,
    aliyunProfile: task.aliyun_profile,
    state: task.state,
    message: task.message,
    conclusion: task.conclusion,
    runUrl: task.run_url,
    repoDeleted: task.repo_deleted === 1,
    createdAt: task.created_at,
    updatedAt: task.updated_at,
  };
}

function publicProfile(profile: {
  id: string;
  label: string;
  hint: string;
  cipherPreview: string;
  updated_at: number;
}) {
  return {
    id: profile.id,
    label: profile.label,
    hint: profile.hint,
    cipherPreview: profile.cipherPreview,
    updatedAt: profile.updated_at,
  };
}

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(syncAllTasks(env));
  },
} satisfies ExportedHandler<Env>;
