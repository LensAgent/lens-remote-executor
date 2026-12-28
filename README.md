# lens-remote-executor

分仓版 Lens 的独立 gRPC 执行服务（`@lensagent/executor` `0.1.4`），承担工作区文件、搜索、文件历史与交互式终端的唯一校验边界。

> [!IMPORTANT]
> **新用户与新功能贡献请前往统一主仓库 [LensAgent/lens-agent](https://github.com/LensAgent/lens-agent)。**
>
> `lens-agent` 已将 Executor 重写并集成至 Go 实现（`executor/`）。本仓库（分仓版 Node.js / TypeScript Executor）目前作为公开历史与维护基线保留，仅用于维护 `core-executor-rpc: 28` 环境或复现旧版工作区行为（迁移基线提交 `20e3c8d`）。

## 项目定位与系统架构

Executor 部署在存放项目文件的目标主机上，与 Core、Facet **没有任何共享源码、workspace 或运行时依赖**，仅通过 gRPC 端口与 Core 通信，可以独立安装、构建与部署到远端机器。

```text
+---------+     HTTP / SSE      +---------------+     HTTP / SSE (13)     +-----------+     gRPC (28)     +---------------+
| Browser | <-----------------> |  lens-facet   | <---------------------> | lens-core | <---------------> | lens-executor |
+---------+   same-origin /api  | :4173 (Proxy) |   no CORS preflight     |   :4317   |   Pair v2 + Grant |    :50051     |
                                +---------------+                         +-----------+                   +---------------+
```

| 组件 | 仓库与默认分支 | 默认监听 | 协议版本 | 职责边界 |
| --- | --- | --- | --- | --- |
| Facet | [LensAgent/lens-facet](https://github.com/LensAgent/lens-facet)（`dev`） | `http://127.0.0.1:4173` | `facet-core-api: 13` | 浏览器工作台与同源反向代理 |
| Core | [LensAgent/lens-core](https://github.com/LensAgent/lens-core)（`dev`） | `http://127.0.0.1:4317` | `facet-core-api: 13` / `core-executor-rpc: 28` | 权威状态、模型调度与编排 |
| **Executor（本仓库）** | [LensAgent/lens-remote-executor](https://github.com/LensAgent/lens-remote-executor)（`dev`） | `127.0.0.1:50051` | `core-executor-rpc: 28` | 文件校验、历史快照、搜索与进程/PTY 终端 |

## 环境要求、技术栈与核心依赖

- **Node.js**：`>=24.0.0`（使用内置 `node:sqlite`）
- **pnpm**：`11.16.0`（与 CI 一致）
- **`git`（强制运行时依赖）**：必须位于 `PATH` 中。`EditFile`/`PatchFile` 将文件修改前后字节存入每个工作区独占的裸 Git 仓库（`storageVersion: 3`）；`git >= 2.29` 自动启用 `--object-format=sha256`（更低版本回退为 `sha1`）。无法记录历史时写入会直接失败，绝不产生无历史记录的修改。
- **原生模块构建工具**：终端功能依赖 `node-pty`（`pnpm-workspace.yaml` 同时允许构建 `esbuild`、`protobufjs`、`node-pty`），需要本地编译时请准备 Python 与 C/C++ 工具链（Windows 可安装 Visual Studio 的 C++ 桌面开发工作负载）。
- **CI 验证平台矩阵**：Linux x64（`ubuntu-latest`）、Windows x64（`windows-latest`）、macOS x64（`macos-13`）与 macOS arm64（`macos-14`）。

| 领域 | 依赖与版本（来源：`package.json`） | 用途 |
| --- | --- | --- |
| gRPC 与协议 | `@grpc/grpc-js 1.14.4`、`@grpc/proto-loader 0.8.1` | gRPC 服务端与动态 Protobuf 加载（`proto/executor.proto`） |
| 终端与进程 | `node-pty 1.1.0`、`@xterm/headless 6.0.0` | 跨平台 PTY 交互终端与无头终端屏幕状态 |
| 搜索与匹配 | `ignore 7.0.6` | 工作区忽略规则过滤（配合 Worker 线程搜索） |
| 编译与工具 | `typescript 5.9.3`、`tsx 4.21.0`、`eslint 9.39.2` | ESM + `strict` / `noUncheckedIndexedAccess` / `exactOptionalPropertyTypes` |

## gRPC 服务契约（24 个 RPC）

契约定义于 [`proto/executor.proto`](proto/executor.proto)（package `lens.executor.v1`，协议版本 `core-executor-rpc: 28`）。单条消息上限为 `16 MiB`，工作区根目录列表上限 `64`，历史查询/删除 `call_ids` 上限 `1024`。

| 分类 | RPC 列表 | 鉴权与行为说明 |
| --- | --- | --- |
| 配对与授权（6） | `PairStart`、`PairConfirm`、`PairStatus`、`InstallGrant`、`RenewGrant`、`RevokeScope` | 控制面 RPC；基于 Pair v2 与绑定 `executor_boot_id` / `scope_id` / `scope_epoch` 的短期 `ExecutionGrant` |
| 生命周期与探针（3） | `Health`、`Identity`、`Shutdown` | `Identity` 免鉴权（无路径泄露，供管理程序识别）；`Shutdown` 免鉴权但**仅限 loopback**，其余返回 `PERMISSION_DENIED`；`Health` 需已认证客户端 |
| 文件与历史（6） | `ReadFile`、`ViewImage`、`EditFile`、`PatchFile`、`DescribeCallHistory`、`DeleteCallHistory` | `ReadFile` 支持单文件或最多 128 个文件批量分页；`EditFile` 支持 `create`/`rewrite`/`edit`；`DescribeCallHistory` 支持 Diff 预览 |
| 搜索与执行（4） | `Glob`、`Grep`、`RunCommand`、`ListTerminals` | `Glob`/`Grep` 运行于 Worker 线程；`RunCommand` 支持普通进程与 `node-pty` PTY（最多 64 个活跃 / 128 个总终端） |
| 环境与工作区（5） | `ListShells`、`ListAllowedParent`、`ValidateWorkspacePaths`、`OpenInFileManager`、`ChooseWorkspaceFolder` | 发现 `PATH` 与自定义 Shell、受限浏览父目录、校验工作区根目录、打开系统文件管理器或弹窗选择目录 |

## 安装、配置与运行指南

### 1. 安装与隔离工作目录启动

```sh
git clone -b dev https://github.com/LensAgent/lens-remote-executor.git
cd lens-remote-executor
pnpm install --frozen-lockfile
```

默认监听 `127.0.0.1:50051`，默认工作区父目录为进程 `cwd`。强烈建议将工作区父目录与服务自身配置、状态、配对和审计目录隔离开：

**PowerShell**

```powershell
$env:EXECUTOR_ALLOWED_PARENT_DIR = Join-Path $HOME 'lens-workspaces'
New-Item -ItemType Directory -Force -Path (Join-Path $env:EXECUTOR_ALLOWED_PARENT_DIR 'demo')
pnpm run dev
```

**Bash**

```bash
export EXECUTOR_ALLOWED_PARENT_DIR="$HOME/lens-workspaces"
mkdir -p "$EXECUTOR_ALLOWED_PARENT_DIR/demo"
pnpm run dev
```

### 2. 配对并验证调用

1. 确认 Core 的 `config/lens.jsonc` 中 `executor.address` 指向本服务地址（默认 `127.0.0.1:50051`）。
2. Core 首次连接时会发起 `PairStart` → `PairConfirm`，在 `config/pair.json`（模板见 [config/pair.example.json](config/pair.example.json)，路径由 `EXECUTOR_PAIR_PATH` 控制）写入 `state: "pending"` 的记录。
3. 管理员核对 `client_id`、申请时间、权限与项目范围后，在停止写入或确保原子修改的前提下，将对应记录更新为 `state: "active"`、`isVerified: true`（**保留原 `credentialHash`**）并将顶层 `revision` 加一。服务通过 [`WatchedFile`](src/watched-file.ts) 实时监听与周期重载（读取或解析失败时 fail-closed）。
4. 在 Core/Facet 中绑定该执行端并将 `demo` 作为工作区，先后测试读取、搜索、编辑与终端命令。

### 3. 环境变量全表（来源：[`src/config.ts`](src/config.ts)）

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `EXECUTOR_HOST` / `EXECUTOR_PORT` | `127.0.0.1` / `50051` | 监听地址与端口；支持 IPv6 地址 |
| `EXECUTOR_ALLOWED_PARENT_DIR` | `process.cwd()` | 允许浏览与创建工作区的父目录根 |
| `EXECUTOR_STATE_DIR` | `executor-state` | **非缓存**：保存裸 Git 文件历史（`workspaces/<workspace-id>/history.git`）、`state.json`、`executor.lock` 及本机目录授权 |
| `EXECUTOR_PAIR_PATH` | `config/pair.json` | Pair v2 配对记录路径 |
| `EXECUTOR_DIRECTORY_POLICY_PATH` | 未设置 | 可选逐 Core 目录权限策略 JSON，参考 [config/directory-policy.example.json](config/directory-policy.example.json) |
| `EXECUTOR_BUSINESS_MODE` | `false` | 启用业务模式隔离限制（强制禁用 `full_access` 并覆盖写权限） |
| `EXECUTOR_LOCAL_FOLDER_CONSENT` | `false` | 仅限 loopback 桌面模式（不得与业务模式或目录策略同开）；启用弹窗目录授权并禁止进程执行 |
| `EXECUTOR_SHELL_CONFIG_PATH` | 未设置 | 可选自定义 Shell JSON（`{ "shells": [{ "executable": "<abs-path>", "scriptArgs": ["-c"] }] }`，最多 32 项） |
| `EXECUTOR_TLS_ENABLED` | `false` | **非回环监听强制要求 `true`** |
| `EXECUTOR_TLS_CERT_FILE` / `EXECUTOR_TLS_KEY_FILE` | 未设置 | TLS 服务端证书链与私钥（启用 TLS 时必填） |
| `EXECUTOR_TLS_CA_FILE` | 未设置 | 可选 CA 证书；设置后启用双向 TLS（mTLS） |
| `LENS_AUDIT_CONFIG` / `EXECUTOR_AUDIT_DIR` | `config/audit.json` / `audit` | 审计开关配置（[config/audit.json](config/audit.json)）与输出目录（追加 JSONL 至 `executor.jsonl`） |
| `EXECUTOR_PROTO_PATH` | 内置 `proto/executor.proto` | 覆盖加载的 Protobuf 契约文件路径 |

> [!NOTE]
> `EXECUTOR_AUTO_VERIFY=true` 已被明确移除，启动时设置该值会直接报错退出。

## 安全模型、隔离边界与文件历史

### 访问控制与受保护资源

- **Pair v2 + `ExecutionGrant`**：受保护 RPC 校验 `x-lens-client-*` 与 `x-lens-core-credential`；业务 RPC 额外携带 `x-lens-grant-id`，绑定当前 `executor_boot_id`、规范化工作区路径、允许动作与受保护资源。`RevokeScope` 会立即撤销并取消在途 RPC 与关联终端。
- **受保护路径强制屏蔽**：`pair.json` 及其锁/暂存目录、`EXECUTOR_STATE_DIR`、`EXECUTOR_AUDIT_DIR` 以及策略/Shell/TLS 文件在路径与符号链接解析后始终禁止通过工作区文件 RPC 访问——**即使 `full_access=true` 也不可绕过**。
- **业务模式与目录策略隔离要求**：启用 `EXECUTOR_BUSINESS_MODE=true` 或 `EXECUTOR_DIRECTORY_POLICY_PATH` 时，`EXECUTOR_STATE_DIR`、`EXECUTOR_PAIR_PATH` 所在目录以及策略文件所在目录**均不得**与 `EXECUTOR_ALLOWED_PARENT_DIR` 重叠，否则拒绝启动。

### 逐 Core 目录权限矩阵（[`src/directory-policy.ts`](src/directory-policy.ts)）

启用 `EXECUTOR_DIRECTORY_POLICY_PATH` 后，仅允许已认证 Core 访问授权目录及其子孙路径（`full_access`、`create_if_missing` 与未列出 RPC 均被拒绝）：

| 操作 RPC | 所需权限 |
| --- | --- |
| `Health`、`ValidateWorkspacePaths` | 无需目录权限（仍需通过配对认证） |
| `ListAllowedParent` | `list` |
| `ReadFile`、`ViewImage` | `read` |
| `Glob` | `search` + `list` |
| `Grep` | `search` + `read` |
| `EditFile`（`create`） | `write` |
| `EditFile`（`rewrite` / `edit`）、`PatchFile` | `read` + `write` |

> [!WARNING]
> **`RunCommand` 不提供操作系统级沙箱。**
>
> 路径校验仅覆盖命令启动时的 `cwd`，子进程（如 `bash`、`pwsh`、`sh`）启动后拥有运行 Executor 的系统账户全部权限。生产环境务必使用专用低权限 OS 账户运行本服务。

### 文件历史与原子写入保障

- **独立裸 Git 库**：每个工作区的修改历史存放在 `<EXECUTOR_STATE_DIR>/workspaces/<workspace-id>/history.git`，完全不触碰用户自己的 `.git`、索引或 `.gitignore`。请勿将 `EXECUTOR_STATE_DIR` 当作可随意删除的缓存——需要保留历史查询/回溯数据时应纳入备份。
- **严格写入顺序**：`EditFile`/`PatchFile` 按真实路径加锁，严格执行幂等 `replay` → `plan` → `prepare`（先写 `refs/lens/staging/<call-id>`，再以原子 `update-ref --stdin` CAS 移动正式 ref）→ `writeAtomic`（临时文件 + rename，保留符号链接）→ `markCommitted` / `markAborted`。
- **维护队列与离线解码**：[`IdleMaintenance`](src/idle-maintenance.ts) 以 1 分钟间隔、30 分钟闲置阈值管理后台维护；[`dist/decode-storage.js`](src/decode-storage.ts) 可只读解码 `.blob` 对象或 `.zlog` 日志段（`.zlog` 上限 `256 MiB`）：

```sh
node dist/decode-storage.js <payload.blob|segment.zlog>
```

> 审计输出为 JSONL（`<EXECUTOR_AUDIT_DIR>/executor.jsonl`），由 [`src/audit.ts`](src/audit.ts) 串行追加写入，不使用 `.zlog` 格式。

### 常见故障排查

| 现象 | 排查方向 |
| --- | --- |
| 启动提示缺少 `git` 或写入失败 | 确认 `git` 已加入服务运行账户的 `PATH`（`git >= 2.29` 支持 SHA-256 对象格式） |
| 监听非回环地址启动失败 | 设置 `EXECUTOR_TLS_ENABLED=true` 并提供有效证书与私钥 |
| 返回 `CLIENT_UNVERIFIED` / `CLIENT_REVOKED` | 检查 `config/pair.json` 对应记录状态、`isVerified` 与 `credentialHash`，确认 Core 未重新生成凭据 |
| 能连接但无法访问目标目录 | 核对 `EXECUTOR_ALLOWED_PARENT_DIR`、目录策略权限与实际 realpath 是否重叠受保护目录 |
| 终端无法启动 | 检查本机 Shell、`node-pty` 原生模块是否匹配当前 Node.js 24 ABI 与账户权限 |

## 仓库目录与源码导航

| 路径 | 职责 |
| --- | --- |
| [`src/main.ts`](src/main.ts) / [`src/server.ts`](src/server.ts) | 启动入口（含 stdout `EPIPE` 防护）、gRPC 服务注册与生命周期 |
| [`src/config.ts`](src/config.ts) | 环境变量解析、TLS 与目录隔离启动校验 |
| [`src/authorization.ts`](src/authorization.ts) / [`src/execution-grants.ts`](src/execution-grants.ts) | Pair v2 状态机、凭据校验与运行 Grant 管理 |
| [`src/directory-policy.ts`](src/directory-policy.ts) / [`src/local-consent.ts`](src/local-consent.ts) | 逐 Core 目录策略快照与桌面本机弹窗授权 |
| [`src/filesystem.ts`](src/filesystem.ts) / [`src/path-utils.ts`](src/path-utils.ts) | `WorkspaceFiles` 路径边界、原子写入与受保护资源过滤 |
| [`src/history.ts`](src/history.ts) | 裸 Git 文件历史（`storageVersion: 3`）、幂等重放、CAS ref 与 Diff 预览 |
| [`src/file-patch.ts`](src/file-patch.ts) / [`src/patch-transaction.ts`](src/patch-transaction.ts) | 补丁解析与事务提交 |
| [`src/search.ts`](src/search.ts) / [`src/execution/`](src/execution) | Worker 搜索、进程执行、`node-pty` PTY、Shell 发现与终端日志 |
| [`src/audit.ts`](src/audit.ts) / [`src/idle-maintenance.ts`](src/idle-maintenance.ts) / [`src/watched-file.ts`](src/watched-file.ts) | JSONL 审计、闲置维护队列与配置文件监听重载 |
| [`src/identity.ts`](src/identity.ts) / [`src/shutdown.ts`](src/shutdown.ts) / [`src/decode-storage.ts`](src/decode-storage.ts) | 组件身份摘要、优雅排水退出与存储解码工具 |
| [`proto/executor.proto`](proto/executor.proto) | gRPC 契约定义（需与 Core 逐字节一致） |
| [`config/`](config) | [pair.example.json](config/pair.example.json)、[directory-policy.example.json](config/directory-policy.example.json)、[audit.json](config/audit.json) |

## 编译、部署、测试与验证

| 命令 | 作用 |
| --- | --- |
| `pnpm run dev` | 使用 `tsx` 运行 `src/main.ts` |
| `pnpm run build` | 清理 `dist` 并执行 `tsc -p tsconfig.build.json`（`prepack` 自动调用） |
| `pnpm start` | 运行 `node dist/main.js`（安装包二进制名为 `lens-executor`） |
| `pnpm run typecheck` | 执行 `tsc -p tsconfig.json --noEmit` |
| `pnpm run lint` | 执行 `eslint .` |
| `pnpm test` | 运行 `node --import tsx --test "src/**/*.test.ts"` |
| `pnpm run secret-scan` | 运行零依赖脚本 [`scripts/secret-scan.mjs`](scripts/secret-scan.mjs) |
| `pnpm run betterleaks` | 运行 [`scripts/betterleaks.mjs`](scripts/betterleaks.mjs) 扫描当前工作树及新增未跟踪文件（使用 `--redact --regex-engine stdlib`） |

### 独立远端部署

将本仓库（不含 `node_modules/` 与 `dist/`）复制到已安装 Node.js 24+ 与 `git` 的目标机器：

```sh
pnpm install --frozen-lockfile --prod
pnpm run build
EXECUTOR_HOST=0.0.0.0 \
EXECUTOR_PORT=50051 \
EXECUTOR_TLS_ENABLED=true \
EXECUTOR_TLS_CERT_FILE=/path/to/server.crt \
EXECUTOR_TLS_KEY_FILE=/path/to/server.key \
EXECUTOR_ALLOWED_PARENT_DIR=/srv/workspaces \
EXECUTOR_STATE_DIR=/var/lib/lens-executor/state \
node dist/main.js
```

同时限制防火墙仅允许受信任 Core 来源访问，并在 Core 侧配置对应的主机名、端口与证书信任。

## 相关文档、贡献指南与许可证

- [AGENTS.md](AGENTS.md) — 仓库级工程规则、锁定顺序与契约约束。
- [proto/executor.proto](proto/executor.proto) — 完整 gRPC 服务与消息定义。

### 贡献方式

- 新功能与新一代执行端贡献请提交至 **[LensAgent/lens-agent](https://github.com/LensAgent/lens-agent)**。
- 维护分仓版时请从 `dev` 切出分支。涉及文件或终端行为改动时请附操作系统、最小目录结构与正常/拒绝访问测试结果。
- **跨仓库契约同步**：修改 `proto/executor.proto` 时必须同步修改 `lens-core` 侧的同名文件，并在 `lens-core` 中运行 `node scripts/check-executor-contract.mjs ../lens-remote-executor` 确认版本号与 SHA-256 逐字节一致。

### 许可证

本项目采用 [Apache License 2.0](LICENSE)，版权与第三方声明见 [NOTICE](NOTICE)。
