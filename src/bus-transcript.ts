/**
 * Optional bus transcript: one JSONL line per inbound envelope ACCEPTED into the
 * session, and per outbound envelope actually PUBLISHED, including the payload.
 *
 * Off unless FLEET_BUS_TRANSCRIPT_PATH is set. The audit log stays metadata-only;
 * this file exists so a local viewer (e.g. dehazer's bar widget, 2026-12-20) can
 * show who said what. It holds the plain text of bus traffic, so:
 *
 * - The target is opened ONCE, O_RDWR|O_APPEND|O_CREAT|O_NOFOLLOW|O_NONBLOCK, mode 0600
 *   (read access only to check the last byte for a line torn before a restart).
 *   The descriptor must be a regular file owned by this process's uid; it is then
 *   fchmod'ed 0600 and every line is written through that same descriptor. A
 *   symlink, directory, FIFO, device or foreign-owned file is refused WITHOUT being
 *   modified (Myc, PR #57). Rotation by rename keeps writing to the renamed 0600
 *   file; reopen happens only on restart.
 * - Each payload is capped (default 16 KB of its JSON encoding), with
 *   `truncated: true` and the cut JSON text in `payload_truncated`.
 * - Only envelopes accepted into the session are recorded inbound. Envelopes the
 *   bus never accepted (validation, dedup, rate limit, etc.) stay audit-only.
 *   Note: yugo logs a reply_from_mismatch as a ledger drop and then offers the
 *   same envelope as unsolicited; if that is accepted, it IS recorded here
 *   (with `unsolicited: true`).
 * - `ts` is when the line was written; `envelope_ts` is the envelope's own
 *   timestamp (for outbound, the publish time, even when the line is written
 *   later, after a waited reply or a timeout).
 * - Each line is written whole: a short write (possible on a nonblocking
 *   descriptor) is continued until the full line is out. EAGAIN, or a write that
 *   makes no progress, abandons the rest of that line and counts as a failure.
 * - A write failure is logged once per burst and never breaks the bus.
 *
 * Payloads are untrusted peer input: consumers must render them as plain text.
 */
import { closeSync, constants, fchmodSync, fstatSync, openSync, readSync, writeSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export const DEFAULT_TRANSCRIPT_PAYLOAD_CAP = 16 * 1024

export interface TranscriptEnvelope {
  id?: unknown
  ts?: unknown
  from?: unknown
  to?: unknown
  kind?: unknown
  in_reply_to?: unknown
  root_id?: unknown
  payload?: unknown
}

export interface TranscriptExtra {
  req_id?: string
  unsolicited?: boolean
  /** Outbound only: what became of a published request ('published', 'timed_out', 'ledger_overflow'). */
  outcome?: string
}

/** Writes bytes from `buf` at `offset`, returning how many were written (fs.writeSync shape). */
export type TranscriptWriter = (fd: number, buf: Buffer, offset: number, length: number) => number

const defaultWriter: TranscriptWriter = (fd, buf, offset, length) => writeSync(fd, buf, offset, length)

/**
 * Write all of `buf`, continuing after short writes. On failure (a thrown write,
 * or one that makes no progress) the error carries `written`: the bytes that DID
 * land, so the caller knows whether it left a torn line.
 */
export function writeFully(write: TranscriptWriter, fd: number, buf: Buffer): void {
  let offset = 0
  while (offset < buf.length) {
    let n: number
    try {
      n = write(fd, buf, offset, buf.length - offset)
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { written: offset })
    }
    if (!(n > 0)) throw Object.assign(new Error(`write made no progress (${offset}/${buf.length} bytes)`), { written: offset })
    offset += n
  }
}

