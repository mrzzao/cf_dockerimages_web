# CF DockerImage Web

部署在 **Cloudflare Workers** 上的 Docker 镜像转存控制台。

登录后配置 GitHub 与阿里云凭据，页面发起一次转存即可完成：

> Fork 主仓库为临时仓库 → 注入阿里云 Secrets → 触发 GitHub Actions → 拉取镜像并推送阿里云 ACR → 删除临时仓库

凭据在 Worker 内使用 **AES-256-GCM** 加密后写入 D1，前端永远拿不到明文。

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [为什么这样设计](#为什么这样设计)
- [功能一览](#功能一览)
- [架构](#架构)
- [快速开始（本地预览）](#快速开始本地预览)
- [部署到 Cloudflare](#部署到-cloudflare)
- [环境变量](#环境变量)
- [主仓库与 workflow 约定](#主仓库与-workflow-约定)
- [HTTP API](#http-api)
- [数据模型](#数据模型)
- [安全设计](#安全设计)
- [运维](#运维)
- [常见问题](#常见问题)
- [限制与成本](#限制与成本)
- [目录结构](#目录结构)

---

## 它解决什么问题

国内拉取 Docker Hub、GHCR 等镜像经常很慢或不可达。常见做法是在 GitHub Actions 里
跑一条流水线：`docker pull` → `docker tag` → `docker push` 到阿里云 ACR。

但直接使用会碰到几个麻烦：

- 每次都要手动 Fork / 改工作流 / 配 Secrets，重复劳动；
- GitHub Token、阿里云仓库密码散落在仓库设置里，不好管理；
- 临时仓库用完不删，越堆越多；
- 多个人使用时，谁的凭据、谁的任务分不清。

这个项目把上述流程收敛成一个可登录的 Web 控制台：

- **控制平面在 Workers**：只做鉴权、加密存储、调 GitHub API、推进状态机；
- **数据平面在 Actions**：几十 GB 的镜像拉取与推送交给 runner，不占用 Worker 资源；
- **一次任务一个临时仓库**：命名 `<主仓库名>-<序号>`，跑完自动删除；
- **凭据加密落库**：数据库泄露也拿不到明文 Token / 密码。

## 为什么这样设计

Cloudflare Workers 没有 Docker，也不能运行几十 GB 的镜像搬运任务（CPU 时间、内存、请求时长都有限制）。
所以 Worker 只做“发号施令”：

| 角色 | 负责 | 不负责 |
| --- | --- | --- |
| Cloudflare Workers | 登录、加密存储、调用 GitHub API、状态机、页面 | 拉取/推送镜像 |
| GitHub Actions | 真正执行 `docker pull` / `docker push` | 用户管理、凭据存储 |
| 阿里云 ACR | 保存转存后的镜像 | — |

这样做的好处：

- Worker 单次请求只发几个 GitHub API 调用，稳定且快；
- 镜像流量走 GitHub 的带宽，不占 Cloudflare 额度；
- Actions 日志天然可审计，失败可重跑；
- 临时仓库隔离每次运行，互不污染。

## 功能一览

- 登录
  - 本地管理员密码登录（默认进入**演示模式**，不消耗真实资源）
  - GitHub OAuth 登录（授权后自动保存 Token）
- 凭据管理（支持多套）
  - GitHub Token 可添加多个并命名，例如“个人账号”“工作账号”
  - 阿里云 ACR 可添加多个命名空间/账号，转存时选择
  - 每套凭据独立加密，页面只显示掩码与密文前缀，可单独删除
  - 可选 AccessKey ID / Secret（留给后续调用阿里云 OpenAPI）
- 主仓库配置
  - owner、仓库名、分支、workflow 文件
  - workflow 的源/目标镜像参数名可自定义
  - 可选“保留临时仓库”
- 任务
  - 临时仓库命名 `<主仓库名>-<4 位序号>`（按用户自增）
  - 状态机实时推进，页面每 2 秒轮询，日志实时滚动
  - 可选目标架构 amd64 / arm64；arm64 自动给目标 tag 追加 -arm64
  - 结束后自动删除临时仓库
  - Cron 每分钟兜底推进，关掉页面也会继续
- 部署
  - 单 Worker + D1，无其他依赖
  - 静态页面由 Workers Assets 托管

## 架构

### 组件图

```
┌──────────────┐         HTTPS          ┌────────────────────────────────┐
│   浏览器      │ ─────────────────────▶ │ Cloudflare Workers (Hono)      │
│  登录 / 配置  │ ◀───────────────────── │  · 静态页面 (Workers Assets)   │
│  发起转存     │   Cookie: HttpOnly     │  · /api/* JSON API             │
└──────────────┘                        │  · /auth/github OAuth 回调     │
                                        └───────┬───────────────┬────────┘
                                                │               │
                                     加密读写    │               │ GitHub REST API
                                                ▼               ▼
                                     ┌──────────────────┐  ┌─────────────────────┐
                                     │ D1 (SQLite)      │  │ api.github.com      │
                                     │ · users          │  │ · fork 仓库         │
                                     │ · sessions       │  │ · 写入 Actions Secrets│
                                     │ · credential_    │  │ · workflow_dispatch │
                                     │   profiles 🔒    │  │                     │
                                     │ · settings       │  │ · 查询 run 状态     │
                                     │ · tasks          │  │ · 删除仓库          │
                                     │ · task_logs      │  └──────────┬──────────┘
                                     └──────────────────┘             │
                                                                      │ 触发
                                                                      ▼
                                                           ┌─────────────────────┐
                                                           │ GitHub Actions      │
                                                           │ ubuntu-latest       │
                                                           │ docker pull / tag   │
                                                           │ docker push         │
                                                           └──────────┬──────────┘
                                                                      │ push
                                                                      ▼
                                                           ┌─────────────────────┐
                                                           │ 阿里云 ACR           │
                                                           └─────────────────────┘
```

### 一次转存的时序

```
用户        Worker                      GitHub API              Actions        阿里云 ACR
 │  创建任务  │                             │                      │               │
 ├──────────▶│ seq = max(seq)+1            │                      │               │
 │           │ clone = repo-0003           │                      │               │
 │           ├─ POST /forks (name=clone) ─▶│                      │               │
 │           │◀──────── 202 ───────────────┤                      │               │
 │           ├─ GET /repos/{u}/{clone} ───▶│                      │               │
 │           │◀──────── 200 就绪 ──────────┤                      │               │
 │           ├─ PUT /actions/secrets/* ───▶│  (libsodium sealed)  │               │
 │           ├─ POST /dispatches ─────────▶│──── workflow ───────▶│               │
 │           ├─ GET /actions/runs ────────▶│                      │ docker pull   │
 │           │                             │                      ├──────────────▶│
 │           │                             │                      │ docker push   │
 │           │                             │                      ├──────────────▶│
 │           ├─ GET run=completed ────────▶│                      │               │
 │           ├─ DELETE /repos/{u}/{clone} ▶│                      │               │
 │◀── 完成 ───┤                             │                      │               │
```

### 任务状态机

```
created ──▶ forking ──▶ secrets ──▶ dispatching ──▶ running ──▶ cleaning ──▶ done
   │           │           │             │             │            │
   └───────────┴───────────┴─────────────┴─────────────┴────────────┴──────▶ failed
```

| 状态 | 含义 | 关键动作 |
| --- | --- | --- |
| `created` | 任务已创建 | 计算序号与临时仓库名 |
| `forking` | 等待 Fork 完成 | `POST /repos/{o}/{r}/forks` + 轮询 |
| `secrets` | 注入凭据 | sealed box 加密后 `PUT /actions/secrets` |
| `dispatching` | 触发工作流 | `POST /actions/workflows/{file}/dispatches` |
| `running` | 等待执行 | 轮询 run 状态与结果 |
| `cleaning` | 清理现场 | `DELETE /repos/{u}/{clone}` |
| `done` / `failed` | 终态 | 保留日志，不再推进 |

推进方式：

- 页面每 2 秒调用 `POST /api/tasks/:id/sync`；
- Cron `* * * * *` 每分钟扫描未完成任务；
- 两种方式共用同一个状态机，页面关掉也能继续跑完并清理。

## 快速开始（本地预览）

前置：Node.js ≥ 18、npm。

```bash
npm install
npm run db:migrate      # 初始化本地 D1（.wrangler/state）
npm run dev             # http://127.0.0.1:8787
```

默认账号在 `.dev.vars`：

| 用户名 | 密码 |
| --- | --- |
| `root` | `demo1234` |

> 本地管理员登录 = **演示模式**：完整模拟 Fork、写 Secrets、触发、拉取、推送、删除仓库，
> 全程不调用真实 GitHub / 阿里云，适合先看效果。

局域网访问：

```bash
npx wrangler dev --ip 0.0.0.0 --port 8787
```

服务器后台常驻：

```bash
bash start.sh           # 默认 8787；PORT=9000 bash start.sh 可换端口
tail -f /tmp/wrangler.log
```

> `wrangler dev` 是本地预览服务器；真正上线请用下文 `npm run deploy`。

## 部署到 Cloudflare

### 0. 前置条件

- Cloudflare 账号
- 已安装 Node.js ≥ 18
- 一个 GitHub 账号（用于 OAuth App 与 Actions）

### 1. 安装依赖并登录

```bash
npm install
npx wrangler login
```

### 2. 创建 D1 数据库

```bash
npx wrangler d1 create dockerimage
```

输出里会有 `database_id`，把它填回 `wrangler.toml`：

```toml
[[d1_databases]]
binding = "DB"
database_name = "dockerimage"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
migrations_dir = "migrations"
```

执行建表：

```bash
npm run db:migrate:remote
```

### 3. 写入机密（Secrets）

```bash
npx wrangler secret put MASTER_KEY           # 必填：openssl rand -hex 32
npx wrangler secret put ADMIN_PASSWORD       # 必填：本地管理员密码
npx wrangler secret put ADMIN_USER           # 可选，默认 root
npx wrangler secret put GITHUB_CLIENT_ID     # 用 GitHub 登录时必填
npx wrangler secret put GITHUB_CLIENT_SECRET # 用 GitHub 登录时必填
```

> `MASTER_KEY` 是所有凭据的加密根密钥，务必妥善保存；更换后旧密文无法解密。

### 4. 配置 GitHub OAuth App（可选）

GitHub → Settings → Developer settings → OAuth Apps → New OAuth App：

| 字段 | 值 |
| --- | --- |
| Homepage URL | `https://<你的域名>` |
| Authorization callback URL | `https://<你的域名>/auth/github/callback` |

授权 scope 由程序固定请求：

`read:user repo workflow delete_repo`

- `repo`：Fork / 建仓 / 读仓库
- `workflow`：触发 Actions
- `delete_repo`：跑完删除临时仓库
- `read:user`：读取头像与用户名

### 5. 部署

```bash
npm run deploy
```

部署完成后访问 `https://cf-dockerimage-web.<你的子域>.workers.dev`。

### 6. 配置自定义域名（可选）

Cloudflare Dashboard → Workers & Pages → 选择该 Worker → Settings → Domains & Routes →
Add → Custom domain，例如 `docker.example.com`。

> 用自定义域名后记得同步更新 OAuth App 的两个 URL。

## 环境变量

本地写在 `.dev.vars`，线上用 `wrangler secret put`。参考 `.dev.vars.example`。

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `MASTER_KEY` | ✅ | 凭据加密根密钥，建议 64 位十六进制 |
| `ADMIN_USER` | ⬜ | 本地管理员用户名，默认 `root` |
| `ADMIN_PASSWORD` | ✅ | 本地管理员密码；不设置则禁用密码登录 |
| `GITHUB_CLIENT_ID` | ⬜ | GitHub OAuth App Client ID |
| `GITHUB_CLIENT_SECRET` | ⬜ | GitHub OAuth App Client Secret |
| `APP_NAME` | ⬜ | 页面标题，默认“镜像转存控制台” |
| `DEMO_MODE` | ⬜ | `1` 强制所有用户走演示模式 |

绑定（`wrangler.toml`）：

| 绑定 | 类型 | 说明 |
| --- | --- | --- |
| `DB` | D1 | 用户、会话、凭据、配置、任务、日志 |
| `ASSETS` | Assets | `public/` 静态页面 |

## 主仓库与 workflow 约定

“主仓库”是模板仓库，每次任务会 Fork 它。默认值：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| 仓库名 | `docker_image_pusher` | 可在页面修改 |
| 分支 | `main` | dispatch 的目标分支 |
| workflow 文件 | `api_hook.yaml` | 必须在分支上存在 |
| 源镜像参数 | `source_image` | workflow_dispatch 的 input 名 |
| 目标镜像参数 | `target_image` | workflow_dispatch 的 input 名 |
| 架构参数 | `arch` | 传入 `amd64` / `arm64`，可改成你的 input 名 |

Worker 会向临时仓库写入以下 Secrets：

| Secret | 内容 |
| --- | --- |
| `ALIYUN_REGISTRY` | 例如 `registry.cn-hangzhou.aliyuncs.com` |
| `ALIYUN_USERNAME` | ACR 用户名 |
| `ALIYUN_PASSWORD` | ACR 密码 / 访问凭证 |
| `ALIYUN_NAMESPACE` | 命名空间 |
| `TARGET_ARCH` | `amd64` 或 `arm64` |

对应的 workflow 片段示例：

```yaml
name: api_hook
on:
  workflow_dispatch:
    inputs:
      source_image:
        required: true
      target_image:
        required: true
      arch:
        required: false
        default: amd64

jobs:
  push:
    runs-on: ubuntu-latest
    steps:
      - uses: docker/login-action@v3
        with:
          registry: ${{ secrets.ALIYUN_REGISTRY }}
          username: ${{ secrets.ALIYUN_USERNAME }}
          password: ${{ secrets.ALIYUN_PASSWORD }}
      - run: |
          docker pull --platform "linux/${{ inputs.arch }}" "${{ inputs.source_image }}"
          docker tag "${{ inputs.source_image }}" "${{ inputs.target_image }}"
          docker push "${{ inputs.target_image }}"
```

> 参数名不一致时，在页面“主仓库配置 → 高级”里改成你的 workflow 实际的 input 名即可。

## HTTP API

所有 `/api/*`（除登录、健康检查）都需要登录 Cookie。写操作会校验 `Origin`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查，无需登录 |
| POST | `/api/login` | 用户名密码登录 |
| POST | `/api/logout` | 退出并删除会话 |
| GET | `/auth/github` | 跳转 GitHub 授权 |
| GET | `/auth/github/callback` | OAuth 回调 |
| GET | `/api/state` | 当前用户、配置、凭据元信息、任务与日志 |
| POST | `/api/settings` | 保存主仓库配置 |
| POST | `/api/credentials` | 新增一套 GitHub / 阿里云凭据（加密），可带 `label` |
| DELETE | `/api/credentials/:id` | 按凭据 ID 删除某套账号 / 仓库 |
| POST | `/api/tasks` | 创建转存任务 |
| POST | `/api/tasks/:id/sync` | 手动推进任务状态机 |

`POST /api/credentials` 会新增一套凭据（`label` 即页面显示的名称）：

```json
{
  "kind": "github",
  "label": "工作账号",
  "token": "ghp_xxxxxxxx"
}
```

```json
{
  "kind": "aliyun",
  "label": "北京备用",
  "registry": "registry.cn-beijing.aliyuncs.com",
  "namespace": "backup-ns",
  "username": "acr-user",
  "password": "acr-password",
  "accessKeyId": "可选",
  "accessKeySecret": "可选"
}
```

`POST /api/tasks` 请求示例：

```json
{
  "source": "nginx:1.25",
  "target": "registry.cn-hangzhou.aliyuncs.com/my-ns/nginx:1.25",
  "arch": "arm64",
  "githubId": "凭据列表里的 GitHub profile id",
  "aliyunId": "凭据列表里的阿里云 profile id"
}
```

`target` 留空时按 `registry/namespace/镜像名:tag` 自动生成。
`arch` 取 `amd64`（默认）或 `arm64`；`githubId` / `aliyunId` 是要使用的凭据 ID，
省略时使用该类型的默认凭据。`arm64` 且未显式给 `target` 时，会自动在 tag 后追加 `-arm64`。

## 数据模型

`migrations/0001_init.sql` 与 `migrations/0002_multi_credentials.sql`：

| 表 | 关键字段 | 用途 |
| --- | --- | --- |
| `users` | `id`, `login`, `provider` | 用户（`local:root` 或 `gh:<id>`） |
| `sessions` | `id`(SHA-256), `expires_at` | 会话，7 天有效 |
| `credential_profiles` | `id`, `kind`, `label`, `ct`, `iv`, `hint` | 每个用户可有多套凭据，各自独立 AES-GCM 密文 |
| `settings` | `main_owner`, `main_repo`, `workflow`, `input_arch`, `default_github_id`, `default_aliyun_id` | 每个用户一份主仓库配置与默认凭据 |
| `tasks` | `seq`, `clone_repo`, `state`, `run_id`, `conclusion`, `arch`, `github_profile`, `aliyun_profile` | 任务与状态机，记录所用架构与账号名 |
| `task_logs` | `task_id`, `ts`, `level`, `line` | 任务日志（只增不改） |

临时仓库命名：`<main_repo>-<seq 补零 4 位>`，例如 `docker_image_pusher-0003`。
`seq` 按用户维度取 `MAX(seq)+1`。

> 升级旧库时 `0002` 会把原来的单条 `credentials` 迁移为标注“默认 GitHub / 默认阿里云”的 profile，
> 原数据不会丢失。执行 `npm run db:migrate`（本地）或 `npm run db:migrate:remote`（线上）即可。

## 安全设计

| 项目 | 做法 |
| --- | --- |
| 凭据加密 | HKDF-SHA256 派生（salt = 用户 ID），AES-256-GCM，随机 12 字节 IV |
| 密钥隔离 | 每个用户独立派生密钥，同一密文换用户无法解密 |
| 多套凭据 | 每个 profile 单独随机 IV 与密文，泄露一条不影响其他账号 |
| 前端防泄露 | `/api/state` 只返回掩码（后 4 位）与密文前缀 |
| 会话 | 32 字节随机 token，D1 只存 SHA-256 摘要 |
| Cookie | `HttpOnly` + `SameSite=Lax`，HTTPS 下自动 `Secure` |
| CSRF | 写操作校验 `Origin` 与当前 Host 一致 |
| 密码比较 | 双方先 SHA-256，再逐字符异或比较，避免时序侧信道 |
| 传输 | 全站 HTTPS（Workers 默认） |

注意事项：

- `delete_repo` 是较强权限，仅用于清理临时仓库。若不想授权，可在页面勾选“保留临时仓库”，
  并改用权限更小的 PAT。
- `MASTER_KEY` 一旦更换，历史凭据全部失效，需要在页面重新录入。
- 个人使用建议在 Worker 前面再套一层 **Cloudflare Access**，只允许自己的邮箱登录。

## 运维

| 操作 | 命令 |
| --- | --- |
| 本地启动 | `npm run dev` |
| 后台启动 | `bash start.sh` |
| 查看日志 | `tail -f /tmp/wrangler.log` |
| 类型检查 | `npm run typecheck` |
| 本地建表 | `npm run db:migrate` |
| 线上建表 | `npm run db:migrate:remote` |
| 部署 | `npm run deploy` |
| 查看线上日志 | `npx wrangler tail` |

Cron 已在 `wrangler.toml` 配置：

```toml
[triggers]
crons = ["* * * * *"]
```

每分钟最多推进 25 个未完成任务，用于页面关闭后的兜底清理。

## 常见问题

**Q：为什么临时仓库叫 `docker_image_pusher-0003`？**

命名规则是 `<主仓库名>-<序号>`，序号按用户自增补零到 4 位。
每次任务独立一个仓库，避免并发任务互相覆盖。

**Q：GitHub / 阿里云有多套账号，怎么选？**

页面上每种类型都可以“添加账号”，每套有独立的名称（label）与独立密文。
发起转存时，顶部两个下拉框分别选择本次使用的 GitHub 账号与阿里云仓库，
任务记录里也会保存所选账号名称，方便事后追溯。

**Q：arm64 为什么要加 `-arm64` 后缀？**

同一个镜像的 amd64 与 arm64 层不同。如果不加后缀，两种架构会推到同一个
tag 上互相覆盖。程序在选了 `arm64` 且没有手填 `target` 时自动追加 `-arm64`；
如果你自己写了 `target`，请自行保证两个架构的 tag 不同。

**Q：从旧版本升级需要做什么？**

执行一次 `npm run db:migrate`（本地）或 `npm run db:migrate:remote`（线上）。
`0002_multi_credentials.sql` 会把旧的单条凭据迁移成名为“默认”的 profile，
并给设置和任务表补上架构、默认账号等字段。

**Q：Fork 失败 / 409？**

- 目标账号下已存在同名仓库（序号冲突或手动建过）；
- 主仓库不存在或当前 Token 无访问权限；
- 私有仓库 Fork 需要 `repo` 权限。

页面日志会显示 GitHub 返回的具体错误。

**Q：`DELETE /repos/...` 403？**

Token 缺少 `delete_repo` 权限。重新授权 OAuth，或改用带该权限的 PAT；
也可以在页面勾选“保留临时仓库”跳过删除。

**Q：workflow 触发 404？**

检查 workflow 文件名与分支：文件必须存在于 dispatch 的 `ref` 上，
且仓库 Actions 已启用（Fork 默认启用）。

**Q：写 Secrets 失败？**

需要 `repo`（或 fine-grained 的 Actions secrets 写权限）。
另外 Fork 出来的仓库默认没有原仓库的 Secrets，这是设计使然——本程序会重新写入。

**Q：登录后看不到 GitHub 按钮？**

没有配置 `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`，此时只能本地管理员登录。

**Q：本地登录为什么一直是演示模式？**

`provider === 'local'` 或 `DEMO_MODE=1` 都会走演示分支。
想跑真实流程，请用 GitHub 登录并配置 Token。

**Q：换机器 / 重装后数据还在吗？**

本地预览数据在 `.wrangler/state`；线上在 D1。删除 `.wrangler` 会清空本地演示数据。

**Q：`MASTER_KEY` 丢了怎么办？**

无法解密已有凭据。重新设置 `MASTER_KEY` 后，在页面重新录入 GitHub 与阿里云凭据即可。

## 限制与成本

限制：

- 单个 Worker 请求内不做长时间阻塞；状态推进依赖页面轮询或 Cron（最快 1 分钟）。
- 临时仓库是 Fork 产物，会复制默认分支；大仓库 Fork 可能较慢（默认 45 秒后走重命名兜底）。
- 任务日志保留在 D1，不会自动清理；长期使用建议定期删除旧任务。
- 演示模式的数据与真实模式共用同一套表，仅执行分支不同。

成本（以官方免费额度为准，可能调整）：

| 服务 | 免费额度（参考） |
| --- | --- |
| Workers | 10 万请求/天 |
| D1 | 5 GB 存储、500 万行读/天 |
| GitHub Actions | 公共仓库免费；私有仓库 2000 分钟/月 |
| 阿里云 ACR | 个人版免费 |

一次转存的主要耗时与流量都在 Actions 侧，Worker 只消耗几十次 API 调用。

## 目录结构

```
.
├── src/
│   ├── index.ts          # 路由、API、OAuth 回调、Cron 入口
│   ├── auth.ts           # 密码登录、GitHub OAuth、会话
│   ├── crypto.ts         # HKDF + AES-256-GCM、随机数、掩码
│   ├── credentials.ts    # 凭据加解密、元信息、掩码
│   ├── github.ts         # GitHub REST 客户端（含 sealed box 写 Secrets）
│   ├── githubFactory.ts  # 按用户取 Token 构造客户端
│   ├── runner.ts         # 任务状态机（真实模式 + 演示模式）
│   ├── db.ts             # D1 查询封装
│   ├── types.ts          # 类型定义
│   └── shims.d.ts        # tweetnacl-sealedbox-js 类型声明
├── public/
│   ├── index.html        # 登录页 + 控制台
│   ├── styles.css        # 界面样式
│   └── app.js            # 前端逻辑与轮询
├── migrations/
│   ├── 0001_init.sql     # D1 基础表结构
│   └── 0002_multi_credentials.sql  # 多套凭据 + 架构字段
├── wrangler.toml         # Worker / D1 / Assets / Cron 配置
├── .dev.vars             # 本地环境变量（不要提交）
├── .dev.vars.example     # 环境变量模板
├── start.sh              # 服务器后台启动脚本
└── package.json
```

## 技术栈

- Cloudflare Workers + Workers Assets
- Hono（路由）
- D1（SQLite）
- WebCrypto（HKDF-SHA256 / AES-256-GCM）
- tweetnacl-sealedbox-js（GitHub Actions Secrets 的 libsodium sealed box）
- 原生 HTML / CSS / JavaScript（无前端框架）

---

如果这个项目对你有帮助，欢迎自行扩展：多用户配额、任务定时、企业微信/Telegram 通知、
镜像白名单、ACR 仓库自动创建等，都可以在现有状态机上继续加。
