import * as cp from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import * as net from "node:net"
import { win32 } from "node:path"
import { getHttpProxy, getOpencodePath } from "./settings"
import type { Client, SessionInfo, SessionStatus } from "./sdk"

export type RuntimeState = "starting" | "ready" | "error" | "stopped" | "stopping"

export type WorkspaceRuntime = {
  workspaceId: string
  dir: string
  name: string
  port: number
  url: string
  state: RuntimeState
  sessions: Map<string, SessionInfo>
  sessionStatuses: Map<string, SessionStatus>
  sessionsState: "idle" | "loading" | "ready" | "error"
  pid?: number
  proc?: cp.ChildProcess
  sdk?: Client
  err?: string
  sessionsErr?: string
}

export async function freeport() {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()

      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to allocate port")))
        return
      }

      srv.close((err) => {
        if (err) {
          reject(err)
          return
        }

        resolve(addr.port)
      })
    })
  })
}

export async function health(url: string, timeout: number, tries: number) {
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeout)

    try {
      const res = await fetch(`${url}/global/health`, {
        signal: ctrl.signal,
      })

      if (res.ok) {
        clearTimeout(timer)
        return
      }
    } catch {}

    clearTimeout(timer)

    await wait(400)
  }

  throw new Error("health check timed out")
}

export function startupFailure(proc: cp.ChildProcess) {
  let done = false
  let stderr = ""
  const onStderr = (chunk: Buffer | string) => { stderr = (stderr + String(chunk)).slice(-2048) }
  let onError: ((err: NodeJS.ErrnoException) => void) | undefined
  let onClose: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined

  const cleanup = () => {
    proc.stderr?.off("data", onStderr)
    if (onError) {
      proc.off("error", onError)
    }

    if (onClose) {
      proc.off("close", onClose)
    }
  }

  const promise = new Promise<never>((_, reject) => {
    const fail = (message: string) => {
      if (done) {
        return
      }

      done = true
      cleanup()
      reject(new Error(message))
    }

    onError = (err: NodeJS.ErrnoException) => {
      fail(formatSpawnError(err))
    }

    onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (done) {
        return
      }

      const detail = stderr.trim()
      fail(`OpenCode launcher exited before the server was ready (code=${code ?? "unknown"} signal=${signal ?? "none"})${detail ? `: ${detail}` : ". See OpenCode UI output for startup details."}`)
    }

    proc.once("error", onError)
    proc.once("close", onClose)
    proc.stderr?.on("data", onStderr)
  })

  return {
    promise,
    dispose() {
      done = true
      cleanup()
    },
  }
}

export function resolveOpencodeCommand(configured: string) {
  return configured.trim().replace(/^(["'])(.*)\1$/, "$2") || "opencode"
}

function executableFromWindowsShim(shim: string) {
  const directory = win32.dirname(shim)
  const targets = new Set<string>()
  // Recognize literal invocations such as npm's "%dp0%\node_modules\opencode-ai\bin\opencode.exe" %*.
  // A batch file is only an installation hint; none of its commands are evaluated.
  for (const line of readFileSync(shim, "utf8").split(/\r?\n/)) {
    const match = /^\s*@?\s*(?:call\s+)?(?:"([^"\r\n]+\.exe)"|([^\s"&|<>]+\.exe))\s*(?:%\*)?\s*$/i.exec(line)
    const target = match?.[1] ?? match?.[2]
    if (!target) continue
    const path = target.replace(/^(?:%~dp0|%dp0%)/i, () => directory + "\\")
    // Bare names depend on the script's working directory or PATH, so do not guess.
    if (win32.isAbsolute(path) && win32.basename(path).toLowerCase() === "opencode.exe") {
      targets.add(win32.normalize(path))
    }
  }
  if (targets.size === 1) {
    const [target] = targets
    if (statSync(target, { throwIfNoEntry: false })?.isFile()) return target
  }
  const detail = targets.size ? ` Referenced paths: ${[...targets].join(", ")}.` : ""
  throw new Error(`Cannot locate opencode.exe from Windows launcher "${shim}".${detail} Set "opencode-ui.opencodePath" to the full path of opencode.exe.`)
}