export interface BusTranscript {
  readonly path: string
  record(dir: 'in' | 'out', envelope: TranscriptEnvelope, extra?: TranscriptExtra): void
  close(): void
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * Returns null (transcript off) when `path` is unset or blank. Throws on a
 * relative path or an unsafe target, leaving that target unmodified.
 */
export function createBusTranscript(
  path: string | undefined,
  logger: (message: string) => void,
  payloadCap: number = DEFAULT_TRANSCRIPT_PAYLOAD_CAP,
  write: TranscriptWriter = defaultWriter,
): BusTranscript | null {
  if (path === undefined || path.trim() === '') return null
  if (!isAbsolute(path)) throw new Error(`FLEET_BUS_TRANSCRIPT_PATH must be an absolute path, got ${JSON.stringify(path)}`)
  let fd: number
  try {
    fd = openSync(
      path,
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    )
  } catch (error) {
    throw new Error(`FLEET_BUS_TRANSCRIPT_PATH unusable (${path}): ${String(error)}`)
  }
  const st = fstatSync(fd)
  const uid = typeof process.getuid === 'function' ? process.getuid() : st.uid
  if (!st.isFile() || st.uid !== uid) {
    closeSync(fd)
    throw new Error(`FLEET_BUS_TRANSCRIPT_PATH must be a regular file owned by this user (${path})`)
  }
  fchmodSync(fd, 0o600)
  let failing = false
  // A line torn before a restart: if the file does not end in a newline, the next
  // record starts on a fresh line (Myc, PR #58).
  let torn = false
  if (st.size > 0) {
    const last = Buffer.alloc(1)
    try {
      if (readSync(fd, last, 0, 1, st.size - 1) === 1 && last[0] !== 0x0a) torn = true
    } catch {}
  }
  let closed = false
  return {
    path,
    record(dir, envelope, extra = {}) {
      if (closed) return
      const line: Record<string, unknown> = {
        ts: new Date().toISOString(),
        dir,
        envelope_ts: str(envelope.ts),
        envelope_id: str(envelope.id),
        req_id: extra.req_id,
        in_reply_to: str(envelope.in_reply_to),
        root_id: str(envelope.root_id),
        from_claim: str(envelope.from),
        to: str(envelope.to),
        kind: str(envelope.kind),
      }
      if (extra.unsolicited) line.unsolicited = true
      if (extra.outcome) line.outcome = extra.outcome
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
      // After a torn line, start on a fresh line so later lines stay parseable.
      const prefix = torn ? 1 : 0
      try {
        writeFully(write, fd, Buffer.from((torn ? '\n' : '') + JSON.stringify(line) + '\n', 'utf8'))
        failing = false
        torn = false
      } catch (error) {
        const written = (error as { written?: unknown }).written
        if (typeof written === 'number' && written > 0) torn = written > prefix // only the '\n' landed: torn line closed
        if (!failing) logger(`bus transcript write failed (${path}): ${String(error)}`)
        failing = true
      }
    },
    close() {
      if (closed) return
      closed = true
      try { closeSync(fd) } catch {}
    },
  }
}

const LEDGER_OVERFLOW = 'claude_discord_adapter_ledger_overflow'

/**
 * Transcript what a bus tool actually published, from its result object.
 *
 * bus_request (yugo publishes BEFORE waiting):
 *   ok:true                          -> published (+ the waited reply, inbound)
 *   ok:false, timed_out:true         -> published, outcome 'timed_out'
 *   ok:false, error:ledger_overflow  -> published, outcome 'ledger_overflow'
 *   any other ok:false               -> never published (validation / publish failure): not recorded
 * bus_reply:
 *   ok:true -> published; anything else -> not recorded.
 */
export function recordBusToolResult(
  transcript: BusTranscript | null,
  tool: 'bus_request' | 'bus_reply',
  result: unknown,
): void {
  if (!transcript || typeof result !== 'object' || result === null) return
  const r = result as { ok?: unknown; timed_out?: unknown; error?: unknown; envelope?: unknown; reply?: unknown }
  const envelope = typeof r.envelope === 'object' && r.envelope !== null ? (r.envelope as TranscriptEnvelope) : null
  if (!envelope) return
  let outcome: string | null = null
  if (r.ok === true) outcome = 'published'
  else if (tool === 'bus_request' && r.timed_out === true) outcome = 'timed_out'
  else if (tool === 'bus_request' && r.error === LEDGER_OVERFLOW) outcome = 'ledger_overflow'
  if (outcome === null) return
  transcript.record('out', envelope, { outcome })
  if (r.ok === true && typeof r.reply === 'object' && r.reply !== null) {
    transcript.record('in', r.reply as TranscriptEnvelope)
  }
}
