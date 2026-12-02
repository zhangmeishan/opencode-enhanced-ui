import assert from "node:assert/strict"
import { test } from "node:test"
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
    provider: { custom: { name: "Workspace provider", options: { baseURL: "https://example.test/v1" }, models: {
      one: { name: "Workspace model", limit: { context: 128000, output: 8192 }, variants: { high: {} }, options: { variant: "high" } },
      two: { name: "Second model" },
    } } },
  }
}

function globalConfig() {
  return {
    model: "global/other",
    default_agent: "plan",
    plugin: ["global-plugin"],
    provider: {
      custom: { name: "Global provider", models: { one: { name: "Global model" } } },
      global: { name: "Global provider", models: { other: { variants: { low: {} } } } },
    },
  }
}

async function setup() {
  const elements = new Map<string, WebviewElement>()
  const sent: SentMessage[] = []
  const updates: Array<{ scope: string; config: Record<string, unknown> }> = []
  let receive: ((message: SentMessage) => Promise<void>) | undefined
  let onMessage: ((event: { data: unknown }) => void) | undefined
  let pending: Promise<void> | undefined

  const runtime: Record<string, unknown> = {
    workspaceId: "workspace",
    dir: "/workspace",
    name: "Workspace",
    state: "ready",
    sdk: {
      global: { config: {
        get: async () => ({ data: globalConfig() }),
        update: async ({ config }: { config: Record<string, unknown> }) => { updates.push({ scope: "global", config }); return { data: config } },
      } },
      config: {
        get: async () => ({ data: workspaceConfig() }),
        update: async ({ config }: { config: Record<string, unknown> }) => { updates.push({ scope: "workspace", config }); return { data: config } },
        providers: async () => ({ data: { providers: [], default: {} } }),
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
    while (pending) {
      const current = pending
      pending = undefined
      await current
    }
  } finally {
    vscode.window.createWebviewPanel = originalCreate
  }

  return { elements, sent, updates }
}

function element(elements: Map<string, WebviewElement>, id: string) {
  const found = elements.get(id)
  assert.ok(found, `element ${id} should exist`)
  return found
}

test("defaults to the global scope and loads the global configuration", async () => {
  const { elements } = await setup()

  assert.equal(element(elements, "modelScope").value, "global")
  assert.equal(element(elements, "provider").value, "global")
  assert.equal(element(elements, "model").value, "other")
  assert.equal(element(elements, "modelVariant").value, "low")
  assert.equal(element(elements, "pane-model").hidden, false)
  assert.equal(element(elements, "pane-providers").hidden, true)
  assert.equal(element(elements, "pane-plugins").hidden, true)
})

test("switching scope reloads models and tabs reveal one pane at a time", async () => {
  const { elements } = await setup()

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

test("keeps provider and model forms collapsed until requested", async () => {
  const { elements } = await setup()

  element(elements, "tab-providers").onclick?.()
  assert.equal(element(elements, "providerForm").hidden, true)
  assert.equal(element(elements, "modelForm").hidden, true)

  element(elements, "newProvider").onclick?.()
  assert.equal(element(elements, "providerForm").hidden, false)
  element(elements, "cancelProvider").onclick?.()
  assert.equal(element(elements, "providerForm").hidden, true)
})

test("installs plugins into the global configuration by default", async () => {
  const { elements, sent, updates } = await setup()

  assert.equal(element(elements, "pluginScope").value, "global")
  element(elements, "installPlugins").onclick?.()

  await new Promise((resolve) => setTimeout(resolve, 0))

  const request = sent.find((message) => message.type === "installPlugins")
  assert.ok(request)
  assert.equal(request.scope, "global")

  const saved = updates.find((update) => update.scope === "global")
  assert.ok(saved)
  assert.deepEqual(saved.config.plugin, ["global-plugin"])
})
