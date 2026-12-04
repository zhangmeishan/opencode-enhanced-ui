# OpenCode Enhanced UI 项目说明与开发规范

## 项目定位

本仓库是独立的 VS Code 扩展 `meishan.opencode-enhanced-ui`，当前版本为 **0.2.8**。

项目面向 OpenCode **v1**。已在 **OpenCode 1.18.32** 上实测通过服务启动与健康检查、会话创建与列表查询、配置读取和全局配置写入。修改 SDK 调用、配置接口、`opencode serve` 生命周期或事件协议时，优先在 `1.18.32` 上验证涉及的路径。

扩展的主要职责：

- 每个工作区文件夹启动并管理一个 `opencode serve` 进程；Remote SSH 时由远程扩展主机启动。
- 在活动栏中按工作区文件夹显示会话。
- 在编辑器标签页中打开会话。
- 在辅助侧栏中提供交互式会话视图。
- 提供 Todo、Modified Files、Subagents 辅助视图。
- 提供会话搜索、标签、上下文操作、模型切换和状态栏入口。
- 提供 OpenCode 图形化设置中心。

如本地存在指向上游 OpenCode 的 `opencode/` 符号链接，它仅供参考。不从中导入代码，不把它作为运行时依赖，不对其执行本仓库的命令，不提交它。

## 工作约定

- 先核对现有实现和用户需求。实现功能或修复问题前先说明方案并确认；多步骤任务列出待办和验证方式。
- 改动限于任务所需，遵循现有结构和风格，不顺手重构无关代码。
- 只有用户明确要求或授权时才编辑本文件。

## 重要文件和目录

- `src/extension.ts`：扩展激活、组件装配和停用。
- `src/core/`：
  - `workspace.ts`：按工作区管理运行时。
  - `server.ts`：启动和停止 `opencode serve`。
  - `sdk.ts`：OpenCode SDK 适配和项目类型。
  - `events.ts`：多工作区事件流。
  - `session.ts`：会话存储和刷新。
  - `commands.ts`：VS Code 命令注册。
  - `open-code-settings.ts`：OpenCode 设置 Webview 和 Host 消息处理。
  - `opencode-config.ts`：配置纯函数、Provider 合并、模型和 JSON 脱敏。
  - `opencode-settings-files.ts`：Global/Workspace 配置文件读取、JSONC 修改和 Provider/Model 删除。
  - `settings.ts`：扩展设置、OpenCode 路径和代理。
- `src/sidebar/`：会话树、聚焦会话、Todo、Modified Files、Subagents、Session 视图。
- `src/panel/`：会话面板 Host、Controller、Reducer、Serializer 和 React Webview。
- `src/bridge/`：扩展宿主与会话 Webview 的类型化消息协议。
- `src/test/`：跨模块、集成、设置和扩展回归测试。
- `test/e2e/`：VS Code Extension Host 端到端测试。
- `test/browser/`：Webview 浏览器测试。
- `package.json`：命令、视图、菜单、激活事件、设置和脚本的唯一清单来源。
- `README.md`：当前版本的中文用户文档。
- `CHANGELOG.md`：版本变更记录。

## OpenCode v1.18.32 约束

- `package.json` 固定 `@opencode-ai/sdk` 为 `1.4.3`，`src/core/sdk.ts` 使用其中的 `@opencode-ai/sdk/v2/client`。`v2` 是 SDK 客户端入口；运行的 OpenCode CLI 仍是 v1。
- 工作区 SDK 调用必须显式传递 `directory: rt.dir`。
- 不要把工作区 SDK 返回的继承配置当成工作区文件中的可写配置。
- OpenCode 设置中心默认查看和编辑「全局」；写入「当前工作区」必须由用户显式选择。界面的默认范围不改变 OpenCode 的工作区覆盖规则。
- 删除供应商或模型前须确认，只修改选定范围内的定义，并清理同一范围内对该项的默认模型、小模型和智能体模型引用。
- JSON 配置预览和复制内容必须脱敏。
- 插件默认保存到全局；保存并加载插件时重启选中的工作区服务。
- OpenCode 配置文件可能是 JSON 或 JSONC。全局图形设置和插件保存走 SDK；工作区写入以及按范围删除使用 `opencode-settings-files.ts`，保留未涉及的注释和字段。

## 用户可见命令

命令 ID 在 `package.json` 中声明，Host 实现位于 `src/core/commands.ts`。修改命令时必须同时更新实现、Manifest、测试和 `README.md`。

