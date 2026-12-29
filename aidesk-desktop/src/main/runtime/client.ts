import { sdkDiagnostic } from '../logging'
import type { DesktopConfig } from '../config'
import { spawn } from 'node-pty'
import { AIDeskClient } from '@aidesk/runtime-sdk'

export function createRuntime(config: DesktopConfig, autoStart = config.host.autoStart.value) {
  return new AIDeskClient({
    executable: config.host.runtimeBin.value,
    dataDir: config.host.dataDir.value,
    spawnPty: spawn,
    autoStart,
    onDiagnostic: sdkDiagnostic,
    server: config.server.url.value
  })
}
