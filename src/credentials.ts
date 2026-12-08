import type { Env } from './types';
import { deriveKey, decryptJson, encryptJson, maskTail, type Sealed } from './crypto';

export type CredentialKind = 'github' | 'aliyun';

export interface GithubCredential {
  token: string;
  source: 'oauth' | 'pat';
}

export interface AliyunCredential {
  registry: string;
  namespace: string;
  username: string;
  password: string;
  accessKeyId?: string;
  accessKeySecret?: string;
}

export interface CredentialProfile {
  id: string;
  kind: CredentialKind;
  label: string;
  hint: string;
  cipherPreview: string;
  created_at: number;
  updated_at: number;
}

interface ProfileRow {
  id: string;
  kind: CredentialKind;
  label: string;
  hint: string | null;
  ct: string;
  iv: string;
  created_at: number;
  updated_at: number;
}

function toMeta(row: ProfileRow): CredentialProfile {
  return {
    id: row.id,
    kind: row.kind,
    label: row.label,
    hint: row.hint ?? '',
    cipherPreview: `${row.ct.slice(0, 24)}…`,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function createProfile(
  env: Env,
  userId: string,
  kind: CredentialKind,
  label: string,
  value: unknown,
  hint: string,
): Promise<string> {
  const key = await deriveKey(env.MASTER_KEY, userId);
  const sealed = await encryptJson(key, value);
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO credential_profiles (id, user_id, kind, label, ct, iv, hint, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, userId, kind, label, sealed.ct, sealed.iv, hint, now, now)
    .run();
  return id;
}

export async function updateProfileValue(
  env: Env,
  userId: string,
  id: string,
  value: unknown,
  hint: string,
): Promise<void> {
  const key = await deriveKey(env.MASTER_KEY, userId);
  const sealed = await encryptJson(key, value);
  await env.DB.prepare(
    'UPDATE credential_profiles SET ct = ?, iv = ?, hint = ?, updated_at = ? WHERE id = ? AND user_id = ?',
  )
    .bind(sealed.ct, sealed.iv, hint, Date.now(), id, userId)
    .run();
}

export async function listProfiles(
  env: Env,
  userId: string,
  kind?: CredentialKind,
): Promise<CredentialProfile[]> {
  const sql = kind
    ? 'SELECT * FROM credential_profiles WHERE user_id = ? AND kind = ? ORDER BY created_at ASC'
    : 'SELECT * FROM credential_profiles WHERE user_id = ? ORDER BY kind, created_at ASC';
  const stmt = env.DB.prepare(sql);
  const bound = kind ? stmt.bind(userId, kind) : stmt.bind(userId);
  const res = await bound.all<ProfileRow>();
  return (res.results ?? []).map(toMeta);
}

export async function readProfile<T>(
  env: Env,
  userId: string,
  id: string,
): Promise<{ value: T; profile: CredentialProfile } | null> {
  const row = await env.DB.prepare(
    'SELECT * FROM credential_profiles WHERE id = ? AND user_id = ?',
  )
    .bind(id, userId)
    .first<ProfileRow>();
  if (!row) return null;
  const key = await deriveKey(env.MASTER_KEY, userId);
  try {
    const value = await decryptJson<T>(key, { ct: row.ct, iv: row.iv });
    return { value, profile: toMeta(row) };
  } catch {
    return null;
  }
}

export async function readFirstProfile<T>(
  env: Env,
  userId: string,
  kind: CredentialKind,
): Promise<{ value: T; profile: CredentialProfile } | null> {
  const row = await env.DB.prepare(
    'SELECT * FROM credential_profiles WHERE user_id = ? AND kind = ? ORDER BY created_at ASC LIMIT 1',
  )
    .bind(userId, kind)
    .first<ProfileRow>();
  if (!row) return null;
  return readProfile<T>(env, userId, row.id);
}

export async function readByIdOrDefault<T>(
  env: Env,
  userId: string,
  kind: CredentialKind,
  id?: string,
): Promise<{ value: T; profile: CredentialProfile } | null> {
  if (id) {
    const found = await readProfile<T>(env, userId, id);
    if (found && found.profile.kind === kind) return found;
  }
  return readFirstProfile<T>(env, userId, kind);
}

export async function deleteProfile(env: Env, userId: string, id: string): Promise<boolean> {
  const res = await env.DB.prepare(
    'DELETE FROM credential_profiles WHERE id = ? AND user_id = ?',
  )
    .bind(id, userId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function upsertOauthProfile(
  env: Env,
  userId: string,
  token: string,
  login: string,
): Promise<string> {
  const existing = await env.DB.prepare(
    `SELECT id FROM credential_profiles WHERE user_id = ? AND kind = 'github' AND label = ? LIMIT 1`,
  )
    .bind(userId, 'GitHub OAuth')
    .first<{ id: string }>();
  const value: GithubCredential = { token, source: 'oauth' };
  const hint = `oauth · ${login}`;
  if (existing) {
    await updateProfileValue(env, userId, existing.id, value, hint);
    return existing.id;
  }
  const id = await createProfile(env, userId, 'github', 'GitHub OAuth', value, hint);
  await env.DB.prepare(
    `UPDATE settings SET default_github_id = ?
     WHERE user_id = ? AND (default_github_id IS NULL OR default_github_id = '')`,
  )
    .bind(id, userId)
    .run();
  return id;
}

export function hintFor(value: string): string {
  return maskTail(value);
}

export type { Sealed };
