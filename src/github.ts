import sealedbox from 'tweetnacl-sealedbox-js';
import { b64, unb64 } from './crypto';

export class GithubError extends Error {
  constructor(
    public status: number,
    message: string,
    public detail?: string,
  ) {
    super(message);
  }
}

export interface GithubRepo {
  id: number;
  name: string;
  full_name: string;
  fork: boolean;
  default_branch: string;
  private: boolean;
  html_url: string;
}

export interface GithubUser {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string | null;
}

export interface WorkflowRun {
  id: number;
  status: string;
  conclusion: string | null;
  html_url: string;
  created_at: string;
  name?: string;
  event?: string;
}

export class GithubClient {
  constructor(private token: string) {}

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'cf-dockerimage-web',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const message =
        (data as { message?: string } | null)?.message ?? `GitHub API ${res.status}`;
      throw new GithubError(res.status, message, text.slice(0, 400));
    }
    return data as T;
  }

  me(): Promise<GithubUser> {
    return this.request<GithubUser>('GET', '/user');
  }

  async getRepo(owner: string, repo: string): Promise<GithubRepo | null> {
    try {
      return await this.request<GithubRepo>('GET', `/repos/${owner}/${repo}`);
    } catch (err) {
      if (err instanceof GithubError && err.status === 404) return null;
      throw err;
    }
  }

  forkRepo(owner: string, repo: string, name: string): Promise<GithubRepo> {
    return this.request<GithubRepo>('POST', `/repos/${owner}/${repo}/forks`, {
      name,
      default_branch_only: false,
    });
  }

  renameRepo(owner: string, repo: string, name: string): Promise<GithubRepo> {
    return this.request<GithubRepo>('PATCH', `/repos/${owner}/${repo}`, { name });
  }

  async deleteRepo(owner: string, repo: string): Promise<void> {
    try {
      await this.request<void>('DELETE', `/repos/${owner}/${repo}`);
    } catch (err) {
      if (err instanceof GithubError && err.status === 404) return;
      throw err;
    }
  }

  async putSecret(owner: string, repo: string, name: string, value: string): Promise<void> {
    const key = await this.request<{ key: string; key_id: string }>(
      'GET',
      `/repos/${owner}/${repo}/actions/secrets/public-key`,
    );
    const sealed = sealedbox.seal(new TextEncoder().encode(value), unb64(key.key));
    await this.request<void>('PUT', `/repos/${owner}/${repo}/actions/secrets/${name}`, {
      encrypted_value: b64(sealed),
      key_id: key.key_id,
    });
  }

  async dispatch(
    owner: string,
    repo: string,
    workflow: string,
    ref: string,
    inputs: Record<string, string>,
  ): Promise<void> {
    await this.request<void>(
      'POST',
      `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      { ref, inputs },
    );
  }

  async listRuns(owner: string, repo: string, sinceMs: number): Promise<WorkflowRun[]> {
    const data = await this.request<{ workflow_runs: WorkflowRun[] }>(
      'GET',
      `/repos/${owner}/${repo}/actions/runs?event=workflow_dispatch&per_page=10`,
    );
    return data.workflow_runs.filter((run) => new Date(run.created_at).getTime() >= sinceMs);
  }

  getRun(owner: string, repo: string, runId: string): Promise<WorkflowRun> {
    return this.request<WorkflowRun>('GET', `/repos/${owner}/${repo}/actions/runs/${runId}`);
  }

  async getJobs(
    owner: string,
    repo: string,
    runId: string,
  ): Promise<{ name: string; status: string; conclusion: string | null; steps?: { name: string; status: string }[] }[]> {
    const data = await this.request<{
      jobs: { name: string; status: string; conclusion: string | null; steps?: { name: string; status: string }[] }[];
    }>('GET', `/repos/${owner}/${repo}/actions/runs/${runId}/jobs`);
    return data.jobs ?? [];
  }
}
