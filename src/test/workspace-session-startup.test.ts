import assert from "node:assert/strict"
import { test } from "node:test"
import { openWorkspaceSession } from "../core/workspace-session-startup"

const workspace = { workspaceId: "file:///project", dir: "/project" }
const session = (id: string) => ({ id, title: id, directory: workspace.dir, time: { created: 1, updated: 1 } })

test("workspace startup restores the last opened session, or the newest available one", async () => {
  for (const remembered of ["older", "deleted"]) {
    const opened: string[] = []
    await openWorkspaceSession(workspace, {
      refresh: async () => [session("newest"), session("older")],
      remembered,
      canOpen: () => true,
      create: async () => assert.fail("existing sessions must not be replaced"),
      open: async ref => { opened.push(ref.sessionId) },
    })
    assert.deepEqual(opened, [remembered === "older" ? "older" : "newest"])
  }
})

test("workspace startup creates only on a confirmed empty list and respects user selection while loading", async () => {
  for (const [list, canOpen] of [[undefined, true], [[], false], [[], true]] as const) {
    const calls: string[] = []
    await openWorkspaceSession(workspace, {
      refresh: async () => list,
      canOpen: () => canOpen,
      create: async () => { calls.push("create"); return session("created") },
      open: async ref => { calls.push(ref.sessionId) },
    })
    assert.deepEqual(calls, list && canOpen ? ["create", "created"] : [])
  }
})

test("a session created during startup does not replace a manual selection made during creation", async () => {
  let userSelected = false
  await openWorkspaceSession(workspace, {
    refresh: async () => [],
    canOpen: () => !userSelected,
    create: async () => {
      userSelected = true
      return session("created")
    },
    open: async () => assert.fail("must keep the manually selected session"),
  })
  assert.equal(userSelected, true)
})
