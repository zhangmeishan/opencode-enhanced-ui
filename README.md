# OpenCode Enhanced UI

OpenCode Enhanced UI **0.2.8** 是独立的 VS Code 扩展。你可以在编辑器里使用 OpenCode、按工作区管理会话，以及通过图形界面配置模型、供应商、智能体和插件。

**建议使用 OpenCode v1.18.32。** 本项目面向 OpenCode v1，在 `1.18.32` 上实测通过：启动服务、创建和列出会话、读取配置以及写入全局配置。

## 界面预览

以下截图使用 **OpenCode Enhanced UI 0.2.8** 和 **OpenCode v1.18.32** 实际截取。对话、供应商和模型均为示例数据。

### 会话与工作区侧栏

左侧按工作区列出会话，并提供待办、修改文件和子智能体视图。右侧是会话标签页，可在输入框下方切换智能体、模型和变体。

![当前版本的工作区会话列表、对话标签页和模型控件](./docs/screenshots/v0.2.8-session.png)

### OpenCode 设置中心

顶部有模型、供应商、智能体、插件和配置 JSON 五个标签页。「模型」页显示当前生效的模型和来源，保存范围默认是「全局」；选中供应商下的某个模型，即可展开编辑表单，修改上下文长度、输出上限和变体，或删除当前范围内的模型定义。

**模型与配置范围**

![模型设置页：生效模型、全局范围和变体选择](./docs/screenshots/v0.2.8-settings.png)

**供应商下的模型编辑**

![模型编辑表单：上下文长度、输出上限、变体和删除按钮](./docs/screenshots/v0.2.8-providers.png)

## 安装与启动

