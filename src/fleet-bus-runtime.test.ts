/**
 * BusRuntime integration test — proves the plugin-side supervisor loop,
 * config plumbing, and injection callback actually execute end-to-end with
 * a mocked NATS connection. This is the runtime-safety net that
 * `bun build --outdir` alone does not provide (see
 * [[feedback_bun_build_not_runtime_safe]]).
 *
 * We DO NOT hit the live norstar NATS — a second "luna" identity would
 * collide with the primary Luna session's heartbeat + subscriptions.
 */

import { describe, expect, test } from 'bun:test'
import { JSONCodec, type Msg, type NatsConnection } from 'nats'
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BusRuntime, DurableEnvelopeDedupStore, type BusRuntimeConfig } from './fleet-bus-wiring'
import type { Envelope, FleetBusSessionEvent } from '@artifice-ia/fleet-bus'

const jc = JSONCodec()

interface FakeSubscription {
  subject: string
  push: (msg: Msg) => void
  unsubscribe: () => void
}

class FakeNatsConnection {
  publishes: Array<{ subject: string; envelope: unknown }> = []
  subscribed: string[] = []
  private closed_ = false
  private readonly closedResolve: () => void
  readonly closedPromise: Promise<void>
  private readonly subscriptions: FakeSubscription[] = []

  constructor() {
    let resolve: () => void = () => {}
    this.closedPromise = new Promise<void>(r => { resolve = r })
    this.closedResolve = resolve
  }

  publish(subject: string, data: Uint8Array): void {
    if (this.closed_) throw new Error('closed')
    this.publishes.push({ subject, envelope: jc.decode(data) })
  }

  subscribe(subject: string): { unsubscribe: () => void; [Symbol.asyncIterator]: () => AsyncIterator<Msg> } {
    this.subscribed.push(subject)
    const queue: Msg[] = []
    let notify: (() => void) | null = null
    let done = false
    const self = this
    const push = (msg: Msg): void => {
      queue.push(msg)
      const n = notify
      notify = null
      n?.()
    }
    const unsubscribe = (): void => {
      done = true
      const n = notify
      notify = null
      n?.()
    }
    this.subscriptions.push({ subject, push, unsubscribe })
    return {
      unsubscribe,
      [Symbol.asyncIterator](): AsyncIterator<Msg> {
        return {
          async next(): Promise<IteratorResult<Msg>> {
            while (queue.length === 0) {
              if (done || self.closed_) return { value: undefined as unknown as Msg, done: true }
              await new Promise<void>(r => { notify = r })
            }
            return { value: queue.shift()!, done: false }
          },
        }
      },
    }
  }

  isClosed = (): boolean => this.closed_
  close = async (): Promise<void> => { this.markClosed() }
  drain = async (): Promise<void> => { this.markClosed() }
  closed = (): Promise<void> => this.closedPromise
  status = (): AsyncIterable<unknown> => (
    { [Symbol.asyncIterator]: (): AsyncIterator<unknown> => ({ next: (): Promise<IteratorResult<unknown>> => new Promise(() => {}) }) }
  )

  push(subject: string, envelope: unknown): void {
    const msg = { subject, data: jc.encode(envelope) } as Msg
    for (const sub of this.subscriptions) {
      if (sub.subject === subject) sub.push(msg)
    }
  }

  markClosed(): void {
    if (this.closed_) return
    this.closed_ = true
    for (const sub of this.subscriptions) sub.unsubscribe()
    this.closedResolve()
  }
}

function writeManifest(path: string, names: string[]): void {
  writeFileSync(path, `version: 1\nbot_names:\n${names.map(n => `  - ${n}`).join('\n')}\n`)
}

/**
 * Poll-until — time-bounded wait for a boolean predicate. Used instead of a
 * fixed `setTimeout` so a genuine regression fails the test quickly (the
 * timeout expires) rather than hiding behind a padded sleep.
 */
