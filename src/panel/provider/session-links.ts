import * as path from "node:path"
import * as vscode from "vscode"
import type { WorkspaceRef } from "../../bridge/types"
import { resolveFileUri, toFileUri } from "./files"

export async function openSessionLink(workspace: WorkspaceRef, href: string) {
  const value = typeof href === "string" ? href.trim() : ""
  if (!value || /[\r\n\0]/.test(value)) throw new Error("无效的会话链接。")

  if (/^https?:\/\//i.test(value) || /^mailto:/i.test(value)) {
    // VS Code's host accepts strings and preserves their encoding. Uri.parse can
    // decode reserved characters in signed path/query components before opening.
    const openExternal = vscode.env.openExternal as unknown as (href: string) => Thenable<boolean>
    if (!await openExternal(value)) throw new Error("系统未能打开此链接。")
    return
  }

  if (/^sandbox:/i.test(value)) {
    const file = decodeURIComponent(value.slice("sandbox:".length))
    const segments = file.split("/")
    if (!file.startsWith("/mnt/data/") || /[\\\x00-\x1f?#]/.test(file)
      || segments.slice(3).some(segment => !segment || segment === "." || segment === "..")) {
      throw new Error("不支持此 sandbox 附件路径。")
    }
    const source = await resolveFileUri(workspace, file)
    if (!source) throw new Error(`找不到附件：${file}。附件必须存在于当前 OpenCode 运行的主机上。`)
    const name = segments[segments.length - 1]
    const destination = await vscode.window.showSaveDialog({
      defaultUri: toFileUri(name, workspace), saveLabel: "保存附件",
    })
    if (destination && destination.toString() !== source.toString()) {
      await vscode.workspace.fs.copy(source, destination, { overwrite: false })
    }
    return
  }

  const fileUri = /^file:\/\//i.test(value)
  const lineMatch = value.match(/#L([1-9]\d*)$|:([1-9]\d*)$/i)
  const file = lineMatch ? value.slice(0, -lineMatch[0].length) : value
  if (!fileUri && /^[a-z][a-z0-9+.-]*:/i.test(file) && !/^[a-z]:[\\/]/i.test(file)) {
    throw new Error("不支持此会话链接协议。")
  }
  const filePath = fileUri ? vscode.Uri.parse(file.split(/[?#]/, 1)[0], true).fsPath : decodeURIComponent(file)
  if (!filePath || /[\r\n\0]/.test(filePath) || (!path.isAbsolute(filePath) && /^[a-z][a-z0-9+.-]*:/i.test(filePath))) {
    throw new Error("无效的文件链接。")
  }

  const target = await resolveFileUri(workspace, filePath)
  if (!target) throw new Error(`找不到文件：${filePath}`)
  const line = lineMatch ? Number(lineMatch[1] ?? lineMatch[2]) : undefined
  if (line !== undefined && Number.isSafeInteger(line)) {
    await vscode.commands.executeCommand("vscode.open", target, { selection: new vscode.Range(line - 1, 0, line - 1, 0) })
  } else {
    await vscode.commands.executeCommand("vscode.open", target)
  }
}

export async function handleSessionLink(workspace: WorkspaceRef, href: string) {
  try {
    await openSessionLink(workspace, href)
  } catch (error) {
    await vscode.window.showErrorMessage(`无法打开 OpenCode 会话链接：${error instanceof Error ? error.message : String(error)}`)
  }
}
