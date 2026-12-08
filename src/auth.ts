import type { Env, UserRow } from './types';
import { randomHex, sha256Hex } from './crypto';
import { upsertOauthProfile } from './credentials';

export const SESSION_COOKIE = 'cfdi_sid';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export async function createSession(env: Env, userId: string): Promise<string> {
  const token = randomHex(32);
  const id = await sha256Hex(token);
  const now = Date.now();
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run();
  await env.DB.prepare(
    'INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  )
    .bind(id, userId, now, now + SESSION_TTL_MS)
    .run();
  return token;
}

export function sessionCookie(token: string, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function clearCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export async function currentUser(env: Env, request: Request): Promise<UserRow | null> {
  const token = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE];
  if (!token) return null;
  const id = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.expires_at > ?`,
  )
    .bind(id, Date.now())
    .first<UserRow>();
  return row ?? null;
}

export async function destroySession(env: Env, request: Request): Promise<void> {
  const token = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE];
  if (!token) return;
  await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(await sha256Hex(token)).run();
}

async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

export async function loginWithPassword(
  env: Env,
  username: string,
  password: string,
): Promise<UserRow | null> {
  const adminUser = env.ADMIN_USER || 'root';
  if (!env.ADMIN_PASSWORD) return null;
  const okUser = await safeEqual(username.trim(), adminUser);
  const okPass = await safeEqual(password, env.ADMIN_PASSWORD);
  if (!okUser || !okPass) return null;

  const id = `local:${adminUser}`;
  const existing = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<UserRow>();
  if (existing) return existing;
  const now = Date.now();
  const user: UserRow = {
    id,
    login: adminUser,
    name: `${adminUser}（本地管理员）`,
    avatar_url: null,
    provider: 'local',
    created_at: now,
  };
  await env.DB.prepare(
    'INSERT INTO users (id, login, name, avatar_url, provider, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(user.id, user.login, user.name, user.avatar_url, user.provider, now)
    .run();
  return user;
}

export function oauthEnabled(env: Env): boolean {
  return Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);
}

export function oauthAuthorizeUrl(env: Env, origin: string, state: string): string {
  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID ?? '',
    redirect_uri: `${origin}/auth/github/callback`,
    scope: 'read:user repo workflow delete_repo',
    state,
    allow_signup: 'true',
  });
  return `https://github.com/login/oauth/authorize?${params.toString()}`;
}

interface OAuthTokenResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

export async function exchangeCode(
  env: Env,
  code: string,
  origin: string,
): Promise<{ token: string } | { error: string }> {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${origin}/auth/github/callback`,
    }),
  });
  const data = (await res.json()) as OAuthTokenResponse;
  if (!data.access_token) return { error: data.error_description || data.error || 'OAuth 交换失败' };
  return { token: data.access_token };
}

interface GithubProfile {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string | null;
}

export async function upsertGithubUser(
  env: Env,
  profile: GithubProfile,
  token: string,
): Promise<UserRow> {
  const id = `gh:${profile.id}`;
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO users (id, login, name, avatar_url, provider, created_at) VALUES (?, ?, ?, ?, 'github', ?)
     ON CONFLICT(id) DO UPDATE SET login = excluded.login, name = excluded.name, avatar_url = excluded.avatar_url`,
  )
    .bind(id, profile.login, profile.name, profile.avatar_url, now)
    .run();
  await upsertOauthProfile(env, id, token, profile.login);
  return {
    id,
    login: profile.login,
    name: profile.name,
    avatar_url: profile.avatar_url,
    provider: 'github',
    created_at: now,
  };
}
