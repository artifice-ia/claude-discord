/**
 * Bus-only mode: no DISCORD_BOT_TOKEN + FLEET_BUS_DISABLED=0.
 *
 * For a bus-only agent (Fernando's workstation session "dehazer", 2026-12-20):
 * its only peer surface is the fleet bus. These tests spawn the real server.ts
 * over stdio and speak MCP to it, because the properties are about the process
 * as Claude Code sees it: which tools are offered, which capabilities are
 * declared, whether Discord is touched at all, and whether a dead bus is loud.
 *
 * Hermetic: throwaway HOME and state dir, an in-memory dedup store, and a NATS
 * URL on a port nothing listens on (the supervisor retries; startup must not
 * wait on it).
 */

import { describe, expect, test } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SERVER = join(import.meta.dir, '..', 'server.ts')
const BUS_TOOLS = ['bus_history', 'bus_reply', 'bus_request', 'bus_status']
const DISCORD_TOOLS = ['download_attachment', 'edit_message', 'fetch_messages', 'react', 'reply']

function makeHome(withToken = true): string {
  const home = mkdtempSync(join(tmpdir(), 'artifice-busonly-'))
  const claude = join(home, '.claude')
  spawnSync('mkdir', ['-p', claude, join(home, 'state')])
  if (withToken) writeFileSync(join(claude, 'fleet-bus-token-dehazer'), 'unused-password\n')
  writeFileSync(join(claude, 'fleet-manifest.yaml'), 'bot_names:\n  - dehazer\n  - deet\n')
  return home
}

function baseEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    DISCORD_STATE_DIR: join(home, 'state'),
    CLAUDE_CONFIG_DIR: join(home, 'claude-config'),
  }
}

function busEnv(home: string): Record<string, string> {
  return {
    ...baseEnv(home),
    FLEET_BUS_DISABLED: '0',
    FLEET_BUS_USER: 'dehazer',
    FLEET_BUS_URL: 'nats://127.0.0.1:1', // nothing listens; the supervisor retries
    FLEET_BUS_MANIFEST_PATH: join(home, '.claude', 'fleet-manifest.yaml'),
    FLEET_BUS_AUDIT_LOG_PATH: join(home, '.claude', 'fleet-bus-log.jsonl'),
    FLEET_BUS_DEDUP_STORE_PATH: ':memory:',
  }
}

type Rpc = { id?: number; result?: any; error?: any }

/** Start server.ts, run an MCP initialize + the given requests, return responses and stderr. */
async function mcpSession(env: Record<string, string>, requests: { method: string; params?: any }[]) {
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', d => { stdout += d })
  child.stderr.on('data', d => { stderr += d })
  const responses = new Map<number, Rpc>()
  const waitFor = async (id: number, ms = 15000) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue
        try {
          const msg = JSON.parse(line) as Rpc
          if (msg.id !== undefined) responses.set(msg.id, msg)
        } catch {}
      }
      if (responses.has(id)) return responses.get(id)!
      if (child.exitCode !== null) break
      await new Promise(r => setTimeout(r, 50))
    }
    throw new Error(`no response for id ${id}; exit=${child.exitCode}; stderr=${stderr}`)
  }
  const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + '\n')
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' },
    } })
    const init = await waitFor(1)
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const out: Rpc[] = [init]
    let id = 2
    for (const r of requests) {
      send({ jsonrpc: '2.0', id, method: r.method, params: r.params ?? {} })
      out.push(await waitFor(id))
      id++
    }
    // Let any deferred startup work (login, bus IIFE) run before judging stderr.
    await new Promise(r => setTimeout(r, 1500))
    return { out, stderr, exitCode: child.exitCode }
  } finally {
    child.kill('SIGKILL')
  }
}

describe('bus-only mode', () => {
  test('starts without a Discord token and offers only the bus tools', async () => {
    const home = makeHome()
    try {
      const { out, stderr, exitCode } = await mcpSession(busEnv(home), [{ method: 'tools/list' }])
      expect(exitCode).toBeNull()
      expect(stderr).toContain('bus-only mode')
      expect(stderr).not.toContain('DISCORD_BOT_TOKEN required')
      expect(stderr).not.toContain('login failed')
      expect(stderr).not.toContain('gateway connected')
      const names = (out[1].result.tools as { name: string }[]).map(t => t.name).sort()
      expect(names).toEqual(BUS_TOOLS)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 30000)

  test('declares the channel but NOT the permission relay, and says it has no Discord', async () => {
    const home = makeHome()
    try {
      const { out } = await mcpSession(busEnv(home), [])
      const caps = out[0].result.capabilities
      expect(caps.experimental['claude/channel']).toBeDefined()
      expect(caps.experimental['claude/channel/permission']).toBeUndefined()
      expect(out[0].result.instructions).toContain('Bus-only mode')
      expect(out[0].result.instructions).not.toContain('reply tool')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 30000)

  test('a Discord tool called anyway is refused, not attempted', async () => {
    const home = makeHome()
    try {
      const { out } = await mcpSession(busEnv(home), [
        { method: 'tools/call', params: { name: 'reply', arguments: { chat_id: '1', text: 'hi' } } },
      ])
      expect(out[1].result.isError).toBe(true)
      expect(out[1].result.content[0].text).toContain('bus-only mode has no Discord')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 30000)

  test('a bus that cannot start is fatal, not a silent zombie', () => {
    const home = makeHome(false) // no token file
    try {
      const result = spawnSync(process.execPath, [SERVER], {
        encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL', env: busEnv(home),
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('fatal: bus-only mode and FleetBus failed to start')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 15000)

  test('a pending pairing approval marker is left alone (no Discord fetch, no delete)', async () => {
    const home = makeHome()
    try {
      const approved = join(home, 'state', 'approved')
      spawnSync('mkdir', ['-p', approved])
      const marker = join(approved, '123456789012345678')
      writeFileSync(marker, '987654321098765432')
      // The approvals poll runs every 5 s in non-static mode; outlive one tick.
      const child = spawn(process.execPath, [SERVER], { env: busEnv(home), stdio: ['pipe', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      await new Promise(r => setTimeout(r, 7000))
      child.kill('SIGKILL')
      expect(existsSync(marker)).toBe(true)
      expect(stderr).not.toContain('approval')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 20000)

  test('an unreachable broker is retried, not fatal (a broker blip must not kill the agent)', async () => {
    const home = makeHome()
    try {
      const child = spawn(process.execPath, [SERVER], { env: busEnv(home), stdio: ['pipe', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      await new Promise(r => setTimeout(r, 6000))
      const alive = child.exitCode === null
      child.kill('SIGKILL')
      expect(alive).toBe(true)
      expect(stderr).not.toContain('fatal')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 20000)

  test('no token and no bus opt-in still refuses to start', () => {
    const home = makeHome()
    try {
      const result = spawnSync(process.execPath, [SERVER], {
        encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL', env: baseEnv(home),
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('DISCORD_BOT_TOKEN required')
      expect(result.stderr).toContain('FLEET_BUS_DISABLED=0')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 15000)

  test('with a token, all Discord tools are still listed (default mode unchanged)', async () => {
    const home = makeHome()
    try {
      const { out } = await mcpSession(
        { ...busEnv(home), DISCORD_BOT_TOKEN: 'not-a-real-token' },
        [{ method: 'tools/list' }],
      )
      const names = (out[1].result.tools as { name: string }[]).map(t => t.name)
      for (const tool of [...DISCORD_TOOLS, ...BUS_TOOLS]) expect(names).toContain(tool)
      expect(out[0].result.capabilities.experimental['claude/channel/permission']).toBeDefined()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 30000)
})
