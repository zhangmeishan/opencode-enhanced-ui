import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test, type TestContext } from "node:test"
import { runInNewContext } from "node:vm"
import * as vscode from "vscode"
import { openOpenCodeSettings } from "../core/open-code-settings"
import type { WorkspaceManager } from "../core/workspace"

class WebviewElement {
  children: WebviewElement[] = []
  textContent = ""
  className = ""
  placeholder = ""
  type = ""
  disabled = false
  hidden = false
  onclick?: () => void
  dataset: Record<string, string> = {}
  events = new Map<string, () => void>()
  private selectedValue?: string

  get options() { return this.children }
  get value() { return this.selectedValue ?? this.options[0]?.value ?? "" }
  set value(value: string) { this.selectedValue = value }
  set innerHTML(_value: string) { this.children = []; this.selectedValue = undefined }

  append(...children: WebviewElement[]) { this.children.push(...children) }
  addEventListener(event: string, callback: () => void) { this.events.set(event, callback) }
}

function mount(elements: Map<string, WebviewElement>, html: string) {
  for (const [tag] of html.matchAll(/<[a-z][^>]*\bid="[^"]+"[^>]*>/gi)) {
    const id = tag.match(/\bid="([^"]+)"/)?.[1]
    if (!id) continue
    const element = new WebviewElement()
    element.hidden = /\shidden(?=[\s>])/.test(tag.replace(/\bid="[^"]+"/, ""))
    elements.set(id, element)
  }
  for (const [, id, inner] of html.matchAll(/<select\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const select = elements.get(id)
    assert.ok(select, `select ${id} should exist`)
    for (const [, value] of inner.matchAll(/<option\b[^>]*\bvalue="([^"]*)"/g)) {
      const option = new WebviewElement()
      option.value = value
      select.append(option)
    }
  }
}

type SentMessage = Record<string, unknown>

function workspaceConfig() {
  return {
    model: "custom/one",
    default_agent: "build",
    plugin: ["workspace-plugin"],
    agent: { build: { model: "custom/one", variant: "high", description: "Keep me" } },
    provider: { custom: { name: "Workspace provider", options: { baseURL: "https://example.test/v1" }, models: {
      one: { name: "Workspace model", limit: { context: 128000, output: 8192 }, variants: { high: {} }, options: { variant: "high" } },
      two: { id: "vendor/second-model", name: "Second model" },
    } } },
  }
}

function globalConfig() {
  return {
    model: "global/other",
    default_agent: "plan",
    small_model: "custom/one",
    plugin: ["global-plugin"],
    provider: {
      custom: { name: "Global provider", models: { one: { name: "Global model" } } },
      global: { name: "Global provider", models: { other: { variants: { low: {} } } } },
    },
  }
}

