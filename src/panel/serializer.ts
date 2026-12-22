import * as vscode from "vscode"
import { reviveState } from "./provider/restore-state"
import type { SessionViewProvider } from "../sidebar/session-view-provider"

export class SessionPanelSerializer implements vscode.WebviewPanelSerializer {
  constructor(private sidebar: Pick<SessionViewProvider, "open">) {}

  async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown) {
    panel.dispose()
    const ref = reviveState(state)
    if (!ref) return
    const folders = vscode.workspace.workspaceFolders ?? []
    const folder = folders.find(({ uri }) => uri.toString() === ref.workspaceId)
      ?? (ref.workspaceId === ref.dir ? folders.find(({ uri }) => uri.fsPath === ref.dir) : undefined)
    if (folder) await this.sidebar.open({ workspaceId: folder.uri.toString(), dir: folder.uri.fsPath, sessionId: ref.sessionId })
  }
}
