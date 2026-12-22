import { readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { applyEdits, findNodeAtLocation, modify, parse, parseTree, type ParseError } from "jsonc-parser"
import { parseModelConfigValue, type OpenCodeConfig } from "./opencode-config"

export type SettingsScope = "global" | "workspace"
export type SettingsDeletion = { providerID: string; modelID?: string }
type ConfigFile = { file: string; text: string; config: OpenCodeConfig }
type Edit = { keys: string[]; value?: unknown }

function record(value: unknown): OpenCodeConfig {
  return value && typeof value === "object" && !Array.isArray(value) ? value as OpenCodeConfig : {}
}

function own(config: OpenCodeConfig, key: string) {
  return Object.hasOwn(config, key) ? config[key] : undefined
}

function globalDirectory() {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "opencode")
}

async function read(file: string) {
  try { return await readFile(file, "utf8") } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

async function configFiles(dir: string, scope: SettingsScope): Promise<ConfigFile[]> {
  const base = scope === "global" ? globalDirectory() : dir
  const names = scope === "global"
    ? ["config.json", "opencode.json", "opencode.jsonc"]
    : ["opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc"]
  const files: ConfigFile[] = []
  for (const name of names) {
    const file = path.join(base, name)
    const text = await read(file)
    if (text === undefined) continue
    const errors: ParseError[] = []
    const value: unknown = parse(text, errors, { allowTrailingComma: true })
    if (errors.length || !value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`OpenCode 配置格式无效：${file}`)
    }
    files.push({ file, text, config: record(value) })
  }
  return files
}

function mergeConfig(base: OpenCodeConfig, next: OpenCodeConfig): OpenCodeConfig {
  return Object.fromEntries([
    ...Object.entries(base),
    ...Object.entries(next).map(([key, value]) => [key, value && typeof value === "object" && !Array.isArray(value)
      ? mergeConfig(record(own(base, key)), record(value)) : value]),
  ])
}

export async function readSettingsConfig(dir: string, scope: SettingsScope) {
  return (await configFiles(dir, scope)).reduce<OpenCodeConfig>((config, file) => mergeConfig(config, file.config), {})
}

function deletionKeys(config: OpenCodeConfig, { providerID, modelID }: SettingsDeletion) {
  const keys: string[][] = [modelID ? ["provider", providerID, "models", modelID] : ["provider", providerID]]
  const matches = (value: unknown) => {
    const ref = parseModelConfigValue(value)
    return ref?.providerID === providerID && (!modelID || ref.modelID === modelID)
  }
  for (const key of ["model", "small_model"]) if (matches(config[key])) keys.push([key])
  for (const [name, raw] of Object.entries(record(config.agent))) {
    if (matches(record(raw).model)) keys.push(["agent", name, "model"], ["agent", name, "variant"])
  }
  return keys
}

function applyConfigEdits(text: string, edits: Edit[]) {
  for (const { keys, value } of edits) {
    const tree = value === undefined ? parseTree(text) : undefined
    if (value === undefined && (!tree || !findNodeAtLocation(tree, keys))) continue
    text = applyEdits(text, modify(text, keys, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }))
  }
  return text
}

// The config PATCH endpoints deep-merge records; omitting a key cannot delete it.
export async function deleteSettingsDefinition(dir: string, scope: SettingsScope, target: SettingsDeletion) {
  const files = await configFiles(dir, scope)
  const exists = files.some(({ config }) => {
    const provider = own(record(config.provider), target.providerID)
    return target.modelID === undefined ? provider !== undefined : Object.hasOwn(record(record(provider).models), target.modelID)
  })
  if (!exists) throw new Error("所选配置范围中没有这项定义。请刷新设置后重试。")

  const changes = files.map(({ file, text, config }) => ({ file, text,
    next: applyConfigEdits(text, deletionKeys(config, target).map(keys => ({ keys }))),
  })).filter(({ next, text }) => next !== text)
  for (const { file, text } of changes) {
    if (await read(file) !== text) throw new Error("配置已被其他窗口修改，请刷新后重试。")
  }
  for (const { file, next } of changes) await writeFile(file, next)
}

function configEdits(before: OpenCodeConfig, after: OpenCodeConfig, prefix: string[] = []): Edit[] {
  return Object.keys(after).flatMap(key => {
    const value = after[key]
    const previous = own(before, key)
    if (value === previous) return []
    const keys = [...prefix, key]
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
      return configEdits(record(previous), record(value), keys)
    }
    return [{ keys, value }]
  })
}

export async function editGlobalSettings(dir: string, update: (config: OpenCodeConfig) => OpenCodeConfig) {
  const files = await configFiles(dir, "global")
  const before = files.reduce<OpenCodeConfig>((config, file) => mergeConfig(config, file.config), {})
  const edits = configEdits(before, update(before))
  const removals = edits.filter(({ value }) => value === undefined)
  for (const file of files) {
    const next = applyConfigEdits(file.text, removals)
    if (next === file.text) continue
    if (await read(file.file) !== file.text) throw new Error("配置已被其他窗口修改，请刷新后重试。")
    await writeFile(file.file, next, { mode: 0o600 })
  }
  // Use the merge API only for changed values; JSON cannot encode deletions as undefined.
  let patch: OpenCodeConfig = {}
  for (const { keys, value } of edits) {
    if (value === undefined) continue
    const branch = keys.reduceRight<unknown>((child, key) => ({ [key]: child }), value)
    patch = mergeConfig(patch, record(branch))
  }
  return { patch, removed: removals.length > 0 }
}

export async function editWorkspaceSettings(dir: string, update: (config: OpenCodeConfig) => OpenCodeConfig) {
  const files = await configFiles(dir, "workspace")
  const current = files.reduce<OpenCodeConfig>((config, file) => mergeConfig(config, file.config), {})
  const edits = configEdits(current, update(current))
  if (!edits.length) return
  const removals = edits.filter(edit => edit.value === undefined)
  const existing = files.at(-1)
  const file = existing?.file ?? path.join(dir, "opencode.json")
  const sources = files.length ? files : [{ file, text: undefined }]
  for (const source of sources) {
    const text = source.text ?? '{"$schema":"https://opencode.ai/config.json"}\n'
    const next = applyConfigEdits(text, source.file === file ? edits : removals)
    if (next === text) continue
    if (await read(source.file) !== source.text) throw new Error("配置已被其他窗口修改，请刷新后重试。")
    await writeFile(source.file, next, { mode: 0o600 })
  }
}
