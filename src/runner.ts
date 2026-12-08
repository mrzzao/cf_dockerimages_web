import type { Env, TaskMeta, TaskRow, UserRow } from './types';
import { addLog, getSettings, getTask, getUser, listTasks, updateTask } from './db';
import { getGithubClient } from './githubFactory';
import {
  readByIdOrDefault,
  type AliyunCredential,
  type GithubCredential,
} from './credentials';
import { GithubError } from './github';

const TERMINAL = new Set(['done', 'failed']);
const FORK_TIMEOUT_MS = 10 * 60 * 1000;
const RUN_TIMEOUT_MS = 3 * 60 * 60 * 1000;

export function isDemoMode(env: Env, user: UserRow): boolean {
  return env.DEMO_MODE === '1' || user.provider === 'local';
}

export function parseImageRef(ref: string): { repo: string; tag: string } {
  const clean = ref.trim().split('@')[0];
  const lastSlash = clean.lastIndexOf('/');
  const lastColon = clean.lastIndexOf(':');
  if (lastColon > lastSlash) {
    return { repo: clean.slice(0, lastColon), tag: clean.slice(lastColon + 1) || 'latest' };
  }
  return { repo: clean, tag: 'latest' };
}

export async function buildTarget(
  env: Env,
  user: UserRow,
  source: string,
  aliyunId: string | undefined,
  arch: 'amd64' | 'arm64',
): Promise<string> {
  const found = await readByIdOrDefault<AliyunCredential>(env, user.id, 'aliyun', aliyunId);
  const demo = isDemoMode(env, user);
  const registry = found?.value.registry || (demo ? 'registry.cn-hangzhou.aliyuncs.com' : '');
  const namespace = found?.value.namespace || (demo ? 'demo-ns' : '');
  if (!registry || !namespace) {
    throw new Error('尚未配置阿里云仓库，请在“凭据”中填写，或手动指定目标镜像');
  }
  const { repo, tag } = parseImageRef(source);
  const name = repo.split('/').pop() ?? repo;
  const finalTag = arch === 'arm64' && !tag.endsWith('-arm64') ? `${tag}-arm64` : tag;
  return `${registry.replace(/\/$/, '')}/${namespace}/${name}:${finalTag}`;
}

export interface CreateTaskInput {
  source: string;
  target?: string;
  arch?: string;
  githubId?: string;
  aliyunId?: string;
}

export async function createTask(
  env: Env,
  user: UserRow,
  input: CreateTaskInput,
): Promise<TaskRow> {
  const source = input.source.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._\-/:@]*$/.test(source) || !source.includes('/') && !source.includes(':')) {
    throw new Error('镜像地址格式不正确，例如 nginx:1.25 或 ghcr.io/owner/app:v1');
  }
  const settings = await getSettings(env, user.id);
  if (!settings.main_owner.trim() || !settings.main_repo.trim()) {
    throw new Error('请先在“主仓库配置”中填写仓库 owner 与仓库名');
  }

  const arch: 'amd64' | 'arm64' = input.arch === 'arm64' ? 'arm64' : 'amd64';
  const demo = isDemoMode(env, user);
  const github = await readByIdOrDefault<GithubCredential>(env, user.id, 'github', input.githubId);
  const aliyun = await readByIdOrDefault<AliyunCredential>(env, user.id, 'aliyun', input.aliyunId);
  if (!demo && !github) throw new Error('请先在“凭据”中添加 GitHub 账号，并在发起转存时选择');
  if (!demo && !aliyun) throw new Error('请先在“凭据”中添加阿里云仓库，并在发起转存时选择');

  const seqRow = await env.DB.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS s FROM tasks WHERE user_id = ?',
  )
    .bind(user.id)
    .first<{ s: number }>();
  const seq = (seqRow?.s ?? 0) + 1;
  const safeBase = settings.main_repo.replace(/[^A-Za-z0-9._-]/g, '-');
  const cloneRepo = `${safeBase}-${String(seq).padStart(4, '0')}`;

  const target = input.target?.trim() || (await buildTarget(env, user, source, aliyun?.profile.id, arch));
  if (!target) throw new Error('目标镜像不能为空');

  const meta: TaskMeta = {
    mainOwner: settings.main_owner.trim(),
    mainRepo: settings.main_repo.trim(),
    branch: settings.branch || 'main',
    workflow: settings.workflow || 'api_hook.yaml',
    inputSource: settings.input_source || 'source_image',
    inputTarget: settings.input_target || 'target_image',
    inputArch: settings.input_arch || 'arch',
    owner: user.login,
    keepRepo: settings.keep_repo === 1,
    arch,
    githubId: github?.profile.id ?? '',
    aliyunId: aliyun?.profile.id ?? '',
    githubLabel: github?.profile.label ?? '演示账号',
    aliyunLabel: aliyun?.profile.label ?? '演示仓库',
  };

  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO tasks (id, user_id, seq, source_image, target_image, clone_repo, arch, github_profile, aliyun_profile, state, message, meta, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', '任务已创建', ?, ?, ?)`,
  )
    .bind(
      id,
      user.id,
      seq,
      source,
      target,
      cloneRepo,
      arch,
      meta.githubLabel,
      meta.aliyunLabel,
      JSON.stringify(meta),
      now,
      now,
    )
    .run();
  await addLog(env, id, `任务 #${seq} 创建：${source} → ${target}`);
  await addLog(env, id, `架构 linux/${arch} · GitHub: ${meta.githubLabel} · 阿里云: ${meta.aliyunLabel}`);
  await addLog(env, id, `临时仓库名：${cloneRepo}（来自 ${meta.mainOwner}/${meta.mainRepo}）`);

  const task = await getTask(env, id);
  if (!task) throw new Error('任务写入失败');
  await advance(env, id);
  return (await getTask(env, id)) ?? task;
}