async function waitFor(predicate: () => boolean, timeoutMs = 500, intervalMs = 5): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(r => setTimeout(r, intervalMs))
  }
  if (!predicate()) throw new Error(`waitFor: predicate never became true within ${timeoutMs}ms`)
}

function makeConfig(overrides: Partial<BusRuntimeConfig>, manifestPath: string, auditLogPath: string): BusRuntimeConfig {
  return {
    botName: 'luna',
    password: 'unused',
    url: 'nats://unused',
    mode: 'primary',
    pluginVersion: '0.0.0-test',
    manifestPath,
    auditLogPath,
    // `:memory:` rather than a file beside the audit log. These tests exercise
    // the supervisor and injection wiring, never durability across processes,
    // and yugo Release 2 refuses a file-backed store without an
    // operator-attested verification record (SPEC-26 §8.2) — which a test must
    // not mint for itself. `openVerifiedStore` still accepts `:memory:` without
    // a record, so this is the library's own supported no-durability mode.
    dedupStore: new DurableEnvelopeDedupStore(':memory:'),
    subscribeBroadcast: false,
    heartbeatIntervalMs: 20,
    supervisorSleepMs: 10,
    // Peer sets aren't exercised by the runtime supervisor — only the
    // bus_request handler in server.ts reads them. Empty defaults keep the
    // runtime tests focused on transport/injection concerns.
    codexBots: new Set<string>(),
    claudeBots: new Set<string>(),
    logger: () => {},
    injectIntoSession: async () => {},
    manifestCheckIntervalMs: 0,
    ...overrides,
  }
}

