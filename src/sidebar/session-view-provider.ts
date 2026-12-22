import * as vscode from "vscode"
import { postToWebview } from "../bridge/host"
import type { ExplorerFilePart, HostMessage, SessionDraft, SessionPanelRef, SessionSnapshot, WebviewMessage } from "../bridge/types"
import { affectsDisplaySettings, updatePanelColorScheme, updatePanelTheme } from "../core/settings"
import { EventHub } from "../core/events"
import type { SessionEvent } from "../core/sdk"
import { WorkspaceManager } from "../core/workspace"
import { sessionPanelHtml } from "../panel/html"
import { buildSessionSnapshot, DEFAULT_SESSION_MESSAGE_LIMIT, patch } from "../panel/provider/snapshot"
import { needsRefresh, reduce } from "../panel/provider/reducer"
import { providerAuthAction, rejectQuestion, replyPermission, replyQuestion, runComposerAction, runMcpAction, runShellCommand, runSlashCommand, submit, type PanelActionState } from "../panel/provider/actions"
import { openFile, resolveFileRefs, searchFiles } from "../panel/provider/files"
import { handleSessionLink } from "../panel/provider/session-links"
import { panelKey } from "../panel/provider/utils"
import { SidebarTabs } from "./sidebar-tabs"

export const SESSION_VIEW_ID = "opencode-ui.sessionView"
type SessionTab = { id: string; ref: SessionPanelRef; title: string; renderedCount?: number; messageLimit?: number; explorerFiles?: ExplorerFilePart[]; postingFiles?: boolean; draft?: SessionDraft }

