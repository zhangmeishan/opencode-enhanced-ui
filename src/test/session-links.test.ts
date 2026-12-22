import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "node:test"
import * as vscode from "vscode"
import { openSessionLink } from "../panel/provider/session-links"

const workspace = { workspaceId: "file:///workspace", dir: "/workspace" }

test("web links, including signed download URLs, are handed to the browser unchanged", async (t) => {
  const calls: string[] = []
  const original = vscode.env.openExternal
  t.after(() => { vscode.env.openExternal = original })
  vscode.env.openExternal = async (uri) => { assert.equal(typeof uri, "string"); calls.push(String(uri)); return true }
  const href = "https://example.test/report?download=1&signature=abc%2Bdef#section"
  await openSessionLink(workspace, href)
  await assert.rejects(openSessionLink(workspace, "command:workbench.action.closeWindow"), /不支持/)
  assert.deepEqual(calls, [href])
})

test("opens a percent-encoded workspace file with the VS Code file opener", async (t) => {
  const originalStat = vscode.workspace.fs.stat
  const originalExecute = vscode.commands.executeCommand
  const calls: unknown[][] = []
  t.after(() => {
    vscode.workspace.fs.stat = originalStat
    vscode.commands.executeCommand = originalExecute
  })
  vscode.workspace.fs.stat = async () => ({ type: 1, ctime: 0, mtime: 0, size: 10 })
  vscode.commands.executeCommand = async (id, ...args) => { calls.push([id, ...args.map(arg => String(arg))]); return undefined as never }
  await openSessionLink(workspace, "reports/report%20final.pdf")
  assert.deepEqual(calls, [["vscode.open", join(workspace.dir, "reports", "report final.pdf")]])
})

test("sandbox attachments use Save As and copy only after choosing a destination", async (t) => {
  const { fs } = vscode.workspace
  const originalStat = fs.stat
  const originalCopy = fs.copy
  const originalSave = vscode.window.showSaveDialog
  const destination = vscode.Uri.file(join(workspace.dir, "saved.pdf"))
  const copies: unknown[][] = []
  let save = false
  t.after(() => {
    fs.stat = originalStat
    fs.copy = originalCopy
    vscode.window.showSaveDialog = originalSave
  })
  fs.stat = async () => ({ type: 1, ctime: 0, mtime: 0, size: 10 })
  fs.copy = async (source, target, options) => { copies.push([source.fsPath, target.fsPath, options]) }
  vscode.window.showSaveDialog = async () => save ? destination : undefined
  const href = "sandbox:/mnt/data/report%20final.pdf"
  await openSessionLink(workspace, href)
  assert.deepEqual(copies, [])
  save = true
  await openSessionLink(workspace, href)
  await assert.rejects(openSessionLink(workspace, "sandbox:/mnt/data/%2e%2e/private.txt"), /不支持/)
  assert.deepEqual(copies, [[join("/mnt/data", "report final.pdf"), destination.fsPath, { overwrite: false }]])
})
