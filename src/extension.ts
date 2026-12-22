import * as vscode from "vscode"
import { SESSION_PANEL_VIEW_TYPE } from "./bridge/types"
import { CapabilityStore, createEmptyCapabilities, probeRuntimeCapabilities } from "./core/capabilities"
import { commands } from "./core/commands"
import { EventHub } from "./core/events"
import { affectsHttpProxySetting, proxyRestartMessage } from "./core/settings"
import { OpenCodeStatusBar } from "./core/status-bar"
import { SessionTagStore } from "./core/session-tags"
import { SessionStore } from "./core/session"
import { WorkspaceManager } from "./core/workspace"
import { openWorkspaceSession } from "./core/workspace-session-startup"
import { SessionPanelSerializer } from "./panel/serializer"
import { FocusedSessionStore } from "./sidebar/focused"
import { SessionItem } from "./sidebar/item"
import { SidebarProvider } from "./sidebar/provider"
import { syncTreeSelectionToActiveSession } from "./sidebar/tree-sync"
import { SidebarViewProvider } from "./sidebar/view-provider"
import { SESSION_VIEW_ID, SessionViewProvider } from "./sidebar/session-view-provider"
import { FILE_PREVIEW_ID, FilePreviewProvider } from "./sidebar/file-preview-provider"

let mgr: WorkspaceManager | undefined

