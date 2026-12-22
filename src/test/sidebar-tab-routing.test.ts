import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import * as vscode from "vscode"
import { commands } from "../core/commands"
import { SessionPanelSerializer } from "../panel/serializer"
import { filePreviewByteLimit, previewFileContent } from "../sidebar/file-preview-content"
import { SessionViewProvider } from "../sidebar/session-view-provider"
import { SidebarTabs } from "../sidebar/sidebar-tabs"

test("Open Session by ID opens a sidebar tab even with a legacy editor-column argument", async () => {
  const registered = new Map<string, (...args: unknown[]) => unknown>()
  const original = vscode.commands.registerCommand
  const originalPick = vscode.window.showQuickPick
  const workspace = { workspaceId: "file:///workspace", dir: "/workspace", name: "Workspace" }
  const found = { id: "session-1", title: "Example" }
  const opened: unknown[] = []
  try {
    vscode.commands.registerCommand = (id, callback) => {
      registered.set(id, callback)
      return { dispose() {} }
    }
    const runtime = { ...workspace, state: "ready", sdk: { session: { get: async () => ({ data: found }) } } }
    vscode.window.showQuickPick = (async (items: readonly unknown[] | Thenable<readonly unknown[]>) => (await items)[0]) as typeof vscode.window.showQuickPick
    const args = [
      { subscriptions: [] },
      { get: () => runtime, list: () => [runtime] },
      { list: () => [found] }, {}, {}, {}, {},
      { open: async (...input: unknown[]) => { opened.push(input) } },
    ]
    commands(...(args as unknown as Parameters<typeof commands>))
    await registered.get("opencode-ui.openSessionById")!(workspace, found.id, vscode.ViewColumn.Beside)
    await registered.get("opencode-ui.openSession")!()
    const expected = [{ workspaceId: workspace.workspaceId, dir: workspace.dir, sessionId: found.id }, found.title]
    assert.deepEqual(opened, [expected, expected])
  } finally {
    vscode.commands.registerCommand = original
    vscode.window.showQuickPick = originalPick
  }
})

test("in-place session commands replace the active sidebar tab instead of opening a second tab", async () => {
  const registered = new Map<string, (...args: unknown[]) => unknown>()
  const originalRegister = vscode.commands.registerCommand
  const ref = { workspaceId: "file:///workspace", dir: "/workspace", sessionId: "session-1" }
  const session = { id: "session-2", title: "Second session" }
  const calls: unknown[][] = []
  const runtime = {
    ...ref,
    name: "Workspace",
    state: "ready",
    sdk: { session: { get: async () => ({ data: session }), messages: async () => ({ data: [] }) } },
  }
  try {
    vscode.commands.registerCommand = (id, callback) => {
      registered.set(id, callback)
      return { dispose() {} }
    }
    const args = [
      { subscriptions: [] },
      { get: () => runtime, list: () => [runtime] },
      { create: async () => session, refresh: async () => [], list: () => [] }, {}, {}, {}, {},
      { open: async (...input: unknown[]) => calls.push(["open", ...input]), openInPlace: async (...input: unknown[]) => calls.push(["openInPlace", ...input]), has: () => false },
    ]
    commands(...(args as unknown as Parameters<typeof commands>))

    await registered.get("opencode-ui.newSessionInPlace")!(ref)
    await registered.get("opencode-ui.switchSessionInPlace")!(ref, session.id)

    assert.deepEqual(calls.map(([command]) => command), ["openInPlace", "openInPlace"])
    assert.deepEqual(calls[0], ["openInPlace", { ...ref, sessionId: session.id }, session.title, ref])
    assert.deepEqual(calls[1], ["openInPlace", { ...ref, sessionId: session.id }, session.title, ref])
  } finally {
    vscode.commands.registerCommand = originalRegister
  }
})

test("an in-place switch cannot replace a different tab selected while session details were loading", async () => {
  const disposable = () => ({ dispose() {} })
  const args = [vscode.Uri.file("/extension"), { onDidChange: disposable }, { onDidEvent: disposable }, { appendLine() {} }]
  const sidebar = new SessionViewProvider(...(args as unknown as ConstructorParameters<typeof SessionViewProvider>))
  try {
    const origin = { workspaceId: "file:///workspace", dir: "/workspace", sessionId: "first" }
    const other = { ...origin, sessionId: "other" }
    const target = { ...origin, sessionId: "target" }
    await sidebar.open(origin)
    await sidebar.open(other)
    await sidebar.openInPlace(target, "Target", origin)

    assert.deepEqual(sidebar.activeSession(), other)
    assert.equal(sidebar.has(origin), true)
    assert.equal(sidebar.has(target), false)
  } finally {
    sidebar.dispose()
  }
})

