import { sdkDiagnostic } from '../logging'
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawn } from 'node-pty'
import { AIDeskClient } from '@aidesk/runtime-sdk'

function executable() {
  const name = process.platform === 'win32' ? 'aidesk-runtime.exe' : 'aidesk-runtime'
  if (app.isPackaged) {
    const path = resolve(process.resourcesPath, name)
    if (!existsSync(path)) throw Error('缺少 Runtime 程序：' + path)
    return path
  }
  if (process.env.AIDESK_RUNTIME_BIN) return process.env.AIDESK_RUNTIME_BIN
  for (const build of ['debug', 'release']) {
    const path = resolve(app.getAppPath(), '../target', build, name)
    if (existsSync(path)) return path
  }
  return name
}
export function createRuntime() {
  const runtimeBin = executable()
  const client = new AIDeskClient({
    executable: runtimeBin,
    spawnPty: spawn,
    autoStart: app.isPackaged || process.env.AIDESK_MANAGED_HOST !== '1',
    onDiagnostic: sdkDiagnostic,
    server: process.env.AIDESK_SERVER_URL || undefined
  })
  return { client, runtimeBin }
}