1. 使用 **VS Code 1.104.0 或更高版本**（需要辅助侧栏扩展视图支持），并在扩展运行的机器上安装 [OpenCode CLI](https://opencode.ai/docs/)。在终端执行 `opencode --version`，确认输出为 `1.18.32`。
2. 在 VS Code「扩展」视图中选择 **… → Install from VSIX…**，打开 `opencode-enhanced-ui-0.2.8.vsix`。如果手头没有安装包，可按下方「从源码生成安装包」的步骤构建。
3. 执行 **Developer: Reload Window**，打开一个文件夹或多根工作区。扩展会在每个工作区文件夹启动一个 `opencode serve`，无需手动启动。
4. 工作区服务就绪后，右侧 **OpenCode** 自动打开该文件夹上次使用的会话；没有可恢复记录时打开最近更新的会话，确认没有会话时才会创建一个。首次启动或读取列表失败时，解决问题后运行 **OpenCode: Refresh** 即可重试。左侧 **Sessions** 可用于切换或新建会话。

也可以使用 VS Code 命令行安装本地 VSIX：

```bash
code --install-extension ./opencode-enhanced-ui-0.2.8.vsix
```

**Remote SSH：** 在远程主机安装 OpenCode CLI，并确认扩展 `meishan.opencode-enhanced-ui` 在远程扩展主机上已启用。如果 `opencode` 不在 `PATH` 中，使用 `opencode-ui.opencodePath` 指定扩展主机上的绝对路径，然后重新加载窗口。可通过 **OpenCode: Check Environment** 检查扩展找到的 CLI。

## 使用会话

- **查找和整理**：在 **Sessions** 视图展开工作区，按标题或关键词搜索，或用本地标签筛选会话。会话右键菜单提供重命名、归档、删除、分享与取消分享。删除是永久操作，需要确认，并会关闭对应的会话标签页。
- **带上项目上下文**：在编辑器右键使用 **OpenCode: Ask About Selection** 或 **OpenCode: Ask About Current File**。在资源管理器使用 **OpenCode: Ask About Selected Files** 时，优先把文件引用插入右侧 **OpenCode** 当前选中会话的输入框：有光标就插在光标处，没有就插在开头，保留已有草稿，由你确认后发送。你也可以使用 `@` 引用文件、智能体或可用的 MCP 资源，拖入文件引用，或在模型支持时粘贴图片。
- **切换智能体和模型**：使用输入框下方的控件切换智能体、模型和可用变体。模型选择器提供收藏和最近使用项。在会话中切换模型不会改写设置中心的默认值。
- **消息时间和用量**：每条用户消息和助手回复按本地时区显示日期和时间（`YYYY-MM-DD HH:mm:ss`）；回复下方显示本次回复的输入、输出、推理、缓存和总 Token 数，以及模型和耗时等信息。
- **阅读和检查**：打开、新建、切换和恢复会话一律使用右侧辅助侧栏的 **OpenCode** 视图。可从左侧 **Sessions** 打开，也可在命令面板运行 **OpenCode: Open Session** 选择会话。不同会话各有一个标签，重复打开会切回已有标签；在同一个窗口切换时，各自保留滚动位置和未发送草稿。**Todo**、**Modified Files** 和 **Subagents** 跟随当前聚焦的会话；输入区底部的 **Context** 提供模型、Token 用量和费用等信息。

输入 `/` 后，从补全列表选取动作：`/new` 新建会话、`/sessions` 切换会话、`/model` 选模型、`/theme` 切换主题与配色。默认使用 `/skills` 打开技能选择器；如果在扩展设置中开启了直接显示技能，技能会出现在 `/` 补全中。

点击会话输出里的网页链接，会在浏览器打开，由网站和浏览器处理下载。文件链接在 VS Code 打开；`sandbox:/mnt/data/` 附件可另存为，前提是文件确实存在于当前 OpenCode 主机上。

`Enter` 发送；补全打开时则接受当前候选项；`Shift+Enter` 换行。`Ctrl/Cmd+Z` 撤销草稿编辑；会话的 `/undo` 和 `/redo` 操作的是已发送的对话轮次。

## 资源管理器与 FilePreview

- 在左侧资源管理器选中文件或文件夹，使用 `Ctrl+C` / `Cmd+C` 复制，再选目标位置并使用 `Ctrl+V` / `Cmd+V` 粘贴。文件冲突按 VS Code 原生规则处理。
- 右键一个或多个文件，选择 **Open in FilePreview**。右侧辅助侧栏会打开 **FilePreview**，底部每个文件有一个标签，切换时保留各自的滚动位置。
- 支持 UTF-8 文本和代码、Markdown、常见图片、静态 HTML 和 PDF。预览区可刷新、关闭文件标签，或在编辑器打开原文件。普通文件预览上限为 5 MiB，PDF 为 20 MiB、最多预览前 500 页。

## OpenCode 设置中心

在命令面板运行 **OpenCode: Open OpenCode Settings**，或点击 **Sessions** 视图标题栏的齿轮。多个工作区服务就绪时，先选择一个作为设置面板的运行上下文。

所有范围选择器都**默认选中「全局」**，包括插件与配置 JSON。「当前工作区」需显式选择。这个默认值只决定查看或写入哪个范围，OpenCode v1 运行时仍会应用工作区覆盖。

| 标签页 | 用途 |
| --- | --- |
| **模型** | 查看当前生效模型及配置来源，设置默认模型、变体和可选的小模型。 |
| **供应商** | 新建或编辑供应商，填写 API Base URL 和 API Key，或在支持时启动 OAuth 登录。选中供应商后再管理其模型、上下文长度、最大输出 Token 与变体。 |
| **智能体** | 设置默认智能体，以及单个智能体使用的模型和变体。 |
| **插件** | 在所选范围中管理插件列表。「保存并重启 OpenCode」会重启选中的工作区服务；加载结果可在 `OpenCode UI` 输出中查看。 |
| **配置 JSON** | 只读查看、刷新或复制所选范围的配置。API Key 等敏感字段会被遮盖。 |

**删除供应商或模型：** 在「供应商」页先选范围，再点击「删除供应商」，或点开模型后点击「删除模型」。只能删除本范围内定义的项目。确认后会清理同一范围内指向该项的默认模型、小模型和智能体模型引用，其他范围保持原样。

## VS Code 扩展设置

运行 **OpenCode: Open Extension Settings**，或在 VS Code 设置中搜索 `@ext:meishan.opencode-enhanced-ui`。这里管理的是扩展自身的外观和启动选项。

| 设置 | 用途 |
| --- | --- |
| `opencode-ui.panelTheme` | 面板主题：`classic`（默认）、`codex`、`claude`。 |
| `opencode-ui.panelColorScheme` | 面板配色，随 VS Code 的亮色或暗色主题调整。 |
| `opencode-ui.diffMode` | 单栏或并排显示差异。 |
| `opencode-ui.showThinking`、`opencode-ui.showInternals` | 控制思考内容和内部消息的显示。 |
| `opencode-ui.compactSkillInvocations`、`opencode-ui.showSkillsInSlashAutocomplete` | 控制技能调用的显示方式和补全入口。 |
| `opencode-ui.opencodePath`、`opencode-ui.httpProxy` | 设置 OpenCode 可执行文件路径和服务代理，修改后重新加载窗口。 |

## 排查问题

- **服务未就绪**：确认已打开文件夹，运行 **OpenCode: Check Environment** 检查安装，再运行 **OpenCode: Open Output** 查看 `OpenCode UI` 日志。需要时使用 **OpenCode: Restart Workspace Server**。
- **Windows 终端能运行，扩展找不到 OpenCode**：终端与 VS Code 扩展宿主的 `PATH` 可能不同。清空 `opencode-ui.opencodePath` 可让扩展从宿主 `PATH` 和常用 npm 安装目录查找 `opencode.exe`，也可以直接填写该文件的完整路径。若填写 npm 生成的 `.cmd` 路径，扩展只读取其中指向 `opencode.exe` 的路径，不运行脚本。脚本无法解析时，请改填 `.exe` 的完整路径。重新加载窗口后运行 **OpenCode: Check Environment**；如果检查通过但服务仍未就绪，在 **OpenCode UI** 输出中查看工作区服务的启动错误。
- **保存配置后模型不变**：检查工作区是否覆盖全局配置、智能体是否指定了模型，以及会话输入框是否选择了其他模型或变体。必要时重启工作区服务。
- **插件没有加载**：核对保存范围，点击「保存并重启 OpenCode」，查看输出日志中的加载结果。
- **设置命令不存在**：确认当前窗口所在的扩展主机已启用 `meishan.opencode-enhanced-ui`，重新安装当前 VSIX 并执行 **Developer: Reload Window**。如果仍报错，查看扩展宿主日志。

## 从源码生成安装包

需要 Bun（项目声明 `bun@1.3.10`）和 Node.js 22 或更高版本。

```bash
bun install
bunx @vscode/vsce package
```

打包会自动执行类型检查、ESLint、生产构建和扩展命令注册检查，生成 `opencode-enhanced-ui-0.2.8.vsix`。开发和测试命令见 [AGENTS.md](AGENTS.md)。