export async function activate(ctx: vscode.ExtensionContext) {
  const out = vscode.window.createOutputChannel("OpenCode UI")
  out.appendLine(`OpenCode UI activating (remote=${vscode.env.remoteName || "local"}, uiKind=${vscode.UIKind[vscode.env.uiKind]})`)
  const workspaceMgr = new WorkspaceManager(out)
  mgr = workspaceMgr
  const events = new EventHub(workspaceMgr, out)
  const sessions = new SessionStore(workspaceMgr, events, out)
  const sessionView = new SessionViewProvider(ctx.extensionUri, workspaceMgr, events, out)
  const focused = new FocusedSessionStore(workspaceMgr, sessionView, events, out)
  const tags = new SessionTagStore(ctx.workspaceState)
  const capabilities = new CapabilityStore({
    probe: async (workspaceId) => {
      const rt = workspaceMgr.get(workspaceId)
      if (!rt || rt.state !== "ready" || !rt.sdk) {
        return createEmptyCapabilities()
      }

      return await probeRuntimeCapabilities(rt)
    },
  })
  const statusBar = new OpenCodeStatusBar(workspaceMgr, sessionView)

  const tree = new SidebarProvider(workspaceMgr, sessions, tags)
  const todoView = new SidebarViewProvider(ctx.extensionUri, "todo", focused)
  const diffView = new SidebarViewProvider(ctx.extensionUri, "diff", focused)
  const subagentsView = new SidebarViewProvider(ctx.extensionUri, "subagents", focused)
  const filePreview = new FilePreviewProvider(ctx.extensionUri)
  let autoOpenPending = true
  let selectionRevision = 0
  const treeView = vscode.window.createTreeView("opencode-ui.sessions", {
    treeDataProvider: tree,
  })
  const treeSelectionReg = treeView.onDidChangeSelection(({ selection }) => {
    const item = selection[0]
    if (!(item instanceof SessionItem)) {
      return
    }

    focused.selectSession({
      workspaceId: item.runtime.workspaceId,
      dir: item.runtime.dir,
      sessionId: item.session.id,
    })
  })
  const treeActiveSyncReg = sessionView.onDidChangeActiveSession((ref) => {
    if (ref) {
      autoOpenPending = false
      selectionRevision += 1
      void Promise.resolve(ctx.workspaceState.update(`opencode.lastSession:${ref.workspaceId}`, ref.sessionId))
        .catch(error => out.appendLine(`[session-startup] Could not remember session: ${String(error)}`))
    }
    void syncTreeSelectionToActiveSession({
      ref,
      tree,
      treeView,
    })
  })
  const treeVisibilityReg = treeView.onDidChangeVisibility(({ visible }) => {
    if (!visible) {
      return
    }

    void syncTreeSelectionToActiveSession({
      ref: sessionView.activeSession(),
      tree,
      treeView,
    })
  })
  const todoReg = vscode.window.registerWebviewViewProvider("opencode-ui.todo", todoView)
  const diffReg = vscode.window.registerWebviewViewProvider("opencode-ui.diff", diffView)
  const subagentsReg = vscode.window.registerWebviewViewProvider("opencode-ui.subagents", subagentsView)
  const sessionViewReg = vscode.window.registerWebviewViewProvider(SESSION_VIEW_ID, sessionView, {
    webviewOptions: { retainContextWhenHidden: true },
  })
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(FILE_PREVIEW_ID, filePreview, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("opencode-ui.previewFile", (uri?: vscode.Uri, selection?: vscode.Uri[]) => filePreview.open(uri, selection)),
  )
  const serializer = vscode.window.registerWebviewPanelSerializer(
    SESSION_PANEL_VIEW_TYPE,
    new SessionPanelSerializer(sessionView),
  )

  commands(ctx, workspaceMgr, sessions, out, capabilities, tags, tree, sessionView)

  ctx.subscriptions.push(out, workspaceMgr, sessions, events, focused, capabilities, statusBar, tree, todoView, diffView, subagentsView, sessionView, treeView, treeSelectionReg, treeActiveSyncReg, treeVisibilityReg, todoReg, diffReg, subagentsReg, sessionViewReg, serializer)
  out.appendLine("OpenCode UI activated")

  let workspaceSync = Promise.resolve()
  let workspaceRevision = 0
  let syncedRevision = 0
  const preferredRuntime = () => {
    const folders = vscode.workspace.workspaceFolders ?? []
    const eligible = folders.map(folder => workspaceMgr.get(folder.uri.toString())).filter(rt => rt?.state === "ready")
    const editor = vscode.window.activeTextEditor
    const preferred = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)?.uri.toString()
    return eligible.find(rt => rt?.workspaceId === preferred) ?? eligible[0]
  }
  const tryAutoOpen = async () => {
    if (mgr !== workspaceMgr || syncedRevision !== workspaceRevision || !autoOpenPending || sessionView.activeSession()) return
    const rt = preferredRuntime()
    if (!rt || rt.sessionsState !== "ready") return

    // A failed launch or list leaves the initial open pending; an ordinary refresh after opening does not reopen tabs.
    autoOpenPending = false
    const revision = workspaceRevision
    const selection = selectionRevision
    await openWorkspaceSession({ workspaceId: rt.workspaceId, dir: rt.dir }, {
      refresh: async () => {
        await sessions.refresh(rt.workspaceId, true)
        return rt.sessionsState === "ready" ? sessions.list(rt.workspaceId) : undefined
      },
      canOpen: () => mgr === workspaceMgr && revision === workspaceRevision && selection === selectionRevision
        && !sessionView.activeSession() && workspaceMgr.get(rt.workspaceId) === rt && rt.state === "ready"
        && vscode.workspace.workspaceFolders?.some(folder => folder.uri.toString() === rt.workspaceId) === true,
      remembered: ctx.workspaceState.get<string>(`opencode.lastSession:${rt.workspaceId}`),
      create: () => sessions.create(rt.workspaceId),
      open: (ref, title) => sessionView.open(ref, title),
    })
  }
  const logStartupError = (error: unknown) => out.appendLine(`[session-startup] ${String(error)}`)
  const syncWorkspaceSessions = () => {
    const revision = ++workspaceRevision
    autoOpenPending = !sessionView.activeSession()
    workspaceSync = workspaceSync.then(async () => {
      const folders = vscode.workspace.workspaceFolders ?? []
      await workspaceMgr.sync(folders)
      if (revision !== workspaceRevision) return
      const active = sessionView.activeSession()
      const ids = new Set(folders.map(folder => folder.uri.toString()))
      sessionView.closeRemovedWorkspaces(ids)
      if (active && !ids.has(active.workspaceId) && !sessionView.activeSession()) autoOpenPending = true
      syncedRevision = revision
      const rt = preferredRuntime()
      if (autoOpenPending && rt && (rt.sessionsState === "loading" || rt.sessionsState === "idle")) {
        await sessions.refresh(rt.workspaceId, true)
      }
      await tryAutoOpen()
    }).catch(logStartupError)
    return workspaceSync
  }

  ctx.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (!affectsHttpProxySetting(event)) {
        return
      }

      const action = await vscode.window.showInformationMessage(proxyRestartMessage(), "Reload Window")
      if (action === "Reload Window") {
        await vscode.commands.executeCommand("workbench.action.reloadWindow")
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { void syncWorkspaceSessions() }),
    workspaceMgr.onDidChange(() => { void tryAutoOpen().catch(logStartupError) }),
  )
  await syncWorkspaceSessions()
}

export async function deactivate() {
  await mgr?.shutdown()
  mgr?.dispose()
  mgr = undefined
}
