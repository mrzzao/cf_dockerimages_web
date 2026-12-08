const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const TERMINAL = new Set(['done', 'failed']);
const STATE_LABEL = {
  created: '已创建',
  forking: 'Fork 中',
  secrets: '注入密钥',
  dispatching: '触发中',
  running: '运行中',
  cleaning: '清理中',
  done: '已完成',
  failed: '失败',
};
const STATE_PROGRESS = {
  created: 6,
  forking: 22,
  secrets: 38,
  dispatching: 50,
  running: 68,
  cleaning: 92,
  done: 100,
  failed: 100,
};

let snapshot = null;
let openLogs = new Set();
let settingsLoaded = false;
let pollTimer = null;
let busy = false;

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function timeAgo(ts) {
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return `${Math.max(1, Math.round(diff / 1000))} 秒前`;
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`;
  return new Date(ts).toLocaleDateString('zh-CN');
}

let toastTimer;
function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast${isError ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

function showLogin() {
  $('#login-view').classList.remove('hidden');
  $('#app-view').classList.add('hidden');
}

function showApp() {
  $('#login-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
}

async function loadState() {
  try {
    snapshot = await api('/api/state');
  } catch (err) {
    snapshot = null;
    showLogin();
    return null;
  }
  showApp();
  render(snapshot);
  return snapshot;
}

function render(s) {
  $('#app-name').textContent = s.appName || '镜像转存控制台';
  $('#demo-badge').classList.toggle('hidden', !s.demo);

  const user = s.user;
  $('#user-name').textContent = user.login;
  const initial = (user.login || '?').slice(0, 1).toUpperCase();
  const fallback = $('#user-initial');
  const avatar = $('#user-avatar');
  if (user.avatarUrl) {
    avatar.src = user.avatarUrl;
    avatar.classList.remove('hidden');
    fallback.classList.add('hidden');
  } else {
    fallback.textContent = initial;
    fallback.classList.remove('hidden');
    avatar.classList.add('hidden');
  }

  if (!settingsLoaded) {
    const form = $('#settings-form');
    form.mainOwner.value = s.settings.mainOwner || (s.demo ? 'demo-owner' : '');
    form.mainRepo.value = s.settings.mainRepo || 'docker_image_pusher';
    form.branch.value = s.settings.branch || 'main';
    form.workflow.value = s.settings.workflow || 'api_hook.yaml';
    form.inputSource.value = s.settings.inputSource || 'source_image';
    form.inputTarget.value = s.settings.inputTarget || 'target_image';
    form.keepRepo.checked = Boolean(s.settings.keepRepo);
    settingsLoaded = true;
  }
  updateClonePreview();

  renderProfiles(s);

  const tasks = s.tasks || [];
  const active = tasks.filter((t) => !TERMINAL.has(t.state)).length;
  const cleaned = tasks.filter((t) => t.repoDeleted).length;
  $('#stat-total').textContent = String(tasks.length);
  $('#stat-active').textContent = String(active);
  $('#stat-cleaned').textContent = String(cleaned);
  $('#task-count').textContent = String(tasks.length);

  const list = $('#task-list');
  if (!tasks.length) {
    list.innerHTML = '<p class="empty">还没有任务，先发起一次转存吧。</p>';
    return;
  }

  list.innerHTML = tasks.map((task) => {
    const progress = STATE_PROGRESS[task.state] ?? 10;
    const showLogs = openLogs.has(task.id);
    const arch = task.arch || 'amd64';
    const logs = (task.logs || []).map((log) => `
      <div><span class="t">${fmtTime(log.ts)}</span><span class="l ${esc(log.level)}">${esc(log.line)}</span></div>
    `).join('');
    return `
      <div class="task" data-id="${esc(task.id)}">
        <div class="task-head">
          <div class="task-title">
            <span class="seq">#${String(task.seq).padStart(2, '0')}</span>
            <code title="${esc(task.cloneRepo)}">${esc(task.cloneRepo)}</code>
          </div>
          <span class="task-badges">
            <span class="pill-arch">${esc(arch)}</span>
            <span class="status s-${esc(task.state)}">${esc(STATE_LABEL[task.state] || task.state)}</span>
          </span>
        </div>
        <p class="task-msg">${esc(task.message || '')}</p>
        <p class="task-sub">GitHub ${esc(task.githubProfile || '演示账号')} · 阿里云 ${esc(task.aliyunProfile || '演示仓库')}</p>
        <div class="bar"><i style="width:${progress}%"></i></div>
        <div class="task-foot">
          <span class="task-meta" title="${esc(task.target)}">${esc(task.source)} → ${esc(task.target)}</span>
          <span>
            ${task.runUrl ? `<a href="${esc(task.runUrl)}" target="_blank" rel="noreferrer">日志 ↗</a>` : ''}
            <button class="link-btn" data-log="${esc(task.id)}">${showLogs ? '收起日志' : '查看日志'}</button>
          </span>
        </div>
        ${showLogs ? `<div class="logs">${logs || '<div><span class="l">暂无日志</span></div>'}</div>` : ''}
      </div>`;
  }).join('');
}

function profileRow(profile) {
  return `
    <div class="profile-row">
      <div class="profile-info">
        <b>${esc(profile.label)}</b>
        <span class="profile-meta"><code>${esc(profile.hint || '已配置')}</code> · 密文 ${esc(profile.cipherPreview)}</span>
      </div>
      <button class="link-btn danger" data-delete="${esc(profile.id)}">删除</button>
    </div>`;
}

function fillSelect(select, items, preferred) {
  if (!select) return;
  const current = select.value;
  const keep = items.some((item) => item.id === current)
    ? current
    : items.some((item) => item.id === preferred)
      ? preferred
      : items[0]
        ? items[0].id
        : '';
  select.innerHTML = items.length
    ? items
        .map((item) => `<option value="${esc(item.id)}">${esc(item.label)} · ${esc(item.hint || '')}</option>`)
        .join('')
    : '<option value="">未配置</option>';
  select.value = keep;
}

function renderProfiles(s) {
  const github = (s.profiles && s.profiles.github) || [];
  const aliyun = (s.profiles && s.profiles.aliyun) || [];
  const empty = (text) => `<p class="profile-empty">${text}</p>`;
  $('#profile-github').innerHTML = github.length
    ? github.map(profileRow).join('')
    : empty('还没有 GitHub 账号');
  $('#profile-aliyun').innerHTML = aliyun.length
    ? aliyun.map(profileRow).join('')
    : empty('还没有阿里云仓库');
  fillSelect($('#github-select'), github, s.settings.defaultGithubId);
  fillSelect($('#aliyun-select'), aliyun, s.settings.defaultAliyunId);
}

function updateClonePreview() {
  const form = $('#settings-form');
  const base = (form.mainRepo.value || 'docker_image_pusher').replace(/[^A-Za-z0-9._-]/g, '-');
  const total = (snapshot?.tasks || []).length + 1;
  $('#clone-preview').textContent = `${base}-${String(total).padStart(4, '0')}`;
}

async function poll() {
  if (!snapshot || busy) return;
  busy = true;
  try {
    const active = (snapshot.tasks || []).filter((t) => !TERMINAL.has(t.state));
    for (const task of active) {
      await api(`/api/tasks/${encodeURIComponent(task.id)}/sync`, { method: 'POST' }).catch(() => null);
    }
    await loadState();
  } finally {
    busy = false;
  }
}

function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(poll, 2200);
}

function bind() {
  $('#login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const errEl = $('#login-error');
    errEl.classList.add('hidden');
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      await api('/api/login', {
        method: 'POST',
        body: JSON.stringify({ username: form.username.value, password: form.password.value }),
      });
      settingsLoaded = false;
      await loadState();
      startPolling();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      button.disabled = false;
    }
  });

  $('#logout-btn').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' }).catch(() => null);
    clearInterval(pollTimer);
    snapshot = null;
    settingsLoaded = false;
    showLogin();
  });

  $('#settings-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          mainOwner: form.mainOwner.value,
          mainRepo: form.mainRepo.value,
          branch: form.branch.value,
          workflow: form.workflow.value,
          inputSource: form.inputSource.value,
          inputTarget: form.inputTarget.value,
          keepRepo: form.keepRepo.checked,
        }),
      });
      toast('主仓库配置已保存');
      await loadState();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('#settings-form').mainRepo.addEventListener('input', updateClonePreview);

  $('#github-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.token.value.trim()) return toast('请输入 GitHub Token', true);
    try {
      await api('/api/credentials', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'github',
          label: form.label.value.trim(),
          token: form.token.value.trim(),
        }),
      });
      form.token.value = '';
      form.label.value = '';
      toast('GitHub Token 已加密保存');
      await loadState();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('#aliyun-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      await api('/api/credentials', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'aliyun',
          label: form.label.value,
          registry: form.registry.value,
          namespace: form.namespace.value,
          username: form.username.value,
          password: form.password.value,
          accessKeyId: form.accessKeyId.value,
          accessKeySecret: form.accessKeySecret.value,
        }),
      });
      form.password.value = '';
      form.accessKeySecret.value = '';
      form.label.value = '';
      toast('阿里云配置已加密保存');
      await loadState();
    } catch (err) {
      toast(err.message, true);
    }
  });

  ['#profile-github', '#profile-aliyun'].forEach((selector) => {
    document.querySelector(selector).addEventListener('click', async (event) => {
      const button = event.target.closest('[data-delete]');
      if (!button) return;
      if (!confirm('确认删除这套加密凭据？')) return;
      try {
        await api(`/api/credentials/${encodeURIComponent(button.dataset.delete)}`, {
          method: 'DELETE',
        });
        toast('已删除');
        await loadState();
      } catch (err) {
        toast(err.message, true);
      }
    });
  });

  $('#run-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          source: form.source.value.trim(),
          target: form.target.value.trim(),
          arch: (form.querySelector('input[name="arch"]:checked') || {}).value || 'amd64',
          githubId: form.githubId.value,
          aliyunId: form.aliyunId.value,
        }),
      });
      form.source.value = '';
      form.target.value = '';
      toast('任务已创建，正在推进流水线');
      await loadState();
      poll();
    } catch (err) {
      toast(err.message, true);
    } finally {
      button.disabled = false;
    }
  });

  $('#task-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-log]');
    if (!button) return;
    const id = button.dataset.log;
    if (openLogs.has(id)) openLogs.delete(id);
    else openLogs.add(id);
    if (snapshot) render(snapshot);
  });
}

async function boot() {
  bind();
  const params = new URLSearchParams(location.search);
  const error = params.get('error');
  if (error) {
    toast(decodeURIComponent(error).replace(/_/g, ' '), true);
    history.replaceState(null, '', '/');
  }
  const s = await loadState();
  if (s) startPolling();
}

boot();
