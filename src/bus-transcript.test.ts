import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBusTranscript, recordBusToolResult } from './bus-transcript'

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'bus-transcript-'))
}
const env = (payload: unknown) => ({
  id: 'env-1', from: 'dehazer', to: 'luna', kind: 'text_message', in_reply_to: 'env-0', root_id: 'root-1', payload,
})
const lines = (path: string) => readFileSync(path, 'utf8').trim().split('\n').map(l => JSON.parse(l))

describe('bus transcript', () => {
  test('is off when the path is unset or blank', () => {
    expect(createBusTranscript(undefined, () => {})).toBeNull()
    expect(createBusTranscript('  ', () => {})).toBeNull()
  })

  test('rejects a relative path', () => {
    expect(() => createBusTranscript('transcript.jsonl', () => {})).toThrow('absolute')
  })

  test('records sender, routing and payload, in a 0600 file', () => {
    const dir = tmp()
    try {
      const path = join(dir, 't.jsonl')
      const t = createBusTranscript(path, () => {})!
      t.record('in', env({ text: 'hello luna' }), { req_id: 'req-9' })
      t.record('out', { ...env({ text: 'hi' }), from: 'luna', to: 'dehazer' })
      const [a, b] = lines(path)
      expect(a).toMatchObject({
        dir: 'in', envelope_id: 'env-1', req_id: 'req-9', from_claim: 'dehazer', to: 'luna',
        kind: 'text_message', in_reply_to: 'env-0', root_id: 'root-1', payload: { text: 'hello luna' },
      })
      expect(a.truncated).toBeUndefined()
      expect(b).toMatchObject({ dir: 'out', from_claim: 'luna', to: 'dehazer' })
      expect(statSync(path).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an existing file is re-locked to 0600 at open', () => {
    const dir = tmp()
    try {
      const path = join(dir, 't.jsonl')
      writeFileSync(path, '')
      chmodSync(path, 0o644)
      createBusTranscript(path, () => {})
      expect(statSync(path).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('caps an oversized payload and flags it', () => {
    const dir = tmp()
    try {
      const path = join(dir, 't.jsonl')
      const t = createBusTranscript(path, () => {}, 100)!
      t.record('in', env({ text: 'x'.repeat(500) }))
      const [a] = lines(path)
      expect(a.truncated).toBe(true)
      expect(a.payload).toBeUndefined()
      expect(Buffer.byteLength(a.payload_truncated, 'utf8')).toBeLessThanOrEqual(100)
      expect(a.payload_truncated.startsWith('{"text":"xxx')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('after close(), record is a silent no-op (shutdown never throws)', () => {
    const dir = tmp()
    try {
      const logs: string[] = []
      const path = join(dir, 't.jsonl')
      const t = createBusTranscript(path, m => { logs.push(m) })!
      t.close()
      expect(() => { t.record('in', env('a')); t.close() }).not.toThrow()
      expect(readFileSync(path, 'utf8')).toBe('')
      expect(logs).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a symlink target is refused and left untouched', () => {
    const dir = tmp()
    try {
      const real = join(dir, 'real.txt')
      writeFileSync(real, 'keep')
      chmodSync(real, 0o644)
      const link = join(dir, 'link.jsonl')
      symlinkSync(real, link)
      expect(() => createBusTranscript(link, () => {})).toThrow('unusable')
      expect(statSync(real).mode & 0o777).toBe(0o644)
      expect(readFileSync(real, 'utf8')).toBe('keep')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a directory is refused and its mode is not changed', () => {
    const dir = tmp()
    try {
      const d = join(dir, 'adir')
      mkdirSync(d, { mode: 0o755 })
      expect(() => createBusTranscript(d, () => {})).toThrow()
      expect(statSync(d).mode & 0o777).toBe(0o755)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a FIFO is refused without blocking', () => {
    const dir = tmp()
    try {
      const fifo = join(dir, 'pipe')
      expect(spawnSync('mkfifo', [fifo]).status).toBe(0)
      const start = Date.now()
      expect(() => createBusTranscript(fifo, () => {})).toThrow()
      expect(Date.now() - start).toBeLessThan(2000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a FIFO WITH a reader attached is still refused (the regular-file check, not just ENXIO)', async () => {
    const dir = tmp()
    try {
      const fifo = join(dir, 'pipe')
      expect(spawnSync('mkfifo', [fifo]).status).toBe(0)
      const reader = Bun.spawn(['sh', '-c', `exec cat "${fifo}" >/dev/null`])
      await new Promise(r => setTimeout(r, 300))
      try {
        expect(() => createBusTranscript(fifo, () => {})).toThrow('regular file')
      } finally {
        reader.kill()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('after rotation by rename, lines keep going to the renamed 0600 file', () => {
    const dir = tmp()
    try {
      const path = join(dir, 't.jsonl')
      const t = createBusTranscript(path, () => {})!
      t.record('in', env('one'))
      const rotated = join(dir, 't.jsonl.1')
      renameSync(path, rotated)
      writeFileSync(path, '')
      chmodSync(path, 0o644)
      t.record('in', env('two'))
      t.close()
      expect(lines(rotated).map(l => l.payload)).toEqual(['one', 'two'])
      expect(readFileSync(path, 'utf8')).toBe('')
      expect(statSync(rotated).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('recordBusToolResult (what was actually published)', () => {
  function withTranscript(fn: (t: ReturnType<typeof createBusTranscript>, path: string) => void) {
    const dir = tmp()
    try {
      const path = join(dir, 't.jsonl')
      const t = createBusTranscript(path, () => {})
      fn(t, path)
      t!.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const out = { id: 'o1', ts: '2026-12-20T22:00:00.000Z', from: 'luna', to: 'dehazer', kind: 'text_message', payload: { text: 'q' } }
  const reply = { id: 'r1', from: 'dehazer', to: 'luna', kind: 'result', in_reply_to: 'o1', payload: { text: 'a' } }
  const read = (path: string) => { try { return lines(path) } catch { return [] } }

  test('a successful request records the send (with its publish ts) and the waited reply', () => {
    withTranscript((t, path) => {
      recordBusToolResult(t, 'bus_request', { ok: true, envelope: out, reply })
      const [a, b] = read(path)
      expect(a).toMatchObject({ dir: 'out', envelope_id: 'o1', outcome: 'published', envelope_ts: '2026-12-20T22:00:00.000Z' })
      expect(b).toMatchObject({ dir: 'in', envelope_id: 'r1', from_claim: 'dehazer', in_reply_to: 'o1' })
    })
  })

  test('a timed-out request was still published, so it is recorded with that outcome', () => {
    withTranscript((t, path) => {
      recordBusToolResult(t, 'bus_request', { ok: false, timed_out: true, envelope: out })
      expect(read(path)).toEqual([expect.objectContaining({ dir: 'out', outcome: 'timed_out' })])
    })
  })

  test('a ledger-overflowed request was published, so it is recorded with that outcome', () => {
    withTranscript((t, path) => {
      recordBusToolResult(t, 'bus_request', { ok: false, error: 'claude_discord_adapter_ledger_overflow', envelope: out })
      expect(read(path)).toEqual([expect.objectContaining({ outcome: 'ledger_overflow' })])
    })
  })

  test('validation and publish failures carry an envelope but were never published: not recorded', () => {
    withTranscript((t, path) => {
      recordBusToolResult(t, 'bus_request', { ok: false, error: 'invalid_to', envelope: out })
      recordBusToolResult(t, 'bus_request', { ok: false, error: 'claude_discord_adapter_publish_failed', envelope: out })
      recordBusToolResult(t, 'bus_reply', { ok: false, error: 'stale_reply_token', envelope: out })
      expect(read(path)).toEqual([])
    })
  })

  test('a published bus_reply is recorded', () => {
    withTranscript((t, path) => {
      recordBusToolResult(t, 'bus_reply', { ok: true, envelope: { ...out, kind: 'result' } })
      expect(read(path)).toEqual([expect.objectContaining({ dir: 'out', kind: 'result', outcome: 'published' })])
    })
  })

  test('transcript off means nothing happens', () => {
    expect(() => recordBusToolResult(null, 'bus_request', { ok: true, envelope: out })).not.toThrow()
  })
})

describe('bus transcript writes (injected writer)', () => {
  // A writer that hands each call to `step`, which decides how much really lands.
  function harness(step: (call: number, length: number) => number | Error) {
    const dir = tmp()
    const path = join(dir, 't.jsonl')
    const logs: string[] = []
    let call = 0
    const real = (fd: number, buf: Buffer, off: number, len: number) => writeSync(fd, buf, off, len)
    const t = createBusTranscript(path, m => { logs.push(m) }, undefined, (fd, buf, off, len) => {
      const r = step(call++, len)
      if (r instanceof Error) throw r
      return r === 0 ? 0 : real(fd, buf, off, Math.min(r, len))
    })!
    return { t, path, logs, raw: () => readFileSync(path, 'utf8'), done: () => { t.close(); rmSync(dir, { recursive: true, force: true }) } }
  }

  test('short writes are continued until the whole line is out', () => {
    const h = harness(() => 7) // every write lands only 7 bytes
    try {
      h.t.record('in', env({ text: 'a fairly long payload that needs many short writes' }))
      h.t.record('in', env('two'))
      expect(lines(h.path).map(l => l.payload)).toEqual([{ text: 'a fairly long payload that needs many short writes' }, 'two'])
      expect(h.logs).toEqual([])
    } finally { h.done() }
  })

  test('a failure is logged once per burst, and again after a success', () => {
    const fail = new Set([0, 1, 2, 4])
    const h = harness(c => fail.has(c) ? Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' }) : 1 << 20)
    try {
      h.t.record('in', env('a')) // call 0 fails -> logged
      h.t.record('in', env('b')) // call 1 fails -> silent
      h.t.record('in', env('c')) // call 2 fails -> silent
      h.t.record('in', env('d')) // call 3 ok   -> burst over
      h.t.record('in', env('e')) // call 4 fails -> logged again
      expect(h.logs.length).toBe(2)
      expect(h.logs[0]).toContain('EAGAIN')
      expect(lines(h.path).map(l => l.payload)).toEqual(['d'])
    } finally { h.done() }
  })

  test('a write with no progress is a failure, not an infinite loop', () => {
    const h = harness(() => 0)
    try {
      expect(() => h.t.record('in', env('a'))).not.toThrow()
      expect(h.logs.length).toBe(1)
      expect(h.logs[0]).toContain('no progress')
    } finally { h.done() }
  })

  test('a line torn mid-write is terminated so the next line stays parseable', () => {
    // call 0: 10 bytes land; call 1: EAGAIN -> line 'a' torn. Then everything lands.
    const h = harness(c => c === 0 ? 10 : c === 1 ? new Error('EAGAIN') : 1 << 20)
    try {
      h.t.record('in', env('a'))
      h.t.record('in', env('b'))
      h.t.record('in', env('c'))
      const raw = h.raw().split('\n')
      expect(raw[0].length).toBe(10) // the torn fragment, on its own line
      expect(JSON.parse(raw[1]).payload).toBe('b')
      expect(JSON.parse(raw[2]).payload).toBe('c')
      expect(raw[3]).toBe('')
    } finally { h.done() }
  })

  test('a line torn before a restart is terminated by the next session', () => {
    const dir = tmp()
    try {
      const path = join(dir, 't.jsonl')
      writeFileSync(path, '{"ts":"x","dir":"in","payl')
      const t = createBusTranscript(path, () => {})!
      t.record('in', env('after'))
      t.close()
      const raw = readFileSync(path, 'utf8').split('\n')
      expect(raw[0]).toBe('{"ts":"x","dir":"in","payl')
      expect(JSON.parse(raw[1]).payload).toBe('after')
      // and a clean file gets no blank line
      const t2 = createBusTranscript(path, () => {})!
      t2.record('in', env('next'))
      t2.close()
      expect(readFileSync(path, 'utf8').split('\n').filter(l => l === '').length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