async function setup(t: TestContext) {
  const elements = new Map<string, WebviewElement>()
  const sent: SentMessage[] = []
  const updates: Array<{ scope: string; config: Record<string, unknown> }> = []
  let receive: ((message: SentMessage) => Promise<void>) | undefined
  let onMessage: ((event: { data: unknown }) => void) | undefined
  let pending: Promise<void> | undefined
  const settle = async () => {
    while (pending) {
      const current = pending
      pending = undefined
      await current
    }
  }
  const dir = await mkdtemp(path.join(tmpdir(), "settings-scope-"))
  const configHome = path.join(dir, "global")
  const configDir = path.join(configHome, "opencode")
  const workspace = path.join(dir, "opencode.jsonc")
  const global = path.join(configDir, "opencode.jsonc")
  const olderGlobal = path.join(configDir, "config.json")
  const previousHome = process.env.XDG_CONFIG_HOME
  const originalWarning = vscode.window.showWarningMessage
  const confirmations: string[] = []
  let confirm = false
  t.after(async () => {
    if (previousHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousHome
    vscode.window.showWarningMessage = originalWarning
    await rm(dir, { recursive: true, force: true })
  })
  process.env.XDG_CONFIG_HOME = configHome
  vscode.window.showWarningMessage = (async (message: string) => {
    confirmations.push(message)
    return confirm ? "删除" : undefined
  }) as typeof vscode.window.showWarningMessage
  await mkdir(configDir, { recursive: true })
  await writeFile(workspace, `// workspace comment\n${JSON.stringify(workspaceConfig(), null, 2)}\n`)
  await writeFile(global, `// global comment\n${JSON.stringify(globalConfig(), null, 2)}\n`)
  await writeFile(olderGlobal, JSON.stringify({ provider: { custom: { models: { one: { name: "Older model" } } } } }))

  const runtime: Record<string, unknown> = {
    workspaceId: "workspace",
    dir,
    name: "Workspace",
    state: "ready",
    sdk: {
      global: { config: {
        get: async () => ({ data: globalConfig() }),
        update: async ({ config }: { config: Record<string, unknown> }) => { updates.push({ scope: "global", config }); return { data: config } },
      } },
      config: {
        get: async () => ({ data: { ...globalConfig(), ...workspaceConfig() } }),
        update: async ({ config }: { config: Record<string, unknown> }) => { updates.push({ scope: "workspace", config }); return { data: config } },
        providers: async () => ({ data: { providers: [{ id: "global", models: { other: { id: "other" } } }, { id: "custom", models: { one: { id: "one" }, two: { id: "vendor/second-model" } } }], default: { custom: "one" } } }),
      },
      provider: { auth: async () => ({ data: {} }) },
      app: { agents: async () => ({ data: [
        { name: "build", model: { providerID: "custom", modelID: "one" } },
        { name: "plan" },
      ] }) },
    },
  }

  const mgr = {
    list: () => [runtime],
    get: () => runtime,
    restart: async () => undefined,
  } as unknown as WorkspaceManager

  const originalCreate = vscode.window.createWebviewPanel
  vscode.window.createWebviewPanel = () => ({
    webview: {
      onDidReceiveMessage: (callback: (message: SentMessage) => Promise<void>) => { receive = callback; return { dispose() {} } },
      postMessage: (message: unknown) => { onMessage?.({ data: message }); return Promise.resolve(true) },
      set html(html: string) {
        mount(elements, html)
        const script = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)?.[1]
        assert.ok(script, "settings html should contain a script")
        runInNewContext(script, {
          acquireVsCodeApi: () => ({ postMessage: (message: SentMessage) => { sent.push(message); pending = receive?.(message) } }),
          document: {
            getElementById: (id: string) => elements.get(id),
            createElement: () => new WebviewElement(),
          },
          window: { addEventListener: (_event: string, callback: (event: { data: unknown }) => void) => { onMessage = callback } },
        })
      },
      get html() { return "" },
    },
  }) as unknown as vscode.WebviewPanel

  try {
    await openOpenCodeSettings(mgr)
    await settle()
  } finally {
    vscode.window.createWebviewPanel = originalCreate
  }

  return { elements, sent, updates, settle, workspace, global, olderGlobal, confirmations, allowDeletion: () => { confirm = true }, dispatch: (message: SentMessage) => receive?.(message) }
}

function element(elements: Map<string, WebviewElement>, id: string) {
  const found = elements.get(id)
  assert.ok(found, `element ${id} should exist`)
  return found
}

test("defaults to the global scope and loads the global configuration", async (t) => {
  const { elements } = await setup(t)

  for (const id of ["modelScope", "providerScope", "agentDefaultScope", "agentScope", "pluginScope", "jsonScope"]) {
    assert.deepEqual(element(elements, id).options.map(option => option.value), ["global", "workspace"], id)
    assert.equal(element(elements, id).value, "global", id)
  }
  assert.equal(JSON.parse(element(elements, "config").textContent).model, "global/other")
  assert.equal(element(elements, "provider").value, "global")
  assert.equal(element(elements, "model").value, "other")
  assert.equal(element(elements, "modelVariant").value, "low")
  assert.equal(element(elements, "pane-model").hidden, false)
  assert.equal(element(elements, "pane-providers").hidden, true)
  assert.equal(element(elements, "pane-plugins").hidden, true)
})

