const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { isBuiltin } = require("node:module")
const { runInNewContext } = require("node:vm")
const manifest = require("../package.json")

async function main() {
  const registrations = new Map()
  const calls = []
  const noop = () => {}
  const disposable = { dispose: noop }
  const event = () => disposable
  class EventEmitter {
    event = event
    fire = noop
    dispose = noop
  }
  const api = {
    EventEmitter,
    Disposable: { from: () => disposable },
    TreeItem: class {},
    UIKind: { 1: "Desktop" },
    StatusBarAlignment: { Left: 1 },
    env: { uiKind: 1 },
    workspace: {
      workspaceFolders: [],
      onDidChangeConfiguration: event,
      onDidChangeWorkspaceFolders: event,
      getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    },
    window: {
      createOutputChannel: () => ({ ...disposable, appendLine: noop }),
      createStatusBarItem: () => ({ ...disposable, show: noop }),
      onDidChangeActiveTextEditor: event,
      createTreeView: () => ({ ...disposable, onDidChangeSelection: event, onDidChangeVisibility: event }),
      registerWebviewViewProvider: event,
      registerWebviewPanelSerializer: event,
    },
    commands: {
      registerCommand: (id, callback) => { registrations.set(id, callback); return disposable },
      executeCommand: async (...args) => { calls.push(args) },
    },
  }
  const bundle = process.argv[2] === "-" ? 0 : process.argv[2] ?? manifest.main
  const mod = { exports: {} }
  runInNewContext(readFileSync(bundle, "utf8"), {
    require: id => {
      if (id === "vscode") return api
      assert.ok(isBuiltin(id), `Extension bundle must not require unpackaged module '${id}'`)
      return require(id)
    },
    module: mod, exports: mod.exports, process, console,
    fetch, Headers, Request, Response, URL, AbortController, TextEncoder, TextDecoder, setTimeout, clearTimeout, Buffer,
  }, { filename: manifest.main })

  const id = `${manifest.publisher}.${manifest.name}`
  await mod.exports.activate({ subscriptions: [], extensionUri: {}, workspaceState: {}, extension: { id } })
  const command = "opencode-ui.openExtensionSettings"
  assert.ok(manifest.contributes.commands.some(entry => entry.command === command))
  assert.ok(registrations.has("opencode-ui.openSettings"))
  assert.ok(registrations.has(command))
  await registrations.get(command)()
  assert.deepEqual(calls, [["workbench.action.openSettings", `@ext:${id}`]])
  await mod.exports.deactivate()
  console.log("Settings commands registered; extension settings opened with the correct filter.")
}

main().catch(error => { console.error(error); process.exitCode = 1 })
