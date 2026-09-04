<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 -->

# lens-remote-executor

`lens-remote-executor` 是 [Lens Harness](https://github.com/LensAgent/lens-core) 的 Executor 服务：一个独立的 gRPC 进程，承担文件、终端、Git 和搜索 Capability 的唯一校验边界。它是 `lens-core`（Kernel/Server）的运行时对端，两者没有共享代码或依赖，只通过 gRPC 端口通信；本仓库不依赖 `lens-core` 的任何源码，可以独立安装、构建、部署到任意机器。

> **状态：v1 实现基线。** 当前执行行为以项目源码、`proto/executor.proto`、配置和可复核运行结果为准。`lens-core` 仓库的 `docs/architecture/` 记录端到端设计意图，不是本仓库的执行基线。

## 与 lens-core 的关系

`lens-core` 作为 gRPC 客户端连接本服务监听的端口。两个仓库各自独立版本化、独立部署：

- `proto/executor.proto` 是本仓库分发的 gRPC 契约副本；`lens-core` 侧维护另一份独立副本（`core/proto/executor.proto`）。**两份副本目前靠人工保持一致**——修改本仓库的 RPC 契约（新增/修改 message 或 rpc）时，必须同步修改 `lens-core` 侧的副本，否则两边的 Protobuf 定义会漂移而没有自动检测。之前当两者同处一个仓库时有 CI 的 `proto-drift` job 做字节级比对；拆分后暂时没有跨仓库的等价机制。
- `src/execution/process.ts`（本仓库的终端/Git 子进程运行器）与 `lens-core` 的 `core/src/execution/lsp-process.ts`（LSP 子进程管理）是两份独立维护、不共享文件的实现，历史上源自同一段代码但已经按各自需求分别演化。

## 开发与运行

要求 Node.js 24 或更高版本。v1 声明支持 Windows、Linux 和 macOS；当前验收目标为 Windows 11 x64、Linux x64、macOS `darwin-x64` 和 `darwin-arm64`。

```bash
node scripts/secret-scan.mjs   # 零依赖，扫描整仓

pnpm install
pnpm run typecheck
pnpm run lint
pnpm run build
EXECUTOR_ALLOWED_PARENT_DIR="$HOME" EXECUTOR_AUTO_VERIFY=true pnpm run dev
```

`EXECUTOR_ALLOWED_PARENT_DIR` 限定可浏览/创建 Workspace 的根目录，未设置时默认为进程自身的 `cwd()`。使用 `$HOME` 而不是仓库目录，是因为 WebUI 的 "New Project" 文件夹浏览器直接把该目录作为默认起始位置——设为仓库目录会让浏览器只能看到这一个 checkout，设为 `$HOME` 才能匹配原生 Finder/Explorer"默认从主目录开始"的习惯。`EXECUTOR_AUTO_VERIFY=true` 仅用于受控本地开发，跳过 `config/pair.json` 的人工审批；生产部署应省略该变量并手动审批调用方。

`lens-core` 侧 `config/lens.jsonc` 的 `executor.address` 必须与本服务实际监听地址一致（默认 `127.0.0.1:50051`，对应 `EXECUTOR_PORT`）。`EXECUTOR_PROTO_PATH` 可覆盖 `proto/executor.proto` 的解析路径，未设置时默认使用随本仓库分发的 `proto/executor.proto`（相对 `src/main.ts`/`dist/main.js` 自身位置解析，不依赖进程 `cwd()`）。

## 部署到目标机器

本仓库本身即是完整、自包含的交付物：把整个仓库（不含 `node_modules/`、`dist/`）复制到目标机器（Node.js 24+），然后：

```bash
pnpm install --prod
pnpm run build
EXECUTOR_ALLOWED_PARENT_DIR=/srv/workspaces node dist/main.js
```

目标机器不需要 `lens-core` 或其他任何仓库。`EXECUTOR_PROTO_PATH`、`EXECUTOR_PAIR_PATH`、`EXECUTOR_TLS_*` 等环境变量的语义不变；`lens-core` 侧 `config/lens.jsonc` 中的 `executor.address` 需要指向本服务实际监听的地址。

## Capability 与校验边界

本服务通过 gRPC 暴露以下能力：`Health`、`ReadFile`、`WriteFile`、`EditFile`、`DeleteFile`、`Glob`、`Grep`、`BrowseProject`、`RunCommand`、`GitRun`、`InternetSearch`、`ListAllowedParent`、`ValidateWorkspacePaths`、`OpenInFileManager`、`ChooseWorkspaceFolder`（完整契约见 [`proto/executor.proto`](./proto/executor.proto)）。

- `ReadFile`/`WriteFile`/`EditFile`/`DeleteFile`/`Glob`/`Grep`/`BrowseProject` 通过 `src/filesystem.ts` 的 `WorkspaceFiles` 做路径校验：目标路径必须落在调用方声明的 Workspace 根目录之内（除非请求显式传入 `full_access=true`，此时跳过 Workspace 边界检查，但仍限制在 `EXECUTOR_ALLOWED_PARENT_DIR` 之内）。
- `RunCommand`/`GitRun` **不提供 OS 级沙箱**：命令本身可以是任意可执行文件（包括 `bash`/`pwsh`/`sh` 等解释器），一旦启动，其行为完全由该命令自身决定，不受 Workspace 边界约束——校验只发生在命令的起始 `cwd` 上。生产部署必须把这当作等同于该 OS 账户完整文件系统权限的信任边界，不能把 Workspace 校验当作强隔离。
- `WriteFile`/`EditFile` 的响应里带有目标路径修改前的内容（`previous_existed`/`previous_content`），供 `lens-core` 侧的 `revert_call` Capability 使用；本服务自身不保留这些历史。`RunCommand`/`GitRun` 不记录这类信息——它们能触达的文件范围不确定，`lens-core` 不为其提供 revert。

## Access

- 原生客户端每次请求提交 MAC 和硬件 ID；浏览器提交浏览器指纹。请求头分别对应 `x-lens-client-kind`、`x-lens-client-mac`、`x-lens-hardware-id`、`x-lens-browser-fingerprint`。
- 未知客户端会被拒绝；已知客户端的验证状态保存在 `config/pair.json`（`EXECUTOR_PAIR_PATH` 可覆盖路径），初始值为 `isVerified=false`，需要手动改为 `true` 才允许访问。
- `EXECUTOR_AUTO_VERIFY=true` 会跳过上述校验，仅用于受控本地开发。
- 监听非 loopback 地址时必须启用 TLS（`EXECUTOR_TLS_ENABLED=true` 及对应的 `EXECUTOR_TLS_CERT_FILE`/`EXECUTOR_TLS_KEY_FILE`/`EXECUTOR_TLS_CA_FILE`），否则进程启动时会直接失败。

该机制是本地设备白名单，不是强身份认证；用户负责网络和传输安全。

## 许可证

本项目使用 [MIT License](./LICENSE)。