describe('BusRuntime supervisor + wiring (cold-boot runtime smoke)', () => {
  test('supervisor connects, publishes a heartbeat, and shuts down cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-bus-runtime-'))
    const manifestPath = join(dir, 'manifest.yaml')
    writeManifest(manifestPath, ['luna', 'ohm'])
    const nc = new FakeNatsConnection()
    const runtime = new BusRuntime(
      makeConfig({ connectFn: async () => nc as unknown as NatsConnection }, manifestPath, join(dir, 'audit.jsonl')),
    )
    runtime.start()
    // Wait long enough for connect + at least two heartbeat intervals.
    await new Promise(r => setTimeout(r, 80))
    // Heartbeat published on fleet.luna.status.
    const statusPubs = nc.publishes.filter(p => p.subject === 'fleet.luna.status')
    expect(statusPubs.length).toBeGreaterThanOrEqual(1)
    expect((statusPubs[0]!.envelope as Envelope).kind).toBe('status_heartbeat')
    // Subscriptions established for request/result/status (primary mode).
    expect(nc.subscribed).toContain('fleet.luna.request')
    expect(nc.subscribed).toContain('fleet.luna.result')
    expect(nc.subscribed).toContain('fleet.luna.status')
    await runtime.stop()
  })

  test('supervisor delivers an inbound request through injectIntoSession with baton meta', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-bus-runtime-'))
    const manifestPath = join(dir, 'manifest.yaml')
    writeManifest(manifestPath, ['luna', 'ohm'])
    const nc = new FakeNatsConnection()
    const events: Array<{ frameMeta: Record<string, string>; event: FleetBusSessionEvent }> = []
    const runtime = new BusRuntime(
      makeConfig(
        {
          injectIntoSession: async (frame, event) => {
            events.push({ frameMeta: frame.meta, event })
          },
          connectFn: async () => nc as unknown as NatsConnection,
        },
        manifestPath,
        join(dir, 'audit.jsonl'),
      ),
    )
    runtime.start()
    await new Promise(r => setTimeout(r, 40))
    const inbound: Envelope = {
      envelope_version: 1,
      id: 'env-inject',
      from: 'ohm',
      to: 'luna',
      kind: 'pr_review_request',
      ts: new Date().toISOString(),
      payload: { pr: 42 },
      root_id: 'root-inject',
      origin: 'ohm',
      owner: 'ohm',
      hops: 0,
    }
    nc.push('fleet.luna.request', inbound)
    await waitFor(() => events.length === 1)
    expect(events.length).toBe(1)
    expect(events[0]!.frameMeta.env_id).toBe('env-inject')
    expect(events[0]!.frameMeta.from_claim).toBe('ohm')
    expect(events[0]!.frameMeta.root_id).toBe('root-inject')
    expect(events[0]!.frameMeta.origin).toBe('ohm')
    expect(events[0]!.frameMeta.owner).toBe('ohm')
    expect(events[0]!.frameMeta.hops).toBe('0')
    // A request injection ALWAYS carries an attempt token; only the unsolicited
    // and late-reply paths pass null. Assert that first, then compare — rather
    // than casting the nullability away, which would erase the exact
    // distinction the reply_token contract exists to enforce.
    expect(typeof events[0]!.event.replyToken).toBe('string')
    expect(events[0]!.frameMeta.reply_token).toBe(events[0]!.event.replyToken!)
    // Runtime state reflects delivery.
    expect(runtime.injectionsDelivered).toBe(1)
    expect(runtime.lastInjectionTs).toBeTruthy()
    await runtime.stop()
  })

  test('null reply token cannot mutate or publish for a live claim', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-bus-runtime-'))
    const manifestPath = join(dir, 'manifest.yaml')
    writeManifest(manifestPath, ['luna', 'ohm'])
    const nc = new FakeNatsConnection()
    let event: FleetBusSessionEvent | undefined
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const runtime = new BusRuntime(makeConfig({
      connectFn: async () => nc as unknown as NatsConnection,
      injectIntoSession: async (_frame, incoming) => { event = incoming; await gate },
    }, manifestPath, join(dir, 'audit.jsonl')))
    runtime.start()
    await waitFor(() => runtime.state === 'connected')
    await waitFor(() => nc.subscribed.includes('fleet.luna.request'))
    nc.push('fleet.luna.request', {
      envelope_version: 1, id: 'env-live-claim', from: 'ohm', to: 'luna',
      kind: 'text_message', ts: new Date().toISOString(), payload: {},
    })
    await waitFor(() => event !== undefined)
    const before = nc.publishes.length
    const result = runtime.bus.publishReply(event!.reqId, { denied: true }, 'result', null)
    expect(result).toMatchObject({ ok: false, error: 'claude_discord_adapter_reply_token_mismatch' })
    expect(nc.publishes).toHaveLength(before)
    release()
    await runtime.stop()
  })

  test('statusSnapshot exposes counters, mode, and rate-limit fields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-bus-runtime-'))
    const manifestPath = join(dir, 'manifest.yaml')
    writeManifest(manifestPath, ['luna'])
    const nc = new FakeNatsConnection()
    const runtime = new BusRuntime(
      makeConfig(
        { mode: 'publish-only', connectFn: async () => nc as unknown as NatsConnection },
        manifestPath,
        join(dir, 'audit.jsonl'),
      ),
    )
    runtime.start()
    await waitFor(() => runtime.state === 'connected')
    const snap = runtime.statusSnapshot()
    expect(snap.state).toBe('connected')
    expect(snap.mode).toBe('publish-only')
    expect(snap.bot_name).toBe('luna')
    expect(snap.manifest_size).toBe(1)
    expect(snap.injections_delivered).toBe(0)
    expect(snap.injections_failed).toBe(0)
    const rl = snap.rate_limits as { per_from: unknown; per_subject: unknown; per_session_inject: unknown }
    expect(rl.per_from).toBeTruthy()
    expect(rl.per_subject).toBeTruthy()
    expect(rl.per_session_inject).toBeTruthy()
    await runtime.stop()
  })

  test('state stays "starting" while connectFn is pending — no eager flip', async () => {
    // Mutation witness for Ohm PR #23 round-3 blocker + issue #24. Prior
    // behavior called `markConnected()` right after `start()` returned, so
    // `bus_status.state` reported 'connected' before nats.js had actually
    // handed the runtime a live NatsConnection. A health check reading
    // bus_status during a full outage saw green. Now the state transitions
    // are driven from inside a wrapped connectFn — proof it's still
    // 'starting' while that promise is pending.
    const dir = mkdtempSync(join(tmpdir(), 'fleet-bus-runtime-'))
    const manifestPath = join(dir, 'manifest.yaml')
    writeManifest(manifestPath, ['luna'])
    let release: () => void = () => {}
    const gate = new Promise<void>(r => { release = r })
    const runtime = new BusRuntime(
      makeConfig(
        {
          connectFn: async () => {
            await gate
            return new FakeNatsConnection() as unknown as NatsConnection
          },
        },
        manifestPath,
        join(dir, 'audit.jsonl'),
      ),
    )
    // Before start(): still 'starting' — the initial state, not 'connected'.
    expect(runtime.state).toBe('starting')
    runtime.start()
    // Give the microtask queue a chance to run the supervisor loop's first
    // tick. The connect promise is still pending, so state must not flip.
    await new Promise(r => setTimeout(r, 20))
    expect(runtime.state).toBe('starting')
    expect(runtime.statusSnapshot().state).toBe('starting')
    // Release the gate — connect resolves, state must now flip.
    release()
    await waitFor(() => runtime.state === 'connected')
    expect(runtime.state).toBe('connected')
    await runtime.stop()
  })

  test('state flips to "connected" only after connectFn resolves', async () => {
    // Positive path — the state DOES transition once the connection is up.
    // Pairs with the "state stays starting" test to prove BOTH sides of the
    // conditional in the wrapped connectFn.
    const dir = mkdtempSync(join(tmpdir(), 'fleet-bus-runtime-'))
    const manifestPath = join(dir, 'manifest.yaml')
    writeManifest(manifestPath, ['luna'])
    const nc = new FakeNatsConnection()
    const runtime = new BusRuntime(
      makeConfig(
        { connectFn: async () => nc as unknown as NatsConnection },
        manifestPath,
        join(dir, 'audit.jsonl'),
      ),
    )
    expect(runtime.state).toBe('starting')
    runtime.start()
    await waitFor(() => runtime.state === 'connected')
    expect(runtime.state).toBe('connected')
    // Heartbeat should have been published at least once too — sanity that
    // the state flip lines up with observable transport activity.
    await waitFor(() => nc.publishes.some(p => p.subject === 'fleet.luna.status'))
    await runtime.stop()
  })

  test('state flips to "error" if bus.run() rejects unrecoverably', async () => {
    // Mutation witness for the error branch on the supervisor promise. The
    // package's `run()` normally catches per-connect failures and retries, so
    // this branch fires only for genuinely broken supervisor state — but the
    // handler must exist so we don't sit in 'starting' forever if it does.
    // Removing the `error =>` handler in BusRuntime.start() flips this test
    // to red (state stuck at 'starting', timeout in waitFor).
    const dir = mkdtempSync(join(tmpdir(), 'fleet-bus-runtime-'))
    const manifestPath = join(dir, 'manifest.yaml')
    writeManifest(manifestPath, ['luna'])
    const runtime = new BusRuntime(
      makeConfig({}, manifestPath, join(dir, 'audit.jsonl')),
    )
    // Force run() to reject deterministically without touching transport.
    runtime.bus.run = async () => { throw new Error('boom: supervisor exploded') }
    runtime.start()
    await waitFor(() => runtime.state === 'error')
    expect(runtime.state).toBe('error')
    expect(runtime.lastError ?? '').toContain('boom: supervisor exploded')
    expect(runtime.statusSnapshot().state).toBe('error')
    await runtime.stop()
  })

  test('publish-only mode skips subscriptions AND heartbeat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-bus-runtime-'))
    const manifestPath = join(dir, 'manifest.yaml')
    writeManifest(manifestPath, ['luna'])
    const nc = new FakeNatsConnection()
    const runtime = new BusRuntime(
      makeConfig(
        { mode: 'publish-only', connectFn: async () => nc as unknown as NatsConnection },
        manifestPath,
        join(dir, 'audit.jsonl'),
      ),
    )
    runtime.start()
    await new Promise(r => setTimeout(r, 60))
    expect(nc.subscribed).toEqual([])
    expect(nc.publishes.filter(p => p.subject.endsWith('.status'))).toEqual([])
    await runtime.stop()
  })
})

