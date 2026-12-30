import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface FakeNodeCliOptions {
  cjs?: boolean
  platform?: NodeJS.Platform
}

function isCommonJsBody(baseName: string, body: string, explicitCjs?: boolean): boolean {
  if (typeof explicitCjs === 'boolean') return explicitCjs
  if (/\.mjs$/i.test(baseName)) return false
  if (/\.cjs$/i.test(baseName)) return true
  if (/\brequire\s*\(|\bmodule\.exports\b|\bexports\./.test(body)) return true
  if (/^\s*(?:import|export)\s/m.test(body)) return false
  return true
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function cmdDoubleQuoteValue(value: string): string {
  return value.replace(/"/g, '').replace(/%/g, '%%')
}

/**
 * Writes a cross-platform fake Node CLI fixture:
 * - Payload script: `<stem>.cjs` or `<stem>.mjs` (or `<stem>.script.<ext>` if POSIX launcher shares the same name)
 * - POSIX launcher: executable `<dir>/<baseName>` invoking `process.execPath` via `/bin/sh`
 * - Windows launcher: `<dir>/<stem>.cmd` invoking `process.execPath` with `%*`
 * Returns the launcher path to pass as `agentCommands[tool]` or resolve from `PATH`.
 */
export function writeFakeNodeCli(
  dir: string,
  baseName: string,
  jsBody: string,
  options?: FakeNodeCliOptions
): string {
  mkdirSync(dir, { recursive: true })
  const platform = options?.platform ?? process.platform
  const body = jsBody.replace(/^#![^\r\n]*(?:\r?\n|$)/, '')
  const ext = isCommonJsBody(baseName, body, options?.cjs) ? '.cjs' : '.mjs'
  const stem = baseName.replace(/\.(?:cjs|mjs|js|cmd|bat|sh)$/i, '')
  const launcherPath =
    platform === 'win32' ? join(dir, `${stem}.cmd`) : join(dir, baseName)
  const defaultScriptPath = join(dir, `${stem}${ext}`)
  const scriptPath =
    launcherPath === defaultScriptPath ? join(dir, `${stem}.script${ext}`) : defaultScriptPath

  writeFileSync(scriptPath, body.endsWith('\n') ? body : `${body}\n`, 'utf8')

  if (platform === 'win32') {
    const cmdContent = `@echo off\r\n"${cmdDoubleQuoteValue(process.execPath)}" "${cmdDoubleQuoteValue(scriptPath)}" %*\r\n`
    writeFileSync(launcherPath, cmdContent, 'utf8')
  } else {
    const shContent = `#!/bin/sh\nexec ${shSingleQuote(process.execPath)} ${shSingleQuote(scriptPath)} "$@"\n`
    writeFileSync(launcherPath, shContent, 'utf8')
    if (process.platform !== 'win32') {
      chmodSync(launcherPath, 0o755)
    }
  }

  return launcherPath
}