test("switching scope reloads models and tabs reveal one pane at a time", async (t) => {
  const { elements } = await setup(t)

  const scope = element(elements, "modelScope")
  scope.value = "workspace"
  scope.events.get("change")?.()
  assert.equal(element(elements, "provider").value, "custom")
  assert.equal(element(elements, "model").value, "one")
  assert.equal(element(elements, "modelVariant").value, "high")

  element(elements, "tab-providers").onclick?.()
  assert.equal(element(elements, "pane-model").hidden, true)
  assert.equal(element(elements, "pane-providers").hidden, false)
  assert.equal(element(elements, "pane-agents").hidden, true)

  element(elements, "tab-plugins").onclick?.()
  assert.equal(element(elements, "pane-providers").hidden, true)
  assert.equal(element(elements, "pane-plugins").hidden, false)
})

test("keeps provider and model forms collapsed until requested", async (t) => {
  const { elements } = await setup(t)

  element(elements, "tab-providers").onclick?.()
  assert.equal(element(elements, "providerForm").hidden, true)
  assert.equal(element(elements, "modelForm").hidden, true)

  element(elements, "newProvider").onclick?.()
  assert.equal(element(elements, "providerForm").hidden, false)
  element(elements, "cancelProvider").onclick?.()
  assert.equal(element(elements, "providerForm").hidden, true)
})

test("installs plugins into the global configuration by default", async (t) => {
  const { elements, sent, updates, settle } = await setup(t)

  assert.equal(element(elements, "pluginScope").value, "global")
  element(elements, "installPlugins").onclick?.()

  await settle()

  const request = sent.find((message) => message.type === "installPlugins")
  assert.ok(request)
  assert.equal(request.scope, "global")

  const saved = updates.find((update) => update.scope === "global")
  assert.ok(saved)
  assert.deepEqual(saved.config.plugin, ["global-plugin"])
})

test("retains existing plugin options, including secrets, when adding a new plugin", async (t) => {
  const { elements, global, updates, dispatch, settle } = await setup(t)
  const configured = ["fixture-addon", { enabled: true, token: "fixture-value" }]
  await writeFile(global, JSON.stringify({ ...globalConfig(), plugin: [configured] }))
  await dispatch({ type: "ready" })
  element(elements, "pluginInput").value = "new-addon"
  element(elements, "addPlugin").onclick?.()
  element(elements, "installPlugins").onclick?.()
  await settle()
  assert.deepEqual(updates.at(-1)?.config.plugin, [configured, "new-addon"])
})

test("does not reset the chosen model when updating the per-agent variant options", async (t) => {
  const { elements } = await setup(t)
  const model = element(elements, "agentModel")
  model.value = "global/other"
  model.events.get("change")?.()
  assert.equal(model.value, "global/other")
  assert.ok(element(elements, "agentVariant").options.some(option => option.value === "low"))
})

test("clears the global small model without leaving the old value in the configuration file", async (t) => {
  const { elements, global, settle } = await setup(t)
  element(elements, "smallModel").value = ""
  element(elements, "saveSmallModel").onclick?.()
  await settle()
  assert.doesNotMatch(await readFile(global, "utf8"), /small_model/)
  assert.match(await readFile(global, "utf8"), /global comment/)
})

test("workspace JSON and plugin saves exclude inherited global settings", async (t) => {
  const { elements, workspace, global, updates, settle } = await setup(t)
  const globalBefore = await readFile(global, "utf8")
  const jsonScope = element(elements, "jsonScope")
  jsonScope.value = "workspace"
  jsonScope.events.get("change")?.()
  const snapshot = JSON.parse(element(elements, "config").textContent)
  assert.equal(snapshot.model, "custom/one")
  assert.equal(snapshot.small_model, undefined, "small_model is defined only globally")

  const pluginScope = element(elements, "pluginScope")
  pluginScope.value = "workspace"
  pluginScope.events.get("change")?.()
  element(elements, "pluginInput").value = "project-addon"
  element(elements, "addPlugin").onclick?.()
  element(elements, "installPlugins").onclick?.()
  await settle()
  const saved = await readFile(workspace, "utf8")
  assert.match(saved, /workspace comment/)
  assert.deepEqual(JSON.parse(saved.slice(saved.indexOf("{"))).plugin, ["workspace-plugin", "project-addon"])
  assert.doesNotMatch(saved, /small_model|global-plugin/)
  assert.equal(await readFile(global, "utf8"), globalBefore)
  assert.equal(updates.length, 0)
})