主要入口：

- `OpenCode: Open OpenCode Settings`：打开 OpenCode 五标签设置中心。
- `OpenCode: Open Extension Settings`：打开扩展自身的 VS Code 设置。
- `OpenCode: Check Environment`：检查当前扩展主机的 OpenCode。
- `OpenCode: Open Output`：打开 `OpenCode UI` 输出。
- `OpenCode: Restart Workspace Server`：重启当前工作区服务。
- `OpenCode: New Session`、`OpenCode: Open Session`、`OpenCode: Quick New Session`：会话入口。
- `OpenCode: Search Sessions`、`OpenCode: Manage Session Tags`、`OpenCode: Filter Sessions By Tag`：会话组织。
- `OpenCode: Ask About Selection`、`OpenCode: Ask About Current File`、`OpenCode: Ask About Selected Files`：上下文入口。

完整命令、View、菜单、设置和激活事件以 `package.json` 为准。

## 开发环境

- 包管理器：Bun，项目声明 `bun@1.3.10`。
- VS Code API 最低版本：`1.94.0`。
- TypeScript：严格模式，目标 ES2022，Node16 模块解析。
- VSIX 打包工具当前要求 Node.js 22 或更高版本。

安装依赖：

```bash
bun install
```

## 构建、测试和打包

开发构建：

```bash
bun run compile
```

等价于：

```bash
bun run check-types && bun run lint && node esbuild.js
```

生产构建：

```bash
bun run package
```

该脚本会执行类型检查、Lint、生产构建和 `test/extension-activation.cjs` 命令注册检查。

创建 VSIX：

```bash
bunx @vscode/vsce package
```

测试：

```bash
bun run test
bun test path/to/file.test.ts
bun test src/core/opencode-config.test.ts src/test/open-code-settings.test.ts
bun run test:e2e
```

`bun run test` 默认只运行 `src/panel` 和 `src/test`。其他目录中的单测要显式指定路径，例如上面的 `src/core/opencode-config.test.ts`。

其他检查：

```bash
bun run parity:composer
bun run parity:integration
bun run parity:upstream
bun run parity:upstream:golden
```

使用 VS Code 按 `F5` 可以启动 **Run OpenCode UI Extension** 扩展开发主机。

## 测试放置规则

- 模块局部测试放在被测模块附近。
- 跨模块、集成和扩展回归测试放在 `src/test/`。
- VS Code Extension Host 测试放在 `test/e2e/`。
- Webview 浏览器测试放在 `test/browser/`。
- 不要在 `opencode/` 符号链接下新增测试。
- 新增功能、修复 Bug 或改变行为时，必须先写测试并验证测试按预期失败，再修改生产代码。
- 重构前用现有测试保护行为；覆盖不足时，先补充能验证现有行为的测试。

## 代码规范

- TypeScript 和 React TSX 使用严格类型，不使用无必要的 `any`、宽泛类型或无依据的类型断言。
- 外部 import 在前，本地相对路径 import 在后；VS Code API 使用 `import * as vscode from "vscode"`。
- 双引号、无分号、2 空格缩进，保持现有代码风格。
- 优先使用小函数、提前返回和明确的数据流。
- Host/Webview 消息必须保持类型、发送端和接收端同步。
- SDK 类型集中在 `src/core/sdk.ts`；不要在多个模块复制 SDK 数据结构。
- 会话编辑器面板以 `(workspaceId, sessionId)` 为键，会话引用保留 `dir` 供 SDK 请求使用。
- 用户错误通过 VS Code 消息显示，运行细节写入 `OpenCode UI` 输出。
- 不要新增 `@media (prefers-reduced-motion)`，项目要求动画保持可见。
- 不要留下未使用 import、死变量、注释掉的代码或无关重构。

## 文档和 Manifest 同步

以下内容改变时必须同步更新：

- `package.json` 命令、View、菜单、激活事件、设置。
- `README.md` 当前用户行为和安装说明。
- `CHANGELOG.md` 版本变更。
- `AGENTS.md` 当前架构、命令、测试和工作流。

`CLAUDE.md` 不属于本项目配置，已删除。不要重新创建。

## Git 和安全

- 不要提交 `opencode/`、`.memory/`、`dist/`、VSIX 临时产物或敏感配置。
- 不要提交 API Key、Token、密码或真实 OpenCode 配置。
- Commit 标题使用 `<type>: <subject>`，例如 `docs: update current Chinese documentation`。
