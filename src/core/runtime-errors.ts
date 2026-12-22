import * as vscode from "vscode"
import { formatSpawnError, launchOpencode, stop, type WorkspaceRuntime } from "./server"

const MISSING_OPENCODE_MARKERS = [
  "was not found on the current host PATH",
  "is not executable on the current host",
  // legacy phrasing kept for backward compatibility
  'command "opencode" was not found',
  'command "opencode" is not executable',
]

export function isMissingOpencodeError(message?: string) {
  if (!message) {
    return false
  }

  return MISSING_OPENCODE_MARKERS.some((marker) => message.includes(marker))
}

export function missingOpencodeMessage(rt?: Pick<WorkspaceRuntime, "name" | "err">) {
  if (rt?.err) return rt.err
  const host = vscode.env.remoteName || "local"
  const target = rt?.name ? ` for ${rt.name}` : ""
  return `OpenCode UI could not start opencode${target}. On the current ${host} host, check PATH or set "opencode-ui.opencodePath" to the full path of the OpenCode executable.`
}

export function runtimeNotReadyMessage(rt?: Pick<WorkspaceRuntime, "name" | "err">) {
  if (!rt) {
    return "Workspace server is not available."
  }

  if (isMissingOpencodeError(rt.err)) {
    return missingOpencodeMessage(rt)
  }

  if (rt.err) {
    return `Workspace server is not ready: ${rt.err}`
  }

  return "Wait for the workspace server to become ready first."
}

type EnvironmentCheck = { ok: true; output: string } | { ok: false; message: string }

export async function checkOpencodeAvailable(): Promise<EnvironmentCheck> {
  let proc: ReturnType<typeof launchOpencode>
  try {
    proc = launchOpencode({ kind: "check" })
  } catch (error) {
    return { ok: false, message: error instanceof Error ? formatSpawnError(error) : String(error) }
  }
  return await new Promise<EnvironmentCheck>((resolve) => {
    let stdout = ""
    let stderr = ""
    let settled = false

    const finish = (result: EnvironmentCheck) => {
      if (settled) {
        return
      }

      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    proc.stdout?.on("data", (chunk) => {
      stdout += String(chunk)
    })

    proc.stderr?.on("data", (chunk) => {
      stderr += String(chunk)
    })

    proc.once("error", (err: NodeJS.ErrnoException) => {
      finish({ ok: false, message: formatSpawnError(err) })
    })

    proc.once("close", (code, signal) => {
      if (code === 0) {
        const output = stdout.trim() || stderr.trim() || "opencode is available"
        finish({ ok: true, output })
        return
      }

      const detail = stderr.trim() || stdout.trim() || `exit code=${code ?? "unknown"} signal=${signal ?? "none"}`
      finish({ ok: false, message: detail })
    })

    const timer = setTimeout(() => {
      finish({ ok: false, message: "timed out while checking opencode availability" })
      void stop(proc)
    }, 5000)
  })
}
