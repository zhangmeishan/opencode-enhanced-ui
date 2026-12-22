import * as path from "node:path"
import type { ComposerFileSelection, ComposerPromptPart, ExplorerFilePart } from "../bridge/types"

export type LaunchSeed = {
  workspaceId: string
  dir: string
  parts: ComposerPromptPart[]
}

export function buildEditorSeed(input: {
  workspaceId: string
  workspaceDir: string
  filePath: string
  selection: { startLine: number; endLine?: number; empty: boolean }
}): LaunchSeed | undefined {
  const relativePath = relativeWorkspacePath(input.workspaceDir, input.filePath)
  if (!relativePath) {
    return undefined
  }

  const selection = input.selection.empty
    ? undefined
    : {
        startLine: input.selection.startLine,
        endLine: input.selection.endLine,
      }

  return {
    workspaceId: input.workspaceId,
    dir: input.workspaceDir,
    parts: [filePart(relativePath, selection)],
  }
}

export function buildExplorerSeed(input: {
  workspaceId: string
  workspaceDir: string
  filePaths: string[]
}): LaunchSeed | undefined {
  const parts = input.filePaths
    .map((filePath) => relativeWorkspacePath(input.workspaceDir, filePath))
    .flatMap((relativePath) => relativePath ? [filePart(relativePath)] : [])

  if (!parts.length) {
    return undefined
  }

  return {
    workspaceId: input.workspaceId,
    dir: input.workspaceDir,
    parts,
  }
}

export function explorerFilesForSession(seed: LaunchSeed, sessionDir: string) {
  return seed.parts.flatMap((part) => {
    if (part.type !== "file") return []
    if (sessionDir === seed.dir) return [part]
    const absolute = path.resolve(seed.dir, part.path)
    return [filePart(relativeWorkspacePath(sessionDir, absolute) ?? absolute, part.selection)]
  })
}

function filePart(relativePath: string, selection?: ComposerFileSelection): ExplorerFilePart {
  const value = selection
    ? `@${relativePath}#${selection.startLine}${selection.endLine ? `-${selection.endLine}` : ""}`
    : `@${relativePath}`

  return {
    type: "file",
    path: relativePath,
    kind: "file",
    selection,
    source: {
      value,
      start: 0,
      end: value.length,
    },
  }
}

function relativeWorkspacePath(workspaceDir: string, filePath: string) {
  const relativePath = path.relative(workspaceDir, filePath)
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    return undefined
  }

  return relativePath.split(path.sep).join("/")
}