function windowsCommand(command: string, env: NodeJS.ProcessEnv) {
  const get = (key: string) => env[Object.keys(env).find((name) => name.toLowerCase() === key.toLowerCase()) ?? key]
  // Expand only supported leading directory variables, not literal percent signs in file names.
  const expanded = command.replace(/^%(APPDATA|LOCALAPPDATA|USERPROFILE)%(?=[\\/]|$)/i, (token, key: string) => get(key) || token)
  const extension = win32.extname(expanded).toLowerCase()
  if (extension && ![".exe", ".cmd", ".bat"].includes(extension)) {
    throw new Error(`Unsupported OpenCode path on Windows: "${expanded}". Set "opencode-ui.opencodePath" to the full path of opencode.exe.`)
  }
  const explicit = /[\\/:]/.test(expanded)
  if (explicit && !win32.isAbsolute(expanded)) {
    throw new Error(`OpenCode path is not absolute on this Windows host: "${expanded}" (opencode-ui.opencodePath)`)
  }
  const directories = (get("PATH") ?? "").split(";").map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
  const npmDirectories: string[] = []
  if (/^opencode(?:\.(?:exe|cmd|bat))?$/i.test(expanded)) {
    const prefix = get("NPM_CONFIG_PREFIX")
    const appData = get("APPDATA")
    if (prefix && win32.isAbsolute(prefix)) npmDirectories.push(prefix)
    if (appData && win32.isAbsolute(appData)) npmDirectories.push(win32.join(appData, "npm"))
  }
  const bases = explicit
    ? [expanded]
    : [...new Set([...directories, ...npmDirectories])].filter((dir) => win32.isAbsolute(dir)).map((dir) => win32.join(dir, expanded))
  // A shim earlier in PATH must not hide a native executable.
  const candidates = extension ? bases : [
    ...bases.map((base) => base + ".exe"),
    ...(/^opencode$/i.test(expanded) ? npmDirectories.map((dir) => win32.join(dir, "node_modules", "opencode-ai", "bin", "opencode.exe")) : []),
    ...bases.flatMap((base) => [base + ".cmd", base + ".bat"]),
  ]
  let shimError: unknown
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (explicit || (code !== "EACCES" && code !== "EPERM" && code !== "ENOTDIR")) throw error
      continue
    }
    if (/\.exe$/i.test(candidate)) return win32.normalize(candidate)
    try {
      return executableFromWindowsShim(candidate)
    } catch (error) {
      if (explicit) throw error
      shimError ??= error
    }
  }
  if (shimError) throw shimError
  if (explicit) {
    const hint = /[\\/]你的用户名[\\/]/.test(expanded) ? ' "你的用户名" is a placeholder; use the actual path to opencode.exe.' : ""
    throw new Error(`Configured OpenCode file does not exist on this Windows host: "${expanded}" (opencode-ui.opencodePath).${hint}`)
  }
  throw new Error(`OpenCode launcher "${expanded}" was not found on the current host PATH or in the per-user npm directory. Set "opencode-ui.opencodePath" to its actual file path.`)
}

type OpenCodeLaunch = { kind: "check" } | { kind: "serve"; dir: string; port: number }

export function launchOpencode(launch: OpenCodeLaunch) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENCODE_CALLER: "vscode-ui",
  }
  const proxy = getHttpProxy()

  if (proxy) {
    env.HTTP_PROXY = proxy
    env.HTTPS_PROXY = proxy
    env.http_proxy = proxy
    env.https_proxy = proxy
  } else {
    clearEmptyProxyEnv(env)
  }

  const windows = process.platform === "win32"
  const configured = resolveOpencodeCommand(getOpencodePath())
  if (launch.kind === "serve" && !statSync(launch.dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`OpenCode workspace directory does not exist on the current host: "${launch.dir}"`)
  }
  const command = windows ? windowsCommand(configured, env) : configured
  if (launch.kind === "serve" && (!Number.isInteger(launch.port) || launch.port < 1 || launch.port > 65535)) {
    throw new Error("Invalid OpenCode server port")
  }
  const args = launch.kind === "serve" ? ["serve", "--port", String(launch.port), "--hostname", "127.0.0.1"] : ["--version"]
  const options: cp.SpawnOptions = {
    cwd: launch.kind === "serve" ? launch.dir : undefined,
    detached: launch.kind === "serve" && !windows,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }
  return cp.spawn(command, args, options)
}

export function spawn(dir: string, port: number) {
  return launchOpencode({ kind: "serve", dir, port })
}

function clearEmptyProxyEnv(env: NodeJS.ProcessEnv) {
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"] as const) {
    const value = env[key]

    if (typeof value === "string" && value.trim().length === 0) {
      delete env[key]
    }
  }
}

export async function stop(proc?: cp.ChildProcess) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return
  }

  const done = new Promise<void>((resolve) => {
    proc.once("exit", () => resolve())
    proc.once("close", () => resolve())
  })

  if (await tree(proc, "SIGINT", 600, done)) {
    return
  }

  if (await tree(proc, "SIGTERM", 400, done)) {
    return
  }

  await tree(proc, "SIGKILL", 400, done)
}

async function tree(proc: cp.ChildProcess, sig: NodeJS.Signals, ms: number, done: Promise<void>) {
  const pid = proc.pid
  if (!pid || proc.exitCode !== null || proc.signalCode !== null) {
    return true
  }

  if (process.platform === "win32") {
    await killWindows(pid)
    await Promise.race([done, wait(ms)])
    return proc.exitCode !== null || proc.signalCode !== null
  }

  try {
    process.kill(-pid, sig)
  } catch {
    try {
      proc.kill(sig)
    } catch {
      return true
    }
  }

  await Promise.race([done, wait(ms)])
  return proc.exitCode !== null || proc.signalCode !== null
}

async function killWindows(pid: number) {
  await new Promise<void>((resolve) => {
    const killer = cp.spawn(windowsSystemTool("taskkill.exe"), ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    })
    killer.once("exit", () => resolve())
    killer.once("error", () => resolve())
  })
}

function windowsSystemTool(name: string) {
  return win32.join(process.env.SystemRoot || "C:\\Windows", "System32", name)
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function formatSpawnError(err: NodeJS.ErrnoException) {
  const command = resolveOpencodeCommand(getOpencodePath())
  const hint = command === "opencode"
    ? ' (set "opencode-ui.opencodePath" to point at the opencode binary if it lives outside PATH)'
    : ` (configured via "opencode-ui.opencodePath": ${command})`

  if (err.code === "ENOENT") {
    return command === "opencode"
      ? `failed to start opencode: command "${command}" was not found on the current host PATH${hint}`
      : `failed to start opencode: command "${command}" could not be opened on the current host${hint}`
  }

  if (err.code === "EACCES") {
    return `failed to start opencode: command "${command}" is not executable on the current host${hint}`
  }

  const message = err.message || String(err)
  return err.code ? `${message} (code=${err.code})` : message
}