async function fail(env: Env, task: TaskRow, message: string): Promise<void> {
  await addLog(env, task.id, message, 'error');
  await updateTask(env, task.id, { state: 'failed', message });
}

export async function advance(env: Env, taskId: string): Promise<void> {
  const task = await getTask(env, taskId);
  if (!task || TERMINAL.has(task.state)) return;
  const user = await getUser(env, task.user_id);
  if (!user) return;
  const meta = JSON.parse(task.meta) as TaskMeta;

  try {
    if (isDemoMode(env, user)) {
      await advanceDemo(env, task, meta);
    } else {
      await advanceReal(env, user, task, meta);
    }
  } catch (err) {
    const message = err instanceof GithubError
      ? `GitHub API 错误 ${err.status}: ${err.message}`
      : err instanceof Error
        ? err.message
        : String(err);
    await fail(env, task, message);
  }
}

async function advanceReal(env: Env, user: UserRow, task: TaskRow, meta: TaskMeta): Promise<void> {
  const gh = await getGithubClient(env, user.id, meta.githubId);
  if (!gh) {
    await fail(env, task, '未配置 GitHub Token，无法调用 GitHub API');
    return;
  }
  const elapsed = Date.now() - task.created_at;

  switch (task.state) {
    case 'created': {
      await addLog(env, task.id, `请求 Fork ${meta.mainOwner}/${meta.mainRepo} → ${meta.owner}/${task.clone_repo}`);
      await gh.forkRepo(meta.mainOwner, meta.mainRepo, task.clone_repo);
      await updateTask(env, task.id, { state: 'forking', message: '等待 GitHub 创建临时仓库…' });
      return;
    }

    case 'forking': {
      if (elapsed > FORK_TIMEOUT_MS) {
        await fail(env, task, '等待 Fork 超时（10 分钟），请检查仓库是否存在/是否有 Fork 权限');
        return;
      }
      const repo = await gh.getRepo(meta.owner, task.clone_repo);
      if (!repo) {
        // 部分情况下 name 参数被忽略，回退到对同名 fork 重命名
        if (elapsed > 45_000) {
          const fallback = await gh.getRepo(meta.owner, meta.mainRepo);
          if (fallback?.fork) {
            await gh.renameRepo(meta.owner, meta.mainRepo, task.clone_repo);
            await addLog(env, task.id, '检测到 Fork 未按指定名称创建，已自动重命名');
          }
        }
        await updateTask(env, task.id, { message: 'GitHub 正在创建仓库，稍后重试…' });
        return;
      }
      await addLog(env, task.id, `临时仓库已就绪：${repo.full_name}`, 'ok');
      await updateTask(env, task.id, { state: 'secrets', message: '写入阿里云凭据到仓库 Secrets…' });
      return;
    }

    case 'secrets': {
      const found = await readByIdOrDefault<AliyunCredential>(env, user.id, 'aliyun', meta.aliyunId);
      const cred = found?.value;
      if (!cred?.registry || !cred.username || !cred.password) {
        await fail(env, task, '缺少阿里云仓库凭据，请在“凭据”中配置 registry / 用户名 / 密码');
        return;
      }
      const entries: [string, string][] = [
        ['ALIYUN_REGISTRY', cred.registry],
        ['ALIYUN_USERNAME', cred.username],
        ['ALIYUN_PASSWORD', cred.password],
        ['ALIYUN_NAMESPACE', cred.namespace || ''],
        ['TARGET_ARCH', meta.arch],
      ];
      for (const [name, value] of entries) {
        await gh.putSecret(meta.owner, task.clone_repo, name, value);
      }
      await addLog(env, task.id, `已通过 libsodium sealed box 写入 ${entries.length} 个 Secrets`, 'ok');
      await updateTask(env, task.id, { state: 'dispatching', message: '触发 GitHub Actions…' });
      return;
    }

    case 'dispatching': {
      const dispatchAt = Date.now();
      const inputs: Record<string, string> = {
        [meta.inputSource]: task.source_image,
        [meta.inputTarget]: task.target_image,
      };
      if (meta.inputArch) inputs[meta.inputArch] = meta.arch;
      await gh.dispatch(meta.owner, task.clone_repo, meta.workflow, meta.branch, inputs);
      meta.dispatchAt = dispatchAt;
      await addLog(env, task.id, `workflow_dispatch 已发送：${meta.workflow} @ ${meta.branch}（arch=${meta.arch}）`, 'ok');
      await updateTask(env, task.id, {
        state: 'running',
        message: '工作流已排队…',
        meta: JSON.stringify(meta),
      });
      return;
    }

    case 'running': {
      if (elapsed > RUN_TIMEOUT_MS) {
        await fail(env, task, '工作流运行超时（3 小时）');
        return;
      }
      if (!task.run_id) {
        const runs = await gh.listRuns(meta.owner, task.clone_repo, meta.dispatchAt ?? task.created_at);
        const run = runs[0];
        if (!run) {
          await updateTask(env, task.id, { message: '等待工作流启动…' });
          return;
        }
        await addLog(env, task.id, `工作流已启动 run #${run.id}`, 'ok');
        await updateTask(env, task.id, {
          run_id: String(run.id),
          run_url: run.html_url,
          message: `运行中：${run.status}`,
        });
        return;
      }

      const run = await gh.getRun(meta.owner, task.clone_repo, task.run_id);
      const message = run.conclusion
        ? `已结束：${run.conclusion}`
        : `运行中：${run.status}`;
      if (run.status === 'completed') {
        await addLog(env, task.id, `工作流结束：${run.conclusion}`, run.conclusion === 'success' ? 'ok' : 'error');
        await updateTask(env, task.id, {
          state: 'cleaning',
          message: '工作流已结束，清理临时仓库…',
          conclusion: run.conclusion,
          run_url: run.html_url,
        });
      } else {
        await updateTask(env, task.id, { message, run_url: run.html_url });
      }
      return;
    }

    case 'cleaning': {
      if (meta.keepRepo) {
        await addLog(env, task.id, '已开启“保留临时仓库”，跳过删除');
      } else {
        await gh.deleteRepo(meta.owner, task.clone_repo);
        await addLog(env, task.id, `已删除临时仓库 ${meta.owner}/${task.clone_repo}`, 'ok');
      }
      const ok = task.conclusion === 'success';
      await updateTask(env, task.id, {
        state: 'done',
        repo_deleted: meta.keepRepo ? 0 : 1,
        message: ok ? '转存完成' : `转存结束（${task.conclusion ?? 'unknown'}）`,
      });
      return;
    }

    default:
      return;
  }
}

