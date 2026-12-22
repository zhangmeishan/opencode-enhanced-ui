import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, test } from "node:test"
import * as vscode from "vscode"
import { getOpencodePath } from "../core/settings"
import { resolveOpencodeCommand, spawn, startupFailure, stop } from "../core/server"
import { checkOpencodeAvailable, isMissingOpencodeError } from "../core/runtime-errors"

const originalGetConfiguration = vscode.workspace.getConfiguration

afterEach(() => {
  ;(vscode.workspace as typeof vscode.workspace & {
    getConfiguration: typeof vscode.workspace.getConfiguration
  }).getConfiguration = originalGetConfiguration
})

function stubConfig(map: Record<string, unknown>) {
  ;(vscode.workspace as typeof vscode.workspace & {
    getConfiguration: typeof vscode.workspace.getConfiguration
  }).getConfiguration = ((section?: string) => ({
    get: <T,>(key: string, fallback: T) => {
      if (section === "opencode-ui" && key in map) {
        return map[key] as T
      }
      return fallback
    },
  })) as typeof vscode.workspace.getConfiguration
}

describe("opencode binary path setting", () => {
  test("returns empty string when nothing is configured", () => {
    stubConfig({})
    assert.equal(getOpencodePath(), "")
  })

  test("returns the configured path", () => {
    stubConfig({ opencodePath: "C:/tools/opencode/opencode.exe" })
    assert.equal(getOpencodePath(), "C:/tools/opencode/opencode.exe")
  })

  test("trims surrounding whitespace from the configured path", () => {
    stubConfig({ opencodePath: "  /usr/local/bin/opencode  " })
    assert.equal(getOpencodePath(), "/usr/local/bin/opencode")
  })

  test("falls back to opencode when no path is configured", () => {
    assert.equal(resolveOpencodeCommand(""), "opencode")
  })

  test("falls back to opencode when the configured path is whitespace only", () => {
    assert.equal(resolveOpencodeCommand("   "), "opencode")
  })

  test("uses the configured path when provided", () => {
    assert.equal(resolveOpencodeCommand("/usr/local/bin/opencode"), "/usr/local/bin/opencode")
    assert.equal(resolveOpencodeCommand("C:/tools/opencode.exe"), "C:/tools/opencode.exe")
  })

  test("classifies the new ENOENT error message as a missing-opencode error regardless of the configured path", () => {
    assert.equal(
      isMissingOpencodeError(
        'failed to start opencode: command "C:/tools/opencode.exe" was not found on the current host PATH (configured via "opencode-ui.opencodePath": C:/tools/opencode.exe)',
      ),
      true,
    )
    assert.equal(
      isMissingOpencodeError(
        'failed to start opencode: command "opencode" was not found on the current host PATH (set "opencode-ui.opencodePath" to point at the opencode binary if it lives outside PATH)',
      ),
      true,
    )
    assert.equal(
      isMissingOpencodeError(
        'failed to start opencode: command "/usr/local/bin/opencode" is not executable on the current host (configured via "opencode-ui.opencodePath": /usr/local/bin/opencode)',
      ),
      true,
    )
    assert.equal(isMissingOpencodeError("server exited before ready (code=1 signal=none)"), false)
  })

  test("checkOpencodeAvailable uses the configured opencode path", async () => {
    const bogus = process.platform === "win32"
      ? "C:/this/path/definitely/does/not/exist/opencode.exe"
      : "/this/path/definitely/does/not/exist/opencode"
    stubConfig({ opencodePath: bogus })

    const result = await checkOpencodeAvailable()
    assert.equal(result.ok, false)
    if (!result.ok) {
      // Either ENOENT, a spawn error, or a shell-level "not found" message (which on
      // Windows may be a localized string from cmd.exe).  The key assertion is result.ok === false.
      assert.ok(result.message.length > 0, "error message should not be empty")
    }
  })

  test("checks an explicitly quoted executable path containing spaces", { skip: process.platform === "win32" }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "OpenCode path with spaces "))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const command = join(dir, "opencode")
    await symlink(process.execPath, command)
    stubConfig({ opencodePath: command })
    assert.equal((await checkOpencodeAvailable()).ok, true)
    stubConfig({ opencodePath: `"${command}"` })
    assert.equal((await checkOpencodeAvailable()).ok, true)
  })

  test("locates the executable from Windows scripts without executing their contents", { skip: process.platform !== "win32" }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "OpenCode 中文 & (dev) %TEMP% ! "))
    const shim = join(dir, "opencode.cmd")
    const batch = join(dir, "opencode.bat")
    t.after(() => rm(dir, { recursive: true, force: true }))
    const installed = join(dir, "custom install")
    await mkdir(installed)
    const executable = join(installed, "opencode.exe")
    await copyFile(process.execPath, executable)
    await writeFile(shim, '@echo off\r\nexit /b 99\r\n"%dp0%\\custom install\\opencode.exe" %*\r\n')
    await writeFile(batch, `@echo off\r\nexit /b 99\r\n"${executable}" %*\r\n`)
    const previous = { PATH: process.env.PATH, APPDATA: process.env.APPDATA, NPM_CONFIG_PREFIX: process.env.NPM_CONFIG_PREFIX }
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    process.env.PATH = dir
    delete process.env.APPDATA
    delete process.env.NPM_CONFIG_PREFIX

    for (const configured of [shim, `"${shim}"`, batch, ""]) {
      stubConfig({ opencodePath: configured })
      assert.deepEqual(await checkOpencodeAvailable(), { ok: true, output: process.version })
      const child = spawn(dir, 9876)
      await once(child, "close")
      assert.equal(child.spawnfile, executable)
    }
  })

  test("finds the per-user npm launcher without the terminal PATH and diagnoses an invalid override", { skip: process.platform !== "win32" }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-host-"))
    const previous = { PATH: process.env.PATH, APPDATA: process.env.APPDATA }
    t.after(async () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(dir, { recursive: true, force: true })
    })
    process.env.APPDATA = join(dir, "Roaming")
    process.env.PATH = dir
    const npm = join(process.env.APPDATA, "npm")
    await mkdir(npm, { recursive: true })
    await copyFile(process.execPath, join(npm, "opencode.exe"))
    await writeFile(join(npm, "opencode.cmd"), '"%~dp0opencode.exe" %*\r\n')

    for (const configured of ["", "%APPDATA%\\npm\\opencode.cmd"]) {
      stubConfig({ opencodePath: configured })
      assert.deepEqual(await checkOpencodeAvailable(), { ok: true, output: process.version })
    }
    const missing = join(dir, "你的用户名", "opencode.cmd")
    stubConfig({ opencodePath: missing })
    const result = await checkOpencodeAvailable()
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.ok(result.message.includes(missing))
    assert.match(result.message, /placeholder/i)
    assert.throws(() => spawn(dir, 9876), /placeholder/i)
  })

  test("prefers a native Windows executable over an earlier shim and honors an explicit shim", { skip: process.platform !== "win32" }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "OpenCode launch priority "))
    const previous = { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, APPDATA: process.env.APPDATA }
    t.after(async () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(dir, { recursive: true, force: true })
    })
    process.env.APPDATA = join(dir, "Roaming")
    const npm = join(process.env.APPDATA, "npm")
    const bin = join(dir, "bin")
    await mkdir(npm, { recursive: true })
    await mkdir(bin)
    const shim = join(npm, "opencode.cmd")
    const executable = join(bin, "opencode.exe")
    await writeFile(shim, '"%~dp0node_modules\\opencode-ai\\bin\\opencode.exe" %*\r\n')
    await copyFile(process.execPath, executable)
    process.env.PATH = `${npm};${bin}`
    process.env.PATHEXT = ".CMD;.EXE;.BAT"

    stubConfig({})
    assert.deepEqual(await checkOpencodeAvailable(), { ok: true, output: process.version })
    const direct = spawn(dir, 9876)
    await once(direct, "close")
    assert.equal(direct.spawnfile, executable)

    const installed = join(npm, "node_modules", "opencode-ai", "bin")
    await mkdir(installed, { recursive: true })
    await copyFile(process.execPath, join(installed, "opencode.exe"))
    process.env.PATH = bin
    await rm(executable)
    assert.deepEqual(await checkOpencodeAvailable(), { ok: true, output: process.version })
    const npmNative = spawn(dir, 9876)
    await once(npmNative, "close")
    assert.equal(npmNative.spawnfile, join(installed, "opencode.exe"))

    stubConfig({ opencodePath: shim })
    assert.deepEqual(await checkOpencodeAvailable(), { ok: true, output: process.version })
    const fromShim = spawn(dir, 9876)
    await once(fromShim, "close")
    assert.equal(fromShim.spawnfile, join(installed, "opencode.exe"))
  })

  test("reports the shim path when its executable cannot be found", { skip: process.platform !== "win32" }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-missing-target-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const shim = join(dir, "opencode.cmd")
    await writeFile(shim, '"%~dp0missing\\opencode.exe" %*\r\n')
    stubConfig({ opencodePath: shim })
    const result = await checkOpencodeAvailable()
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.ok(result.message.includes(shim))
    assert.ok(result.message.includes(join(dir, "missing", "opencode.exe")))
    assert.throws(() => spawn(dir, 9876), /opencode-ui\.opencodePath/)
  })

  test("reports the child error when a launcher exits before ready", { skip: process.platform === "win32" }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "opencode-launch-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const shim = join(dir, "opencode")
    await writeFile(shim, "#!/bin/sh\necho 'OpenCode target is missing' >&2\nexit 1\n", { mode: 0o755 })
    stubConfig({ opencodePath: shim })
    const child = spawn(dir, 9876)
    await assert.rejects(startupFailure(child).promise, /OpenCode target is missing/)
  })

  test("stops the Windows executable without depending on PATH", { skip: process.platform !== "win32" }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "OpenCode shutdown "))
    const previous = process.env.PATH
    const killer = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe")
    const executable = join(dir, "opencode.exe")
    await copyFile(process.execPath, executable)
    await writeFile(join(dir, "serve"), "console.log(process.pid); setInterval(() => {}, 1000)")
    process.env.PATH = dir
    stubConfig({ opencodePath: executable })
    let targetPid: number | undefined
    const child = spawn(dir, 9876)
    t.after(async () => {
      if (previous === undefined) delete process.env.PATH
      else process.env.PATH = previous
      if (targetPid) {
        try { execFileSync(killer, ["/pid", String(targetPid), "/t", "/f"], { stdio: "ignore" }) } catch {}
      }
      await rm(dir, { recursive: true, force: true })
    })
    const [pid] = await once(child.stdout!, "data", { signal: AbortSignal.timeout(5000) })
    targetPid = Number(String(pid).trim())
    assert.ok(Number.isInteger(targetPid) && targetPid > 0)
    const closed = once(child, "close", { signal: AbortSignal.timeout(5000) })
    await Promise.all([stop(child), closed])
    assert.throws(() => process.kill(targetPid!, 0), { code: "ESRCH" })
    targetPid = undefined
  })

  test("declares opencode-ui.opencodePath in the extension configuration", () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf8")) as {
      contributes?: {
        configuration?: {
          properties?: Record<string, {
            type?: string
            default?: string
            scope?: string
          }>
        }
      }
    }

    const prop = pkg.contributes?.configuration?.properties?.["opencode-ui.opencodePath"]
    assert.ok(prop, "opencode-ui.opencodePath should be declared in package.json")
    assert.equal(prop?.type, "string")
    assert.equal(prop?.default, "")
    assert.equal(prop?.scope, "machine-overridable")
  })
})
