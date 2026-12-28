// Never forward payloads, commands, device codes, tokens or raw errors.
export type Diagnostic = {
  event:
    | 'runtime.starting'
    | 'runtime.attached'
    | 'runtime.start_failed'
    | 'runtime.disconnected'
    | 'remote.connecting'
    | 'remote.connected'
    | 'remote.disconnected'
    | 'remote.connect_failed'
    | 'exec.started'
    | 'exec.completed'
    | 'exec.failed'
    | 'ai.rpc'
  requestId?: string
  connectionId?: string
  endpointId?: string
  durationMs?: number
  method?: string
  exitCode?: number
  errorCode?: string
}
export type Reporter = (event: Diagnostic) => void
export function report(listener: Reporter | undefined, event: Diagnostic) {
  try {
    listener?.(event)
  } catch {
    /* Diagnostics must not break a request. */
  }
}