const DEMO_LAYERS = 12;

async function advanceDemo(env: Env, task: TaskRow, meta: TaskMeta): Promise<void> {
  // 让演示节奏稳定：同一任务 900ms 内只推进一步
  if (Date.now() - task.updated_at < 900) return;

  const step = meta.demoStep ?? 0;
  const log = (line: string, level: 'info' | 'warn' | 'error' | 'ok' = 'info') =>
    addLog(env, task.id, line, level);

  if (step === 0) {
    meta.demoStep = 1;
    await log(`请求 Fork ${meta.mainOwner}/${meta.mainRepo} → ${meta.owner}/${task.clone_repo}`);
    await updateTask(env, task.id, { state: 'forking', message: 'GitHub 正在创建临时仓库…', meta: JSON.stringify(meta) });
    return;
  }
  if (step === 1) {
    meta.demoStep = 2;
    await log(`临时仓库已就绪：${meta.owner}/${task.clone_repo}（fork of ${meta.mainOwner}/${meta.mainRepo}）`, 'ok');
    await updateTask(env, task.id, { state: 'secrets', message: '写入加密 Secrets…', meta: JSON.stringify(meta) });
    return;
  }
  if (step === 2) {
    meta.demoStep = 3;
    await log('通过 libsodium sealed box 写入 Secrets：ALIYUN_REGISTRY / ALIYUN_USERNAME / ALIYUN_PASSWORD', 'ok');
    await updateTask(env, task.id, { state: 'dispatching', message: '触发 GitHub Actions…', meta: JSON.stringify(meta) });
    return;
  }
  if (step === 3) {
    meta.demoStep = 4;
    meta.demoProgress = 0;
    meta.dispatchAt = Date.now();
    await log(`workflow_dispatch → ${meta.workflow} @ ${meta.branch}`, 'ok');
    await log(`inputs: ${meta.inputSource}=${task.source_image}  ${meta.inputTarget}=${task.target_image}  ${meta.inputArch}=${meta.arch}`);
    await updateTask(env, task.id, { state: 'running', message: '工作流已排队…', meta: JSON.stringify(meta) });
    return;
  }

  if (task.state === 'running') {
    const progress = meta.demoProgress ?? 0;
    if (progress === 0) {
      await log('Run #4821 已启动 · ubuntu-latest · 2 vCPU / 7 GB', 'ok');
    }
    const next = progress + 100 / (DEMO_LAYERS + 2);
    if (progress < 100) {
      const layer = Math.min(DEMO_LAYERS, Math.floor((next / 100) * DEMO_LAYERS));
      if (layer > Math.floor((progress / 100) * DEMO_LAYERS)) {
        await log(`Pulling linux/${meta.arch} layer ${layer}/${DEMO_LAYERS}  sha256:${Math.random().toString(16).slice(2, 10)}…  ${Math.min(99, Math.round(next))}%`);
      }
      if (next >= 100) {
        await log('镜像拉取完成，开始推送到阿里云 ACR…', 'ok');
        await log(`Pushed ${task.target_image}`, 'ok');
        meta.demoProgress = 100;
        await updateTask(env, task.id, {
          state: 'cleaning',
          message: '清理临时仓库…',
          conclusion: 'success',
          run_url: `https://github.com/${meta.owner}/${task.clone_repo}/actions`,
          meta: JSON.stringify(meta),
        });
      } else {
        meta.demoProgress = next;
        await updateTask(env, task.id, {
          message: `拉取镜像中 ${Math.round(next)}%`,
          meta: JSON.stringify(meta),
          run_url: `https://github.com/${meta.owner}/${task.clone_repo}/actions`,
        });
      }
    }
    return;
  }

  if (task.state === 'cleaning') {
    meta.demoStep = 99;
    if (meta.keepRepo) {
      await log('已开启“保留临时仓库”，跳过删除');
    } else {
      await log(`DELETE /repos/${meta.owner}/${task.clone_repo}`, 'warn');
      await log(`临时仓库 ${meta.owner}/${task.clone_repo} 已删除`, 'ok');
    }
    await updateTask(env, task.id, {
      state: 'done',
      message: '转存完成',
      repo_deleted: meta.keepRepo ? 0 : 1,
      meta: JSON.stringify(meta),
    });
  }
}

export async function syncUserTasks(env: Env, userId: string): Promise<void> {
  const tasks = await listTasks(env, userId, 10);
  for (const task of tasks) {
    if (!TERMINAL.has(task.state)) await advance(env, task.id);
  }
}

export async function syncAllTasks(env: Env): Promise<void> {
  const res = await env.DB.prepare(
    `SELECT id FROM tasks WHERE state NOT IN ('done', 'failed') ORDER BY updated_at ASC LIMIT 25`,
  ).all<{ id: string }>();
  for (const row of res.results ?? []) {
    await advance(env, row.id);
  }
}