test("deletes only definitions and references in the confirmed scope, preserving JSONC and other layers", async (t) => {
  const { elements, global, olderGlobal, workspace, updates, confirmations, allowDeletion, dispatch, settle } = await setup(t)
  const pick = (list: string, id: string) => {
    const row = element(elements, list).children.find(item => item.children[1]?.textContent.split(" · ")[0] === id)
    assert.ok(row, `expected ${id} in ${list}`)
    row.onclick?.()
  }
  const originalGlobal = await readFile(global, "utf8")
  const originalWorkspace = await readFile(workspace, "utf8")
  element(elements, "tab-providers").onclick?.()
  pick("providerList", "custom")
  pick("editModels", "two")
  assert.equal(element(elements, "deleteModel").hidden, true, "workspace-only model cannot be deleted in global scope")
  pick("editModels", "one")
  assert.equal(element(elements, "deleteModel").hidden, false)
  element(elements, "deleteModel").onclick?.()
  await settle()
  assert.match(confirmations.at(-1) ?? "", /全局.*custom\/one/)
  assert.equal(await readFile(global, "utf8"), originalGlobal)

  allowDeletion()
  element(elements, "deleteModel").onclick?.()
  await settle()
  const savedGlobal = await readFile(global, "utf8")
  assert.match(savedGlobal, /global comment/)
  assert.doesNotMatch(savedGlobal, /small_model|"one"/)
  assert.doesNotMatch(await readFile(olderGlobal, "utf8"), /"one"/)
  assert.equal(await readFile(workspace, "utf8"), originalWorkspace)
  pick("editModels", "one") // still defined locally; only the global definition was removed
  assert.equal(element(elements, "deleteModel").hidden, true)

  element(elements, "deleteProvider").onclick?.()
  await settle()
  const withoutGlobalProvider = await readFile(global, "utf8")
  assert.doesNotMatch(withoutGlobalProvider, /"custom"/)
  assert.equal(await readFile(workspace, "utf8"), originalWorkspace)

  const scope = element(elements, "providerScope")
  scope.value = "workspace"
  scope.events.get("change")?.()
  pick("providerList", "global")
  assert.equal(element(elements, "deleteProvider").hidden, true)
  await dispatch({ type: "deleteProvider", scope: "workspace", providerID: "global" })
  assert.equal(await readFile(workspace, "utf8"), originalWorkspace)
  pick("providerList", "custom")
  pick("editModels", "two")
  assert.equal(element(elements, "deleteModel").hidden, false, "deletion uses the config key rather than the API model ID")
  element(elements, "deleteModel").onclick?.()
  await settle()
  assert.doesNotMatch(await readFile(workspace, "utf8"), /"two"/)
  assert.ok(!element(elements, "editModels").children.some(item => item.children[1]?.textContent.split(" · ")[0] === "two"), "stale catalog must not re-add a deleted model")
  assert.equal(element(elements, "deleteProvider").hidden, false)
  element(elements, "deleteProvider").onclick?.()
  await settle()
  const savedWorkspace = await readFile(workspace, "utf8")
  assert.match(confirmations.at(-1) ?? "", /当前工作区.*custom/)
  assert.match(savedWorkspace, /workspace comment/)
  assert.deepEqual(JSON.parse(savedWorkspace.slice(savedWorkspace.indexOf("{"))), {
    default_agent: "build", plugin: ["workspace-plugin"], agent: { build: { description: "Keep me" } }, provider: {},
  })
  assert.equal(await readFile(global, "utf8"), withoutGlobalProvider)
  assert.equal(updates.length, 0, "deletion must not send deep merge PATCH requests")
  assert.ok(!element(elements, "providerList").children.some(item => item.children[1]?.textContent.startsWith("custom ·")), "stale server catalog must not re-add a deleted provider")
})
