import { randomBytes } from "node:crypto"
import * as vscode from "vscode"
import type { FilePreviewContent, FilePreviewHostMessage, FilePreviewMessage } from "../bridge/file-preview"
import { filePreviewByteLimit, previewFileContent } from "./file-preview-content"
import { SidebarTabs } from "./sidebar-tabs"

export const FILE_PREVIEW_ID = "opencode-ui.filePreview"
type FileTab = { id: string; name: string; uri: vscode.Uri; content?: FilePreviewContent; revision?: number }

export class FilePreviewProvider implements vscode.WebviewViewProvider {
  private readonly tabs = new SidebarTabs<FileTab>()
  private readonly sent = new Map<string, FilePreviewContent>()
  private view?: vscode.WebviewView
  private ready = false

  constructor(private readonly extensionUri: vscode.Uri) {}

  async open(uri?: vscode.Uri, selection?: vscode.Uri[]) {
    const selected = Array.isArray(selection) && selection.length ? selection : uri instanceof vscode.Uri ? [uri] :
      await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: "在 FilePreview 中预览" })
    const files = selected?.filter((item) => item instanceof vscode.Uri) ?? []
    if (!files.length) return
    for (const file of files) {
      const id = file.toString()
      this.tabs.open({ id, uri: file, name: file.path.split("/").at(-1) || file.path })
    }
    this.publish()
    if (this.view?.visible) this.view.show(false)
    else await vscode.commands.executeCommand(`${FILE_PREVIEW_ID}.focus`)
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view
    this.ready = false
    this.sent.clear()
    const root = vscode.Uri.joinPath(this.extensionUri, "dist")
    view.webview.options = { enableScripts: true, localResourceRoots: [root] }
    const events = view.webview.onDidReceiveMessage((message: FilePreviewMessage) => {
      if (this.view !== view || !message) return
      if (message.type === "ready") {
        this.ready = true
        this.sent.clear()
        this.publish()
        return
      }
      if (message.type === "pick") { void this.open(); return }
      if (!("id" in message) || typeof message.id !== "string") return
      const tab = this.tabs.entries.find(item => item.id === message.id)
      if (!tab) return
      if (message.type === "select") this.tabs.select(tab.id)
      else if (message.type === "close") {
        this.tabs.close(tab.id)
        this.sent.delete(tab.id)
      } else if (message.type === "refresh") {
        void this.load(tab)
        return
      } else if (message.type === "openEditor") {
        void vscode.commands.executeCommand("vscode.open", tab.uri)
        return
      }
      this.publish()
    })
    view.onDidDispose(() => {
      events.dispose()
      if (this.view === view) {
        this.view = undefined
        this.ready = false
        this.sent.clear()
      }
    })
    view.webview.html = filePreviewHtml(view.webview, root)
  }

  private async load(tab: FileTab) {
    const revision = tab.revision = (tab.revision ?? 0) + 1
    let content: FilePreviewContent
    try {
      const stat = await vscode.workspace.fs.stat(tab.uri)
      const limit = filePreviewByteLimit(tab.name)
      if (stat.type & vscode.FileType.Directory) content = { kind: "notice", text: "请选择文件进行预览。" }
      else if (stat.size > limit) content = { kind: "notice", text: `文件过大，预览上限为 ${limit / (1024 * 1024)} MiB。` }
      else content = previewFileContent(tab.name, await vscode.workspace.fs.readFile(tab.uri))
    } catch (error) {
      content = { kind: "notice", text: `无法读取文件：${error instanceof Error ? error.message : String(error)}` }
    }
    const current = this.tabs.entries.find(item => item.id === tab.id)
    if (current !== tab || current.revision !== revision) return
    current.content = content
    this.publish()
  }

  private publish() {
    if (!this.view || !this.ready) return
    const active = this.tabs.active
    this.post({ type: "tabs", tabs: this.tabs.entries.map(({ id, name }) => ({ id, name })), active: active?.id })
    if (!active) return
    if (!active.content && !active.revision) void this.load(active)
    else if (active.content && this.sent.get(active.id) !== active.content) {
      this.sent.set(active.id, active.content)
      this.post({ type: "content", id: active.id, content: active.content })
    }
  }

  private post(message: FilePreviewHostMessage) {
    void this.view?.webview.postMessage(message)
  }
}

function filePreviewHtml(webview: vscode.Webview, root: vscode.Uri) {
  const nonce = randomBytes(16).toString("hex")
  const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, name))
  const csp = webview.cspSource
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${csp} 'unsafe-inline'; script-src 'nonce-${nonce}'; worker-src blob:; connect-src ${csp}; frame-src 'self' about:;">
<link rel="stylesheet" href="${asset("file-preview.css")}"></head><body data-pdf-worker="${asset("file-preview-worker.js")}" data-pdf-assets="${asset("file-preview-pdf")}/">
<header><button id="pick" type="button">添加文件</button><button id="refresh" type="button" disabled>刷新</button><button id="openEditor" type="button" disabled>在编辑器打开</button></header>
<main id="previews"><p id="empty">在资源管理器中右键文件，选择 Open in FilePreview。</p></main>
<nav id="tabs" aria-label="文件标签"></nav><script nonce="${nonce}" src="${asset("file-preview.js")}"></script></body></html>`
}
