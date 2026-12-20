/**
 * Optional bus transcript: one JSONL line per ACCEPTED inbound envelope and per
 * successfully published outbound envelope, including the payload.
 *
 * Off unless FLEET_BUS_TRANSCRIPT_PATH is set. The audit log stays metadata-only;
 * this file exists so a local viewer (e.g. dehazer's bar widget, 2026-12-20) can
 * show who said what. It holds the plain text of bus traffic, so:
 *   - the file is created 0600 and re-chmodded to 0600 at open;
 *   - each payload is capped (default 16 KB of its JSON encoding), with
 *     `truncated: true` and the cut JSON text in `payload_truncated`;
 *   - drops are NOT recorded here (they stay audit-only);
 *   - a write failure is logged once per burst and never breaks the bus.
 * Payloads are untrusted peer input: consumers must render them as plain text.
 */
import { appendFileSync, chmodSync, existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export const DEFAULT_TRANSCRIPT_PAYLOAD_CAP = 16 * 1024

export interface TranscriptEnvelope {
  id?: unknown
  from?: unknown
  to?: unknown
  kind?: unknown
  in_reply_to?: unknown
  root_id?: unknown
  payload?: unknown
}

export interface BusTranscript {
  readonly path: string
  record(dir: 'in' | 'out', envelope: TranscriptEnvelope, extra?: { req_id?: string; unsolicited?: boolean }): void
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Returns null (transcript off) when `path` is unset or blank. Throws on a relative path. */
export function createBusTranscript(
  path: string | undefined,
  logger: (message: string) => void,
  payloadCap: number = DEFAULT_TRANSCRIPT_PAYLOAD_CAP,
): BusTranscript | null {
  if (path === undefined || path.trim() === '') return null
  if (!isAbsolute(path)) throw new Error(`FLEET_BUS_TRANSCRIPT_PATH must be an absolute path, got ${JSON.stringify(path)}`)
  if (existsSync(path)) chmodSync(path, 0o600)
  let failing = false
  return {
    path,
    record(dir, envelope, extra = {}) {
      const line: Record<string, unknown> = {
        ts: new Date().toISOString(),
        dir,
        envelope_id: str(envelope.id),
        req_id: extra.req_id,
        in_reply_to: str(envelope.in_reply_to),
        root_id: str(envelope.root_id),
        from_claim: str(envelope.from),
        to: str(envelope.to),
        kind: str(envelope.kind),
      }
      if (extra.unsolicited) line.unsolicited = true
      let encoded: string
      try {
        encoded = JSON.stringify(envelope.payload ?? null)
      } catch {
        encoded = 'null'
      }
      if (Buffer.byteLength(encoded, 'utf8') <= payloadCap) {
        line.payload = envelope.payload ?? null
      } else {
        line.truncated = true
        line.payload_truncated = Buffer.from(encoded, 'utf8').subarray(0, payloadCap).toString('utf8')
      }
      try {
        appendFileSync(path, JSON.stringify(line) + '\n', { mode: 0o600 })
        failing = false
      } catch (error) {
        if (!failing) logger(`bus transcript write failed (${path}): ${String(error)}`)
        failing = true
      }
    },
  }
}