test("restoring a legacy editor tab closes it and opens its session in the sidebar", async () => {
  const workspaceFolders = vscode.workspace.workspaceFolders
  const uri = vscode.Uri.file("/workspace")
  const calls: unknown[] = []
  const serializer = new SessionPanelSerializer({
    open: async (ref: unknown) => { calls.push(ref) },
  })
  const workspace = vscode.workspace as { workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined }
  try {
    workspace.workspaceFolders = [{ uri, name: "Workspace", index: 0 }]
    const panel = { dispose: () => { calls.push("closed") } } as vscode.WebviewPanel
    await serializer.deserializeWebviewPanel(panel, { dir: uri.fsPath, sessionId: "session-1" })
    assert.deepEqual(calls, ["closed", { workspaceId: uri.toString(), dir: uri.fsPath, sessionId: "session-1" }])
    await serializer.deserializeWebviewPanel(panel, { workspaceId: "vscode-remote://ssh-remote+other/workspace", dir: uri.fsPath, sessionId: "session-2" })
    assert.equal(calls.length, 3, "an unrelated workspace's tab is closed without opening its session")
  } finally {
    workspace.workspaceFolders = workspaceFolders
  }
})

test("Ask About Selected Files seeds the selected sidebar session without opening another session", async () => {
  const registered = new Map<string, (...args: unknown[]) => unknown>()
  const original = vscode.commands.registerCommand
  const folder = { uri: vscode.Uri.file("/workspace") }
  const ref = { workspaceId: folder.uri.toString(), dir: folder.uri.fsPath, sessionId: "selected-sidebar-session" }
  const calls: unknown[] = []
  const workspace = vscode.workspace
  const originalFolder = workspace.getWorkspaceFolder
  try {
    vscode.commands.registerCommand = (id, callback) => {
      registered.set(id, callback)
      return { dispose() {} }
    }
    workspace.getWorkspaceFolder = () => folder as vscode.WorkspaceFolder
    const args = [
      { subscriptions: [] },
      { get: () => ({ ...ref, state: "ready", sdk: {} }) },
      { create: () => assert.fail("must not create a session") },
      {},
      { getOrProbe: async () => undefined }, {}, {},
      { activeSession: () => ref, insertExplorerFiles: async (...input: unknown[]) => { calls.push(input) } },
    ]
    commands(...(args as unknown as Parameters<typeof commands>))
    await registered.get("opencode-ui.askExplorerFiles")!(vscode.Uri.file("/workspace/src/app.ts"))
    assert.deepEqual(calls, [[ref, [{ type: "file", kind: "file", path: "src/app.ts", selection: undefined, source: { value: "@src/app.ts", start: 0, end: 11 } }]]])
  } finally {
    vscode.commands.registerCommand = original
    workspace.getWorkspaceFolder = originalFolder
  }
})

test("switching and reopening tabs preserves each workspace-scoped position", () => {
  const tabs = new SidebarTabs<{ id: string; title: string }>()
  tabs.open({ id: "a/session", title: "Shared title" })
  tabs.setScroll("a/session", 125)
  tabs.open({ id: "b/session", title: "Shared title" })
  tabs.setScroll("b/session", 420)
  tabs.replace({ id: "c/session", title: "In-place" })
  assert.deepEqual(tabs.entries.map(entry => entry.id), ["a/session", "c/session"])
  assert.equal(tabs.active?.id, "c/session")
  tabs.close("c/session")
  tabs.select("a/session")
  tabs.open({ id: "a/session", title: "Shared title" })
  tabs.setScroll("a/session", 125)
  tabs.open({ id: "b/session", title: "Shared title" })
  tabs.setScroll("b/session", 420)
  tabs.open({ id: "a/session", title: "Renamed" })
  assert.equal(tabs.active?.id, "a/session")
  assert.deepEqual(tabs.entries.map(entry => [entry.id, entry.scrollTop]), [["a/session", 125], ["b/session", 420]])
  tabs.close("a/session")
  assert.equal(tabs.active?.scrollTop, 420)
  tabs.open({ id: "a/session", title: "Renamed" })
  assert.equal(tabs.active?.scrollTop, undefined)
})

test("Explorer file shortcuts use native commands without taking over text inputs", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8"))
  for (const [command, key] of [["filesExplorer.copy", "c"], ["filesExplorer.paste", "v"]]) {
    const shortcut = manifest.contributes.keybindings.find((item: { command: string }) => item.command === command)
    assert.ok(shortcut)
    assert.equal(shortcut.key, `ctrl+${key}`)
    assert.equal(shortcut.mac, `cmd+${key}`)
    assert.match(shortcut.when, /filesExplorerFocus.*!inputFocus/)
  }
})

test("FilePreview separates static documents from text and rejects oversized or binary data", () => {
  const encode = (text: string) => new TextEncoder().encode(text)
  assert.deepEqual(previewFileContent("note.md", encode("# Title")), { kind: "markdown", text: "# Title" })
  assert.deepEqual(previewFileContent("report.HTML", encode("<h1>Title</h1>")), { kind: "html", text: "<h1>Title</h1>" })
  assert.deepEqual(previewFileContent("paper.pdf", encode("%PDF-1.4")), { kind: "pdf", base64: "JVBERi0xLjQ=" })
  assert.equal(previewFileContent("raw.txt", Uint8Array.of(0, 255)).kind, "notice")
  assert.equal(previewFileContent("big.txt", new Uint8Array(filePreviewByteLimit("big.txt") + 1)).kind, "notice")
})
