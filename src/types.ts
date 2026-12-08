export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  MASTER_KEY: string;
  ADMIN_USER?: string;
  ADMIN_PASSWORD?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  APP_NAME?: string;
  DEMO_MODE?: string;
}

export interface UserRow {
  id: string;
  login: string;
  name: string | null;
  avatar_url: string | null;
  provider: 'local' | 'github';
  created_at: number;
}

export interface SettingsRow {
  user_id: string;
  main_owner: string;
  main_repo: string;
  branch: string;
  workflow: string;
  input_source: string;
  input_target: string;
  input_arch: string;
  default_github_id: string;
  default_aliyun_id: string;
  keep_repo: number;
  updated_at: number;
}

export interface TaskRow {
  id: string;
  user_id: string;
  seq: number;
  source_image: string;
  target_image: string;
  clone_repo: string;
  arch: string;
  github_profile: string;
  aliyun_profile: string;
  state: string;
  message: string | null;
  conclusion: string | null;
  run_id: string | null;
  run_url: string | null;
  meta: string;
  repo_deleted: number;
  created_at: number;
  updated_at: number;
}

export interface TaskMeta {
  mainOwner: string;
  mainRepo: string;
  branch: string;
  workflow: string;
  inputSource: string;
  inputTarget: string;
  inputArch: string;
  owner: string;
  keepRepo: boolean;
  arch: 'amd64' | 'arm64';
  githubId: string;
  aliyunId: string;
  githubLabel: string;
  aliyunLabel: string;
  dispatchAt?: number;
  demoStep?: number;
  demoProgress?: number;
  lastConclusion?: string;
}

export interface LogRow {
  id: number;
  task_id: string;
  ts: number;
  level: string;
  line: string;
}
