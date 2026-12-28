# lens-remote-executor

> **新版请前往 [Lens Agent](https://github.com/LensAgent/lens-agent)**。新版仓库包含 Go Executor。本页介绍分仓版 Node.js / TypeScript 执行服务，用于维护 RPC 28 环境和复现旧版工作区行为。

Executor 在存放项目文件的机器上运行。它通过 gRPC 接收 [Core](https://github.com/LensAgent/lens-core) 的请求，检查身份与授权，读写文件、搜索代码、记录修改历史并运行交互式终端。[Facet](https://github.com/LensAgent/lens-facet) 提供操作界面，浏览器只需连接 Facet。三个仓库请选择 `dev` 分支。

## 什么时候需要它

- 希望 Agent 查看项目、编辑文件、搜索内容或在终端运行测试时，在对应机器启动 Executor。
- 如果 Core 在另一台机器上运行，项目路径、Shell、工具链和系统权限均以 Executor 所在机器为准。
- 单独开发执行端时可独立安装、编译和运行测试。要从工作台实际调用它，还需要配套的 Core 与 Facet。分仓版使用 Core–Executor RPC 28 和 Facet–Core HTTP 13。

## 安装并限制本机工作范围

准备 Git、Node.js 24 或更新版本和 pnpm 11.16.0。终端依赖原生模块 `node-pty`。需要本地编译时准备 Python 和 C/C++ 工具链，Windows 可使用 Visual Studio 的 C++ 桌面开发工具。

```sh
git clone -b dev https://github.com/LensAgent/lens-remote-executor.git
cd lens-remote-executor
pnpm install --frozen-lockfile
```

默认监听 `127.0.0.1:50051`。允许的父目录默认为进程工作目录。建议先建立一个专用测试目录，使项目文件与服务自身配置、配对记录和历史数据分开。以下示例均从仓库根目录执行，任选一种。

**PowerShell**

```powershell
$env:EXECUTOR_ALLOWED_PARENT_DIR = Join-Path $HOME 'lens-workspaces'
New-Item -ItemType Directory -Force -Path (Join-Path $env:EXECUTOR_ALLOWED_PARENT_DIR 'demo')
pnpm dev
```

**Bash**

```bash
export EXECUTOR_ALLOWED_PARENT_DIR="$HOME/lens-workspaces"
mkdir -p "$EXECUTOR_ALLOWED_PARENT_DIR/demo"
pnpm dev
```

## 配对并验证一次调用

1. 在 Core 的 `config/lens.jsonc` 中确认 `executor.address` 指向 `127.0.0.1:50051`。启动 Core 和 Facet，完成浏览器与 Core 的配对。
2. Core 联系执行端时通过 `PairStart` 申请凭据，再通过 `PairConfirm` 确认请求。已确认的请求会进入执行端的配对记录。由管理员核对 Core 身份、申请时间、项目范围和权限后批准。
3. 本机管理员可在 [配对记录](config/pair.example.json) 对应的实际文件 `config/pair.json` 中检查申请。若需要手动管理，先停止写入该文件的服务，备份原件，只处理核实且未过期的目标记录。批准后的记录应为 `state: "active"` 和 `isVerified: true`，保留该申请生成的凭据摘要和客户端版本信息，将文档顶层的 `revision` 加一。重启后确认 `PairStatus`。不要用空模板覆盖已有记录。
4. 在 Facet 中选择执行端并将 `demo` 作为工作区。先在目录内放一个测试文件，尝试读取和搜索，再打开终端查看当前目录。需要写入时，仅对测试文件验证编辑与历史记录。

设备配对决定谁能发起操作。执行授权还会限制具体操作和工作范围。文件路径检查不能替代操作系统隔离，尤其在允许执行任意 Shell 命令时。建议使用专用低权限系统账户运行服务。

## 配置与远程部署

[配置加载代码](src/config.ts) 从进程环境读取以下选项。相对路径从启动目录解析。

| 环境变量 | 默认值或用途 |
| --- | --- |
| `EXECUTOR_HOST` / `EXECUTOR_PORT` | `127.0.0.1` / `50051` |
| `EXECUTOR_ALLOWED_PARENT_DIR` | 工作区父目录，默认当前目录 |
| `EXECUTOR_STATE_DIR` | `executor-state`，保存执行端状态和历史 |
| `EXECUTOR_PAIR_PATH` | `config/pair.json`，服务配对记录 |
| `EXECUTOR_DIRECTORY_POLICY_PATH` | 可选的逐 Core 目录策略，参见 [示例](config/directory-policy.example.json) |
| `EXECUTOR_BUSINESS_MODE` | 启用业务环境的额外隔离要求 |
| `EXECUTOR_SHELL_CONFIG_PATH` | 可选 Shell 配置文件 |
| `LENS_AUDIT_CONFIG` / `EXECUTOR_AUDIT_DIR` | `config/audit.json` / `audit` |
| `EXECUTOR_PROTO_PATH` | 覆盖随服务分发的 [协议定义](proto/executor.proto) |

监听非回环地址必须启用 `EXECUTOR_TLS_ENABLED=true`，设置 `EXECUTOR_TLS_CERT_FILE` 和 `EXECUTOR_TLS_KEY_FILE`，按部署需要配置 `EXECUTOR_TLS_CA_FILE`。在 Core 端配置匹配的主机名、端口和证书信任。限制网络来源，只向需要连接的 Core 开放服务。

启用业务模式或目录策略时，共享父目录不得与状态、配对文件所在目录或策略文件所在目录重叠。目录策略使用已认证的 Core 身份匹配路径和权限。请按需区分列目录、读取、搜索和写入权限。不要把 TLS 私钥、服务凭据或运行数据提交进仓库。

## 技术栈与源码导航

| 入口 | 实现 |
| --- | --- |
| [main.ts](src/main.ts) / [server.ts](src/server.ts) | Node.js、TypeScript ESM、grpc-js、proto-loader 和服务生命周期 |
| [authorization.ts](src/authorization.ts) / [execution-grants.ts](src/execution-grants.ts) | 设备配对、权限和执行授权 |
| [filesystem.ts](src/filesystem.ts) / [path-utils.ts](src/path-utils.ts) | 工作区路径解析、访问检查与文件操作 |
| [file-patch.ts](src/file-patch.ts) / [patch-transaction.ts](src/patch-transaction.ts) | 补丁应用与事务处理 |
| [search.ts](src/search.ts) / [execution](src/execution) | 搜索、进程执行、node-pty 和 xterm 终端 |

## 编译、测试和贡献

```sh
pnpm run typecheck
pnpm run lint
pnpm test
pnpm run build
pnpm start
```

编译会重建 `dist`。启动前先停止开发进程，并在当前终端保留上面的环境变量。`pnpm start` 运行 `dist/main.js`，部署时还需要运行依赖、协议文件和配置。

遇到 `CLIENT_UNVERIFIED` 时先查配对状态。能连接却无法浏览项目时核对父目录、目录策略、项目权限及实际路径。终端启动失败时检查本机 Shell、系统账户和原生模块是否与 Node.js 版本匹配。

从 `dev` 建立分支。提交文件或终端改动时，请给出操作系统、最小目录结构和复现步骤，补充正常调用及拒绝访问的测试。协议改动须同步更新 Core 的 `proto/executor.proto`，并核对两份文件逐字节相同。

新功能和面向新版的贡献请前往 [Lens Agent](https://github.com/LensAgent/lens-agent)。维护分仓版时请阅读 [贡献与工程规则](AGENTS.md)，在提交说明中列出影响范围和已运行的检查。

## 许可

本仓库采用 [Apache License 2.0](LICENSE)。第三方组件保留各自的许可条款，相关声明见 [NOTICE](NOTICE)。