test('status reports audited manifest additions and removals without reconstructing runtime', () => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-manifest-'))
  const manifestPath = join(dir, 'manifest.yaml')
  const auditLogPath = join(dir, 'audit.jsonl')
  writeManifest(manifestPath, ['luna'])
  utimesSync(manifestPath, 1000, 1000)
  const runtime = new BusRuntime(makeConfig({}, manifestPath, auditLogPath))
  expect(runtime.statusSnapshot().manifest_names).toEqual(['luna'])
  writeManifest(manifestPath, ['luna', 'ion'])
  utimesSync(manifestPath, 1001, 1001)
  expect(runtime.statusSnapshot().manifest_names).toEqual(['ion', 'luna'])
  writeManifest(manifestPath, ['luna'])
  utimesSync(manifestPath, 1002, 1002)
  expect(runtime.statusSnapshot()).toMatchObject({ manifest_names: ['luna'], manifest_size: 1,
    manifest_path: manifestPath, manifest_mtime_ms: 1002000 })
  writeFileSync(manifestPath, 'bot_names: [')
  utimesSync(manifestPath, 1003, 1003)
  expect(runtime.statusSnapshot().manifest_names).toEqual(['luna'])
  const audit = readFileSync(auditLogPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(audit.filter(e => e.reason === 'fleet_manifest_loaded')).toHaveLength(3)
  expect(audit.filter(e => e.reason === 'fleet_manifest_reload_failed')).toHaveLength(1)
})