export class SessionViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly bag: vscode.Disposable[] = []
  private readonly tabs = new SidebarTabs<SessionTab>()
  private readonly activeChange = new vscode.EventEmitter<SessionPanelRef | undefined>()
  readonly onDidChangeActiveSession = this.activeChange.event
  private generation = 0
  private view: vscode.WebviewView | undefined
  private ready = false
  private incrementalReady = false
  private pending: Promise<void> | undefined
  private queuedRefresh?: string
  private current: SessionSnapshot | undefined
  private currentRef: SessionPanelRef | undefined
  private refreshSeq = 0
  private messageLimit = DEFAULT_SESSION_MESSAGE_LIMIT
  private deferredDirty = {
    sessionStatus: false,
    permissions: false,
    questions: false,
  }
  private state: PanelActionState = {
    disposed: false,
    run: 0,
    pendingSubmitCount: 0,
  }

  constructor(
    private extensionUri: vscode.Uri,
    private mgr: WorkspaceManager,
    private events: EventHub,
    private out: vscode.OutputChannel,
  ) {
    this.bag.push(
      this.events.onDidEvent((item) => {
        void this.handleEvent(item.workspaceId, item.event)
      }),
      this.mgr.onDidChange(() => {
        void this.push(true, "workspace:change")
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!affectsDisplaySettings(event)) {
          return
        }
        void this.push(true, "config:display")
      }),
    )
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist")],
    }
    const messages = view.webview.onDidReceiveMessage((message: WebviewMessage & { generation?: number }) => {
      if (this.view !== view || message?.generation !== this.generation) return
      this.onMessage(message)
    })

    const visibility = view.onDidChangeVisibility(() => {
      if (view.visible && this.ready && this.current) {
        void this.post(this.current, "visibility:restored")
      }
      if (view.visible) void this.flushExplorerFiles()
    })

    view.onDidDispose(() => {
      messages.dispose()
      visibility.dispose()
      if (this.view === view) {
        this.view = undefined
        this.ready = false
        this.generation += 1
      }
    })
    this.render()
  }

  async open(ref: SessionPanelRef, title?: string, files?: ExplorerFilePart[]) {
    const id = panelKey(ref)
    const existing = this.tabs.entries.find(tab => tab.id === id)
    this.tabs.open({ id, ref, title: title || existing?.title || "Session" })
    this.activateTab()
    if (files?.length) {
      await this.insertExplorerFiles(ref, files)
      return
    }
    await this.reveal()
  }

  async openInPlace(ref: SessionPanelRef, title?: string, expectedCurrent?: SessionPanelRef) {
    const expectedId = expectedCurrent ? panelKey(expectedCurrent) : undefined
    if (expectedId && this.tabs.active?.id !== expectedId) return
    const id = panelKey(ref)
    const existing = this.tabs.entries.find(tab => tab.id === id)
    if (!this.tabs.replace({ id, ref, title: title || existing?.title || "Session" }, expectedId)) return
    this.activateTab()
    await this.reveal()
  }

  activeSession() {
    return this.tabs.active?.ref
  }

  recentSession(workspaceId: string) {
    const active = this.activeSession()
    if (active?.workspaceId === workspaceId) return active
    return this.tabs.entries.reverse().find(({ ref }) => ref.workspaceId === workspaceId)?.ref
  }

  async runImagePreviewCommand(action: "copy" | "save") {
    if (this.view?.visible && this.ready) await postToWebview(this.view.webview, { type: "imagePreviewCommand", action })
  }

  async insertExplorerFiles(ref: SessionPanelRef, parts: ExplorerFilePart[]) {
    const tab = this.tabs.active
    if (!tab || !sameRef(ref, tab.ref) || !parts.length) return
    tab.explorerFiles ??= []
    tab.explorerFiles.push(...parts)
    await this.reveal()
    await this.flushExplorerFiles()
  }

  private async reveal() {
    if (this.view?.visible) this.view.show(false)
    else await vscode.commands.executeCommand(`${SESSION_VIEW_ID}.focus`)
  }

  private async flushExplorerFiles() {
    const tab = this.tabs.active
    const view = this.view
    if (!tab?.explorerFiles?.length || tab.postingFiles || !view?.visible || !this.ready || this.current?.status !== "ready") return

    const files = tab.explorerFiles.splice(0)
    tab.postingFiles = true
    let sent = false
    try {
      sent = await view.webview.postMessage({ type: "insertExplorerFiles", parts: files } satisfies HostMessage)
    } finally {
      if (!sent) tab.explorerFiles.unshift(...files)
      tab.postingFiles = false
    }
    if (sent && this.tabs.active === tab && tab.explorerFiles.length) await this.flushExplorerFiles()
  }

  close(ref: SessionPanelRef) {
    this.tabs.close(panelKey(ref))
    this.activateTab()
  }

  closeRemovedWorkspaces(ids: ReadonlySet<string>) {
    for (const tab of this.tabs.entries) {
      if (!ids.has(tab.ref.workspaceId)) this.tabs.close(tab.id)
    }
    this.activateTab()
  }

  has(ref: SessionPanelRef) {
    return this.tabs.entries.some(tab => tab.id === panelKey(ref))
  }

  dispose() {
    this.state.disposed = true
    this.state.run += 1
    vscode.Disposable.from(...this.bag).dispose()
    this.activeChange.dispose()
  }

  private activateTab() {
    const ref = this.tabs.active?.ref
    if (sameRef(ref, this.currentRef)) {
      void this.publishTabs()
      return
    }
    const previous = this.tabs.entries.find(entry => entry.id === panelKey(this.currentRef))
    if (previous) previous.messageLimit = this.messageLimit
    this.currentRef = ref
    this.current = undefined
    this.ready = false
    this.incrementalReady = false
    this.refreshSeq += 1
    this.pending = undefined
    this.queuedRefresh = undefined
    this.deferredDirty = { sessionStatus: false, permissions: false, questions: false }
    this.state.disposed = true
    this.state = { disposed: false, run: 0, pendingSubmitCount: 0 }
    this.messageLimit = this.tabs.active?.messageLimit ?? DEFAULT_SESSION_MESSAGE_LIMIT
    this.activeChange.fire(ref)
    this.render()
  }

  private tabLabels() {
    return this.tabs.entries.map(({ id, title }) => ({ id, title }))
  }

  private render() {
    if (this.view) {
      const active = this.tabs.active
      this.ready = false
      this.refreshSeq += 1
      this.pending = undefined
      this.queuedRefresh = undefined
      this.view.webview.html = sessionPanelHtml(this.view.webview, this.extensionUri, this.currentRef, {
        generation: ++this.generation, tabs: this.tabLabels(), active: active?.id, scrollTop: active?.scrollTop, renderedCount: active?.renderedCount, draft: active?.draft,
      })
    }
  }

  private async publishTabs() {
    if (this.ready && this.view) await postToWebview(this.view.webview, { type: "sidebarSessionTabs", tabs: this.tabLabels() })
  }

  private onMessage(message: WebviewMessage) {
    if (message?.type === "sidebarSessionDraft") {
      const tab = this.tabs.active
      if (tab && Array.isArray(message.draft?.parts) && Array.isArray(message.draft?.images)) tab.draft = message.draft
      return
    }
    if (message?.type === "sidebarSessionScroll" || message?.type === "sidebarSessionTab") {
      const active = this.tabs.active
      if (active && typeof message.scrollTop === "number") {
        this.tabs.setScroll(active.id, message.scrollTop)
        if (Number.isInteger(message.renderedCount) && message.renderedCount > 0) active.renderedCount = Math.min(message.renderedCount, this.messageLimit)
      }
      if (message.type === "sidebarSessionTab") {
        if (message.action === "select") this.tabs.select(message.id)
        if (message.action === "close") this.tabs.close(message.id)
        this.activateTab()
      }
      return
    }
    if (message?.type === "copyText") {
      void vscode.env.clipboard.writeText(message.text)
      return
    }

    if (message?.type === "ready") {
      this.ready = true
      void this.publishTabs()
      void this.push(false, "webview:ready")
      return
    }

    if (message?.type === "refresh") {
      void this.push(true, "webview:refresh")
      return
    }

    if (!this.currentRef) {
      return
    }

    if (message?.type === "submit") {
      void submit(this.actionContext(), message.text, message.parts, message.agent, message.model, message.variant, message.images)
      return
    }

    if (message?.type === "permissionReply") {
      void replyPermission(this.actionContext(), message.requestID, message.reply, message.message)
      return
    }

    if (message?.type === "questionReply") {
      void replyQuestion(this.actionContext(), message.requestID, message.answers)
      return
    }

    if (message?.type === "questionReject") {
      void rejectQuestion(this.actionContext(), message.requestID)
      return
    }

    if (message?.type === "navigateSession") {
      void vscode.commands.executeCommand("opencode-ui.openSessionById", this.currentRef, message.sessionID)
      return
    }

    if (message?.type === "newSession") {
      void vscode.commands.executeCommand("opencode-ui.newSessionAndOpen", this.currentRef)
      return
    }

    if (message?.type === "newSessionInPlace") {
      void vscode.commands.executeCommand("opencode-ui.newSessionInPlace", this.currentRef)
      return
    }

    if (message?.type === "requestSessionPicker") {
      void this.postSessionPicker()
      return
    }

    if (message?.type === "switchSessionInPlace") {
      void vscode.commands.executeCommand("opencode-ui.switchSessionInPlace", this.currentRef, message.sessionID)
      return
    }

    if (message?.type === "sessionPickerAction") {
      const generation = this.generation
      void (async () => {
        await vscode.commands.executeCommand("opencode-ui.sessionPickerAction", this.currentRef, message.sessionID, message.action)
        if (generation === this.generation) await this.postSessionPicker()
      })()
      return
    }

    if (message?.type === "openFile") {
      void openFile(this.currentRef, message.filePath, message.line)
      return
    }

    if (message?.type === "openSessionLink") {
      void handleSessionLink(this.currentRef, message.href)
      return
    }

    if (message?.type === "resolveFileRefs") {
      if (!this.view) {
        return
      }
      void resolveFileRefs(this.view.webview, this.currentRef, message.refs)
      return
    }

    if (message?.type === "searchFiles") {
      if (!this.view) {
        return
      }
      void searchFiles(this.view.webview, this.mgr, this.currentRef.workspaceId, message.requestID, message.query)
      return
    }

    if (message?.type === "openDocs") {
      if (message.target === "providers") {
        void vscode.commands.executeCommand("opencode-ui.openProviderDocs")
      }
      return
    }

    if (message?.type === "providerAuthAction") {
      void providerAuthAction(this.actionContext(), message.providerID)
      return
    }

    if (message?.type === "mcpAction") {
      void runMcpAction(this.actionContext(), message.name, message.action)
      return
    }

    if (message?.type === "composerAction") {
      void runComposerAction(this.actionContext(), message.action, message.model)
      return
    }

    if (message?.type === "updatePanelTheme") {
      void updatePanelTheme(message.theme)
      return
    }

    if (message?.type === "updatePanelColorScheme") {
      void updatePanelColorScheme(message.colorScheme)
      return
    }

    if (message?.type === "messageAction") {
      if (message.action === "undoUserMessage") {
        void runComposerAction(this.actionContext(), "undoSession", undefined, message.messageID)
      } else if (message.action === "forkUserMessage") {
        void vscode.commands.executeCommand("opencode-ui.forkSessionMessage", this.currentRef, message.messageID)
      }
      return
    }

    if (message?.type === "loadEarlierMessages") {
      this.messageLimit += DEFAULT_SESSION_MESSAGE_LIMIT
      void this.push(true, "webview:loadEarlierMessages")
      return
    }

    if (message?.type === "runSlashCommand") {
      void runSlashCommand(this.actionContext(), message.command, message.arguments, message.agent, message.model, message.variant, message.parts)
      return
    }

    if (message?.type === "runShellCommand") {
      void runShellCommand(this.actionContext(), message.command, message.agent, message.model, message.variant)
    }
  }

  private async push(force?: boolean, reason?: string) {
    if (!this.ready || this.state.disposed || !this.currentRef) {
      return
    }

    if (!force && this.current) {
      await this.post(this.current, reason || "push:cached")
      return
    }

    if (this.pending) {
      if (force) this.queuedRefresh = reason || "push:forced"
    } else {
      const pending = this.refresh(reason || (force ? "push:forced" : "push:initial")).finally(() => {
        if (this.pending !== pending) return
        this.pending = undefined
        const queued = this.queuedRefresh
        this.queuedRefresh = undefined
        if (queued) void this.push(true, queued)
      })
      this.pending = pending
    }

    await this.pending
  }

  private async refresh(reason: string) {
    if (!this.currentRef) {
      return
    }

    const ref = this.currentRef
    const seq = ++this.refreshSeq
    this.incrementalReady = false
    this.deferredDirty = { sessionStatus: false, permissions: false, questions: false }

    const build = await buildSessionSnapshot({
      ref,
      mgr: this.mgr,
      log: (message) => {
        this.log(message)
      },
      isSubmitting: () => this.isSubmitting(),
      messageLimit: this.messageLimit,
    })

    if (this.state.disposed || this.refreshSeq !== seq || !sameRef(this.currentRef, ref)) {
      return
    }

    const payload = this.seedDeferredFields(build.snapshot)
    this.current = payload
    const tab = this.tabs.active
    if (tab && payload.session?.title && tab.title !== payload.session.title) {
      tab.title = payload.session.title
      void this.publishTabs()
    }
    await this.post(payload, `${reason}:snapshot`)
    if (this.refreshSeq !== seq) return
    this.incrementalReady = true

    if (!build.deferred || payload.status !== "ready") {
      return
    }

    void build.deferred
      .then(async (deferred) => {
        if (this.state.disposed || this.refreshSeq !== seq || !this.current || this.current.status !== "ready") {
          return
        }

        const deferredPayload = {
          sessionStatus: this.deferredDirty.sessionStatus ? this.current.sessionStatus : deferred.sessionStatus,
          permissions: this.deferredDirty.permissions ? this.current.permissions : deferred.permissions,
          questions: this.deferredDirty.questions ? this.current.questions : deferred.questions,
          mcp: deferred.mcp,
          mcpResources: deferred.mcpResources,
          lsp: deferred.lsp,
          providerAuth: deferred.providerAuth,
          formatter: deferred.formatter,
          commands: deferred.commands,
        }
        this.current = patch({
          ...this.current,
          ...deferredPayload,
        })
        await this.postDeferred(deferredPayload, `${reason}:deferred`)
        this.incrementalReady = true
      })
      .catch(() => {
        // swallow deferred failures
      })
  }

  private async post(payload: SessionSnapshot, reason: string) {
    if (!this.view) {
      return
    }

    await postToWebview(this.view.webview, { type: "snapshot", payload, reason })
    if (sameRef(this.currentRef, payload.sessionRef)) await this.flushExplorerFiles()
  }

  private async postDeferred(payload: Extract<HostMessage, { type: "deferredUpdate" }>["payload"], reason: string) {
    if (!this.view) {
      return
    }

    await postToWebview(this.view.webview, { type: "deferredUpdate", payload, reason })
  }

  private async postSubmitting(value: boolean) {
    if (!this.view) {
      return
    }

    await postToWebview(this.view.webview, { type: "submitting", value })
  }

  private async postEvent(message: Extract<HostMessage, { type: "sessionEvent" }>) {
    if (!this.view) {
      return
    }

    await postToWebview(this.view.webview, message)
  }

  private async handleEvent(workspaceId: string, event: SessionEvent) {
    if (event.type === "session.deleted" || event.type === "session.updated") {
      const info = (event.properties as { info: { id: string; title: string; time?: { archived?: number } } }).info
      const tab = this.tabs.entries.find(item => item.ref.workspaceId === workspaceId && item.ref.sessionId === info.id)
      if (tab && (event.type === "session.deleted" || info.time?.archived)) this.close(tab.ref)
      else if (tab && info.title && info.title !== tab.title) {
        tab.title = info.title
        void this.publishTabs()
      }
    }
    if (this.state.disposed || !this.ready || !this.currentRef) {
      return
    }

    if (workspaceId !== this.currentRef.workspaceId) {
      return
    }

    this.markDeferredDirty(event)

    if (this.current && needsRefresh(event, this.current)) {
      await this.push(true, `event:${event.type}:refresh`)
      return
    }

    if (!this.current || this.current.status !== "ready") {
      return
    }

    const next = reduce(this.current, event)
    if (!next) {
      return
    }

    this.current = patch(next)
    if (this.incrementalReady && canPostIncrementalSessionEvent(event)) {
      await this.postEvent({ type: "sessionEvent", event })
      return
    }

    await this.post(this.current, `event:${event.type}:snapshot`)
  }

  private seedDeferredFields(snapshot: SessionSnapshot) {
    if (!this.current || this.current.status !== "ready" || snapshot.status !== "ready") {
      return snapshot
    }

    return patch({
      ...snapshot,
      sessionStatus: this.current.sessionStatus,
      permissions: this.current.permissions,
      questions: this.current.questions,
      mcp: this.current.mcp,
      mcpResources: this.current.mcpResources,
      lsp: this.current.lsp,
      providerAuth: this.current.providerAuth,
      formatter: this.current.formatter,
      commands: this.current.commands,
    })
  }

  private markDeferredDirty(event: SessionEvent) {
    if (event.type === "session.status") {
      this.deferredDirty.sessionStatus = true
      return
    }
    if (event.type === "permission.asked" || event.type === "permission.replied") {
      this.deferredDirty.permissions = true
      return
    }
    if (event.type === "question.asked" || event.type === "question.replied" || event.type === "question.rejected") {
      this.deferredDirty.questions = true
    }
  }

  private isSubmitting() {
    return this.state.pendingSubmitCount > 0
  }

  private async postSessionPicker() {
    if (!this.currentRef || !this.view) {
      return
    }
    const generation = this.generation
    const payload = await vscode.commands.executeCommand<Extract<HostMessage, { type: "sessionPicker" }>["payload"] | undefined>(
      "opencode-ui.getSessionPickerPayload",
      this.currentRef,
      this.current?.relatedSessionIds ?? [this.currentRef.sessionId],
    )
    if (payload && this.view && generation === this.generation) {
      await postToWebview(this.view.webview, { type: "sessionPicker", payload })
    }
  }

  private actionContext() {
    const ref = this.currentRef!
    const view = this.view!
    const generation = this.generation
    const active = () => this.generation === generation && !this.state.disposed
    return {
      ref,
      mgr: this.mgr,
      panel: { webview: { postMessage: (message: unknown) => active() ? view.webview.postMessage(message) : Promise.resolve(false) } } as vscode.WebviewPanel,
      state: this.state,
      log: (message: string) => {
        this.log(message)
      },
      push: (force?: boolean) => active() ? this.push(force, force ? "action:forced" : "action") : Promise.resolve(),
      syncSubmitting: async () => {
        if (!active() || !this.current) {
          return
        }
        this.current = patch({
          ...this.current,
          submitting: this.isSubmitting(),
        })
        await this.postSubmitting(this.current.submitting)
      },
    }
  }

  private log(message: string) {
    this.out.appendLine(`[session-view] ${message}`)
  }
}

function sameRef(a?: SessionPanelRef, b?: SessionPanelRef) {
  return a?.workspaceId === b?.workspaceId && a?.sessionId === b?.sessionId
}

function canPostIncrementalSessionEvent(event: SessionEvent) {
  return event.type === "session.diff"
    || event.type === "session.status"
    || event.type === "todo.updated"
    || event.type === "session.created"
    || event.type === "session.updated"
    || event.type === "session.deleted"
    || event.type === "message.updated"
    || event.type === "message.removed"
    || event.type === "message.part.updated"
    || event.type === "message.part.removed"
    || event.type === "message.part.delta"
    || event.type === "permission.asked"
    || event.type === "permission.replied"
    || event.type === "question.asked"
    || event.type === "question.replied"
    || event.type === "question.rejected"
}
