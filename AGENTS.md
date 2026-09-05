# AGENTS.md

本文件适用于整个仓库。

## 项目状态

`lens-remote-executor` 是 [Lens Harness](https://github.com/LensAgent/lens-core) 的 Executor 服务：独立的 gRPC 进程，是文件、终端、Git 和搜索 Capability 的唯一校验边界。本仓库与 `lens-core` 仓库没有共享代码、没有共享 workspace、没有相互的源码依赖，只通过 gRPC 端口通信。当前执行基线是本仓库的项目源码、`proto/executor.proto`、配置、脚本和可复核运行结果；以项目代码为根。

## 执行基线

- 以 `src/`、`proto/executor.proto`、`package.json` 脚本和可复核运行结果判断当前实际行为。
- `lens-core` 仓库的 `docs/architecture/` 记录端到端设计意图，可用于理解本服务在整体系统中的角色，但不是本仓库的执行基线，也不能证明本仓库代码已经实现其中的行为。
- 与 `lens-core` 冲突或不一致时，以本仓库代码确认当前实际行为，并把差异记录为文档偏差。

## 跨仓库契约同步

`proto/executor.proto` 是本仓库分发的 gRPC 契约副本；`lens-core` 侧维护另一份独立副本（`core/proto/executor.proto`）。**修改本仓库的 RPC 契约时，必须同步修改 `lens-core` 侧的副本**，否则两边的 Protobuf 定义会漂移。两个仓库分开后没有自动检测这种漂移的 CI 机制（拆分前同一仓库内有 `proto-drift` job 做字节级比对）；这是已知的手工同步风险点，不要假设已经有自动化保障。

## 代码规则

- TypeScript 必须开启 `strict`、`noUncheckedIndexedAccess` 和 `exactOptionalPropertyTypes`（见 `tsconfig.json`）。
- 必须使用 ESM。
- `WorkspaceFiles`（`src/filesystem.ts`）是 Workspace 路径校验的唯一实现；新增文件相关 RPC 必须经过它的路径校验方法（`existing`/`target`/`validateRoots`），不得绕过。`RevertCall`/`DescribeCallHistory` 的路径来自历史记录而不是请求参数，因此 `FileHistory` 接收一个注入的校验回调，并且用回调返回的路径写盘；校验失败记为 `outside_workspace` 冲突，`force` 不得豁免它。
- `FileHistory`（`src/history.ts`）是文件历史的唯一实现，也是本服务唯一的持久状态。`revert` 与 `describe` 必须共用 `#plan` 模拟，否则预览和实际执行会对同一份输入给出不同判断；`describe` 不得写任何东西。`WriteFile`/`EditFile` 必须先 `replay`（幂等检查）、再 plan、再 `prepare`、再写盘、再 `markCommitted`/`markAborted`。`replay` 必须在 plan 之前：重试的 `edit_file` 走到 `planEdit` 会因为第一次已经改过而报 "old_string was not found"。顺序反过来会让修改前的字节永久丢失。历史存储要求 PATH 上有 `git`。
- Workspace 文件的写入必须走 `writeAtomic`（临时文件 + rename），使失败语义是"写入没有发生"而不是"文件损坏"；写入目标必须是 `WorkspaceFiles.canonical()` 解析出的真实路径，否则 rename 会把 symlink 替换成普通文件。
- 同一个文件的"读旧内容—记录—写盘—确认"必须包在 `FileHistory.serialize`（按真实路径的锁）里。Core 的 Resource Claim 看不穿 symlink/junction/别名，历史完整性不能依赖它。嵌套顺序只能是先路径锁、后 Workspace 锁——`revert` 同样如此：它必须在取 Workspace 锁之前就算出并锁住全部受影响文件（按锁键排序去重），否则会与写入路径形成死锁或自锁。
- `#write` 只能通过 `refs/lens/staging/<call-id>` 加一次原子的 `update-ref --stdin` CAS 来移动正式 ref，不得让 `fast-import` 直接写正式 ref；CAS 失败时必须删掉 staging ref，否则对象永远不可回收。
- `workspace_id`/`call_id` 来自 `lens-core`，被用作目录名和 Git ref 组件，必须经过 `src/history.ts` 的 `valid()` 校验，不得直接拼接。
- `RunCommand`/`GitRun` 不提供、也不得声称提供 OS 级沙箱；校验只发生在命令的起始 `cwd` 和（`git`）路径型参数上，不覆盖命令执行后的任意文件系统访问。
- 不得引入 workspace 协议依赖或假设本仓库与 `lens-core` 共享 `node_modules`/`pnpm-lock.yaml`；本仓库必须能够独立 `pnpm install && pnpm run build && pnpm run start`，不依赖仓库外的任何路径。

## 工作步骤

1. 检查工作树和目标文件的现有修改。
2. 读取本次改动涉及的源码（`src/`）、`proto/executor.proto` 和相关脚本。
3. 如果改动涉及 RPC 契约（新增/修改 message 或 rpc），同步更新 `lens-core` 仓库侧的 `core/proto/executor.proto` 副本（跨仓库操作，需要访问该仓库）。
4. 只修改完成请求所需的文件。
5. 不主动编写防御性测试代码；只有用户明确要求时才增加测试。
6. 使用仓库实际存在的脚本验证：`pnpm run typecheck`、`pnpm run lint`、`pnpm run build`、`node scripts/secret-scan.mjs`。不得编造其他命令。
7. 检查最终差异、链接、术语和未提交文件。