describe('BusRuntime onSupervisorExit (bus-only fatal hook, PR #56)', () => {
  function runtimeWith(run: () => Promise<void>, onSupervisorExit: (o: 'clean' | 'error', e?: unknown) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-bus-exit-'))
    const manifestPath = join(dir, 'manifest.yaml')
    writeManifest(manifestPath, ['luna'])
    const runtime = new BusRuntime(makeConfig({ onSupervisorExit }, manifestPath, join(dir, 'audit.jsonl')))
    ;(runtime.bus as unknown as { run: () => Promise<void> }).run = run
    return runtime
  }

  test('an unrecoverable supervisor rejection fires the hook with the error', async () => {
    const seen: [string, unknown][] = []
    const runtime = runtimeWith(() => Promise.reject(new Error('boom')), (o, e) => { seen.push([o, e]) })
    runtime.start()
    await new Promise(r => setTimeout(r, 20))
    expect(seen.length).toBe(1)
    expect(seen[0][0]).toBe('error')
    expect(String(seen[0][1])).toContain('boom')
    expect(runtime.state).toBe('error')
  })

  test('a supervisor that resolves on its own fires the hook as clean', async () => {
    const seen: string[] = []
    const runtime = runtimeWith(() => Promise.resolve(), o => { seen.push(o) })
    runtime.start()
    await new Promise(r => setTimeout(r, 20))
    expect(seen).toEqual(['clean'])
  })

  test('a deliberate stop() never fires the hook', async () => {
    const seen: string[] = []
    let finish!: () => void
    const runtime = runtimeWith(() => new Promise<void>(r => { finish = r }), o => { seen.push(o) })
    ;(runtime.bus as unknown as { stop: () => Promise<void> }).stop = async () => { finish() }
    runtime.start()
    await runtime.stop()
    await new Promise(r => setTimeout(r, 20))
    expect(seen).toEqual([])
  })
})

