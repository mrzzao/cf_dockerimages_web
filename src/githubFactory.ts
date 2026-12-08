import type { Env } from './types';
import { GithubClient } from './github';
import { readByIdOrDefault, type GithubCredential } from './credentials';

export async function getGithubClient(
  env: Env,
  userId: string,
  profileId?: string,
): Promise<GithubClient | null> {
  const found = await readByIdOrDefault<GithubCredential>(env, userId, 'github', profileId);
  if (!found?.value?.token) return null;
  return new GithubClient(found.value.token);
}
