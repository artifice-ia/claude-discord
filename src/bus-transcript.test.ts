import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBusTranscript } from './bus-transcript'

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

  test('a write failure is logged once and never throws', () => {
    const dir = tmp()
    try {
      const logs: string[] = []
      const t = createBusTranscript(join(dir, 'missing-dir', 't.jsonl'), m => { logs.push(m) })!
      expect(() => { t.record('in', env('a')); t.record('in', env('b')) }).not.toThrow()
      expect(logs.length).toBe(1)
      expect(logs[0]).toContain('bus transcript write failed')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
