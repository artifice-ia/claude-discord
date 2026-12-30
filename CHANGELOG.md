# Changelog

## 0.13.5

- `vec` moves from the default `FLEET_CODEX_BOTS` to `FLEET_CLAUDE_BOTS`: Vec now runs Claude Code, so text messages to Vec carry the `bus_reply` hint instead of the `<BUS>` one.

## 0.13.4

- The context tracker counts all models of the 5 family against 400k, the size Claude Code compacts them at by default (it was 1M for all but claude-opus-5-5).

## 0.13.3

- The context tracker knows that claude-opus-5-5 has a 400k window. The `claude-opus-5` prefix gave it 1M, so the ctx % in the footer read 2.5 times too low (21% where `/context` said 54%).

## 0.13.2

- The reply guard and the Stop forwarder no longer take messages from other channel plugins (such as Momento) for Discord messages. The guard blocked the end of every such turn with "A Discord message is unanswered". They are told apart by `origin.server`, which Claude Code sets. The forwarder stays silent in any session where another channel took part, in either order, including messages that arrive mid-turn (Claude Code records those as `queued_command` attachments, which it used to miss). It also needs `origin.server` to prove that the trigger came from Discord, and stays silent when something was typed in the terminal during the turn.

## 0.13.1

- Bus transcript writes each line whole: short writes on the nonblocking descriptor are continued, a write that makes no progress is a failure (not a spin), and a line torn by a mid-line failure (or left torn before a restart, detected from the last byte at open) is terminated so the next line stays parseable. Tests drive these through an injected writer, including log-once-per-burst (Myc, PR #57 follow-up).
- `dehazer` joins the default `FLEET_CLAUDE_BOTS`, so text messages to it carry the `bus_reply` MCP-tool hint instead of the protocol-neutral one.

## 0.13.0

- Optional bus transcript (`FLEET_BUS_TRANSCRIPT_PATH`, off by default): a 0600 JSONL record of accepted inbound and published outbound envelopes, with sender claim, routing, and payload capped at 16 KB. The audit log stays metadata-only. For local viewers such as dehazer's bus widget.

## 0.12.0

- Bus-only mode: with `DISCORD_BOT_TOKEN` unset and `FLEET_BUS_DISABLED=0`, the plugin skips the Discord login, lists and accepts only the bus tools, and declares the channel capability without the Discord-authenticated permission relay. A bus that cannot start is fatal in this mode. Without a token and without the bus opt-in, startup still refuses. For bus-only agents such as Fernando's workstation session (dehazer).
- `@discordjs/opus` moves to `optionalDependencies` at `^0.11.0`. 0.9.0 has no prebuild for current Node, and its source build fails on newer GCC (`-Wincompatible-pointer-types` is now an error), which broke `bun install`, and with it CI and plugin startup, on current toolchains. It is only an optional voice encoder for `prism-media` and `@discordjs/voice`, so a failed native build must not block installation, least of all on bus-only machines.

## 0.11.1

- Audit manifest trust snapshots and reload changed allowlists without restarting the bus runtime.
- Report manifest names, path, and loaded mtime in bus_status and rejected sender claims in audit logs.

## 0.11.0

Five security reviews (Ohm, three rounds; Deet, two), five real leaks reproduced in
canaries and closed. What shipped is substantially more than the compaction-entry fix
that opened this branch. Accurate record:

### Security: three leaks reproduced and closed

**Leak 1 — Named-tag terminal paste** (Ohm's P1 on 1260439):
The backward scan inferred harness provenance from XML tag names alone
(`<bash-stdout>`, `<command-name>`, etc.). A human can paste those same bytes in the
terminal. A `discordReplyState` scan that skipped them would see no intervening entry,
find the Discord trigger, and the forwarder would POST the pasted content to Discord.

**Leak 2 — Pasted bus-frame wrapper** (Ohm's P1 on e60a86f):
`isBusFrame` inspected tag attributes in message text only. A human pasting
`<channel source="plugin:artifice-discord..." source="fleet-bus">private</channel>`
caused `classifyEntry` to return `{ class:'harness', evidence:'structural' }`.
`unknownEntries` was empty, and the forwarder POSTed the canary.

**Leak 3 — Text-fallback trigger** (Deet's flag on 5c3fec2):
`discordReplyState` tested provenance a second time in the scan:
`if (e.origin?.kind === 'channel' || t.includes('source="plugin:artifice-discord..."'))`.
A terminal entry with `origin.kind='human'` (proven non-Discord by the runtime)
became the Discord trigger when its text contained the plugin source string. The forwarder
posted `CANARY-AFTER-REAL-LEAK` in the regression canary.

### Fix: three-outcome classifier, two tiers of evidence, origin-first provenance

`classifyEntry(entry)` now returns `{ class, evidence, channel? }`:

- **`class`**: `'harness'` | `'human'` | `'unknown'`. One classification per entry; never
  re-derived.
- **`evidence`**: `'structural'` (runtime field the harness sets, unforgeable by typing) |
  `'textual'` (tag matched in content text; a human could paste the same bytes).
- **`channel: 'discord'`**: present only when provenance is proven and the entry is a
  Discord channel message (not fleet-bus). Absent on terminal turns, regardless of text.

`origin.kind` is set by the Claude Code runtime, not user-authored text. All text
inspection of channel content runs as a sub-discriminator **inside** the
`origin.kind === 'channel'` branch only.

Consumers treat the two evidence tiers differently:
- **Guard**: triggers on `discord_no_reply`. Skips structural-harness. Blocks on
  textual-harness, unknown, and non-Discord human entries (all → `unknownEntries`).
- **Forwarder**: refuses delivery when `unknownEntries` is non-empty. This closes all
  three leaks: the forwarder refuses unless every entry in the scan window has proven,
  structural, non-Discord provenance.

### Documented behavior change: terminal turns no longer terminate the scan

Previously, a non-Discord human entry terminated the backward scan (`break`), returning
`not_discord`. Now it adds to `unknownEntries` and the scan continues looking for an
older unanswered Discord message.

Trade: the guard can now block on a Discord message older than the most recent human
turn. No leak occurs — the terminal entry is in `unknownEntries`, so the forwarder
withholds delivery. Test 7 renamed and updated to document this explicitly. The module
header carries a full written justification.

### Tests

183/183 pass. New tests:
- Ohm's three canaries (bash-stdout paste, task-notification, command-message) — all
  refuse delivery.
- Pasted bus-frame wrapper without `origin` — guard blocks, forwarder refuses.
- Deet's probe: entry with `origin.kind='human'` and plugin source text, alone — guard
  returns `not_discord`; mutation restoring the `||` fallback causes this test to fail.
- Same paste after a real Discord message — Discord is trigger, forwarder refuses
  (paste in `unknownEntries`).
- Old-transcript Discord entry (no `origin`) — guard blocks, forwarder refuses (textual
  trigger lands in `unknownEntries`).

Fixtures from real transcript entries (34e5b924, 239e14bd).
Census (`scripts/classify-census.cjs`): unknown = 0 on both transcripts; header updated
to clarify PROVES coverage, NOT exclusivity.

### Other

- `discord-stop-guard.js` block message updated: now states explicitly that the forwarder
  may also refuse to deliver closing text, so the model does not assume the fallback
  covers silence.

## 0.10.4

- **New hook `discord-loop-tick.js` (PostToolUse).** When the model calls
  `ScheduleWakeup` or `CronCreate`, the hook posts a tick announcement to
  `persona.loops_channel`. If the key is absent in persona.md frontmatter the
  hook exits silently, so bots without a loops channel are unaffected.

  For `ScheduleWakeup`: a noop-false tick posts a new Discord message (phone
  notification). A noop-true tick edits the previous message for that loop and
  shows a streak count (`quiet x3`), because edits carry no push notification.
  Loop identity is derived from `sha256(session_id + ":" + prompt).slice(0, 12)`;
  including the session_id ensures a restarted session starts fresh state rather
  than inheriting a stale quiet streak from a previous run.

  For `CronCreate`: posts a single announcement with the cron expression and the
  first line of the prompt.

  Per-loop state (message id, streak) is kept in `/tmp/artifice-loop-tick-<id>.json`.

  **Known limitation: cron ticks (loops fired by `CronCreate`, not by
  `ScheduleWakeup`) never call a scheduling tool, so this hook cannot observe
  them. Those ticks are invisible to this increment. A second increment can
  address them separately — for example via a dedicated cron job or a different
  hook event.**

  `src/discord-loop-tick.test.ts` pins: noop-false posts once; noop-true edits
  and does not post; three consecutive quiet ticks produce one message and a
  streak of 3; missing loops_channel is a clean silent exit; non-scheduling
  tools produce no request; CronCreate posts one announcement. All silence
  assertions paired with clean-exit checks and positive controls.

## 0.10.3

- Make the Discord reply guard own the first Stop; forward only after its one-block retry is exhausted.
- Share transcript turn identity between Stop hooks and scope the guard to the payload transcript.
- Fix bus-frame false trigger: fleet-bus frames now skipped (continue) in both backward scans rather than breaking the scan, preventing bot-to-bot traffic from hiding Fernando's genuine Discord message.

## 0.10.2

- No runtime change. The 0.10.1 gate tests spawned the hooks with
  `process.execPath`, which under `bun test` is Bun — a runtime the hooks never
  meet, since `hooks/hooks.json` invokes `node`. They now resolve `node`
  explicitly and fail when it is absent rather than falling back, because the
  fallback is the gap worth closing.

- Each "no HTTPS request" assertion is now paired with a clean-exit check on
  both status and signal. A hook that crashed or was killed also issues no
  request, so silence alone was satisfiable by a broken harness rather than by
  a holding gate.

- 0.10.1's note that a reply carrying text was never duplicated is narrowed to
  what the code supports: that reply call issues no second POST, which does not
  mean an earlier non-reply preamble in the same turn never sent the same prose.

## 0.10.1

- **`discord-postreply-preamble` is deactivated by default.** The hook
  forwarded the turn's main-loop assistant text to Discord as a second,
  blockquoted message. It did so on two paths: after any NON-reply tool call,
  addressed to the persona channel, which is where the duplicate reasoning
  operators saw came from; and after a reply call whose own `text` was empty.
  A reply carrying text has always short-circuited the hook, so that reply
  call itself never produced a second POST — read narrowly: an earlier
  non-reply preamble in the same turn could already have sent the same prose.

  The hook keeps its registration in `hooks/hooks.json` and its code is
  unchanged below the gate. A single guard at the top of the stdin handler
  returns before the hook reads `persona.md`, its per-session state file or the
  transcript, so no Discord request is reachable while the gate holds. Set
  `DISCORD_POSTREPLY_PREAMBLE=1` in the bot's environment to restore both
  paths.

  **Forwarding coverage is deliberately reduced, and `discord-stop-forward.js`
  does not make up the difference.** Stop decides on the last assistant entry
  of the turn: a reply call counts as covered and its text is never inspected.
  So a turn that narrates mid-turn and then calls reply with empty text now
  reaches nobody. Stop still forwards closing text from a turn that never
  calls reply at all, which is the slip it was written for, and that path is
  untouched.

  **Patch, not minor.** This is the operator-requested fix for unwanted
  automatic forwarding, not the removal of a supported feature; the env
  opt-in keeps the old behaviour available to anyone who relied on it.

  `src/postreply-preamble-gate.test.ts` pins all of it: the gate against
  unset, `0`, `true` and empty, each asserting no read, no state write and no
  HTTPS request; a positive control on both branches under `=1`; and the
  mid-turn-text to empty-reply transcript proving neither hook forwards it.

## 0.10.0

- **Minor bump, not a patch.** CONTRIBUTING reserves `0.X.0` for new features
  or breaking changes, and reversing the startup contract is a breaking change:
  a bot that started yesterday refuses to start today until its store is
  migrated and attested and its configuration names a record. Three artifacts
  carry the version — `package.json`, `.claude-plugin/plugin.json` and this
  file's heading — and `src/plugin-manifest.test.ts` now asserts all three
  agree. `/plugin update` compares the *manifest* version, so a release that
  bumps only `package.json` never reaches an installed bot; the update simply
  never fires.

- Bump `@artifice-ia/fleet-bus` to `bazfer/yugo#8a7dcfe` (yugo Release 2, #48).
  A type-only check passes clean across this bump — `tsc --noEmit` is green and
  the export surface is unchanged — while every bot's startup breaks. The
  contract that moved is a runtime one.

- **Reverses 0.9.0's "an absent store file is created rather than rejected
  (SPEC §14 `INITIAL`)".** That sentence no longer describes shipped behaviour
  and is superseded by SPEC-26 §8.2: a consumer must never create, refresh or
  repair its own dedup store or its verification record, because
  self-attestation is not attestation. There is no `--force`, no "accept
  current values on mismatch", and no first-run auto-generation. Release 2
  opens the store with `create: false`, so first boot against an unprovisioned
  path now refuses instead of quietly starting a fresh, empty dedup history.

  The two `src/server-startup.test.ts` tests that encoded the old contract were
  rewritten to the new one rather than relaxed: an absent store is fatal and is
  still absent afterwards, and a present-but-unattested store is fatal with a
  message the operator can tell apart from the absent case.

- **New env knob `YUGO_DEDUP_VERIFICATION_RECORD`, required and with no
  default.** Parsed by `parseFleetBusStartupConfig` alongside the other startup
  knobs. It is named for the package rather than the plugin because the package
  reads that exact variable off `process.env` as `openVerifiedStore`'s default
  argument; `DurableEnvelopeDedupStore(path, ttlMs?, leaseMsValue?)` has no
  parameter to pass a record through, so the environment is the only channel.
  `server.ts` validates the path and assigns the variable immediately before
  constructing the store, so the value the library sees is the value the plugin
  checked.

  **Operators must set this per bot.** SPEC-26 §8.2 calls for "an explicit path
  to an operator-provisioned file" and states that unset, with a file-backed
  store configured, must refuse consumption — so unset is a fatal startup error
  naming the variable, not a path derived on the operator's behalf. An earlier
  draft of this release derived `<store>.verification.json`; that is gone,
  because a derived path makes unset silently resolve instead of refusing, and
  would adopt a stale record left beside the store by an earlier provisioning
  purely by name coincidence. A blank value is rejected by name, like the store
  path.

- **`:memory:` stays exempt.** `openVerifiedStore` creates a fresh in-memory
  schema for exactly that string and returns before consulting any record, so
  the attestation contract binds file-backed stores only. The plugin's checks
  are gated on the same exact sentinel, now a shared `IN_MEMORY_DEDUP_STORE`
  constant: `existsSync(':memory:')` is false, and applying the existence checks
  to it would have killed the package's own supported no-durability mode.

- **The startup failure now names both paths and the fix.** `server.ts`
  classifies the two conditions the library's own message cannot distinguish —
  an absent store and an unattested one both surface as "missing verification
  record" — and prints the store path, the expected record path and the
  `yugo dedup provision` step. Those existence checks are **advisory
  diagnostics, not verification**: they exist only to split the one condition
  the library cannot, and everything they pass still goes to the library, which
  owns the real verdict — canonical path, inode, device binding, schema
  fingerprint, WAL, and whether the file is a database at all. The startup tests
  for the permission and non-database cases now provision an attested store so
  they get past the diagnostics and are judged by the library, rather than
  passing on a missing-file message that has nothing to do with their subject.

- **Operators must migrate and attest each live store before deploying this
  version.** The live stores have six columns and Release 2 requires eight, so
  the order is `yugo dedup migrate` and then
  `yugo dedup provision --record-only` — provisioning alone refuses an
  unmigrated store. `migrate()` takes an `O_EXCL` backup before it touches
  anything, and that backup is the rollback artifact. See "Provisioning the
  dedup store" in the README. Discarding the existing rows instead of migrating
  is not free: dedup state is what closes the re-delivery window.

- **Rollback rolls back the plugin, not just the dependency.** Re-pinning
  `@artifice-ia/fleet-bus` to `feca116` on its own does not work: this
  `server.ts` requires `YUGO_DEDUP_VERIFICATION_RECORD` and runs its own
  record-existence preflight, and neither lives in the dependency. A
  dependency-only rollback exits 1 on the unset variable — it fails in precisely
  the situation it exists for. The target is **plugin 0.9.0 (`cd5a601`)**, which
  pins `feca116` itself.

  Verified by running that build against a restored six-column store with no
  verification record and the variable unset: clean startup, exit 0, restored
  row intact. The same configuration against this version exits 1. Accessors
  stay stopped and prevented from restarting for the **whole** procedure, not
  just the file swap.

  Two costs remain unrecoverable: dedup rows written after cutover are lost with
  the pre-migration snapshot, reopening the re-delivery window for exactly those
  envelopes, and `feca116` returns to wall-clock leases, giving up the monotonic
  fencing Release 2 exists to provide. **Rolling back after the bot has taken
  traffic is an operator decision accepting both. Aborting before any envelope
  has been processed is not the same decision and carries neither cost.**

- **Re-attestation is a lifecycle obligation, now documented as one.** The
  README carries SPEC-26 §8.5's dispositions rather than only the
  reboot/`devno` case: a store **restored from backup or recreated**, and **any
  change to the accessor inventory**, each require fresh inspection and
  re-attestation. §8.5 is explicit that restoration is not reliably detectable —
  an in-place restore can preserve the inode and every binding and therefore
  pass every startup check — so **a successful startup is not evidence the
  obligation was met**. The section links the authoritative spec.

- **A blank `YUGO_DEDUP_VERIFICATION_RECORD` is rejected even in `:memory:`
  mode**, because config parsing runs before the store mode is chosen. Its
  *value* is never consulted for a `:memory:` store and leaving it unset there
  is correct; a blank one is a typo either way, and is reported as a config
  error rather than a storage error. Documented and tested rather than left as a
  discrepancy between the README table and the code.

- Runtime tests now build their `dedupStore` as `:memory:`. They exercise the
  supervisor and injection wiring, never durability across processes, and
  `openVerifiedStore` still accepts `:memory:` without a record — so the fixture
  uses the library's own supported no-durability mode rather than minting an
  attestation for itself.

- **Host-qualification gate inherited from Release 2, unchanged by this
  release.** `monotonic-clock.ts` refuses any host that is not Linux x86_64 with
  glibc exactly 2.39 and Bun exactly 1.3.12, and `engines.bun` tightened from
  `>=1.3.0` to `1.3.12`. A future Bun upgrade is a startup failure, not a
  warning. Recorded here so it is not rediscovered during an incident.

## 0.9.0

- Bump `@artifice-ia/fleet-bus` to `bazfer/yugo#feca116` (yugo #47), which
  **removes the library's dedup-store default**. The path is now required at
  every layer: absent, blank, or unusable is a startup failure naming the path,
  not a store chosen on the caller's behalf. The pin also moves to the canonical
  repo name — `bazfer/yugo2` resolved only through GitHub's rename redirect.

- **`BusRuntimeConfig` now takes `dedupStore`, a constructed
  `DurableEnvelopeDedupStore`, and it is required.** The field replaces the
  optional `dedupStorePath`. This narrows accepted input: a consumer that omits
  it no longer compiles, which is the point. Nothing in this plugin set a store
  or a path before, so every bot was running on exactly the default #47 deleted
  — an optional field would have compiled clean and then failed every startup at
  runtime, the same shape as `replyToken` in 0.7.4.

- **The store is opened on the fatal startup path, before Discord logs in.**
  `server.ts` constructs it beside `parseFleetBusStartupConfig`; a failure writes
  to stderr and exits 1, matching how a bad `FLEET_BUS_MODE` already behaves.
  Opening SQLite *is* the validation — it creates the schema and throws on a
  missing or unwritable parent or a file that is not a database — so there is no
  separate filesystem probe to drift from what the library actually checks.
  Passing the constructed instance downstream means the supervisor cannot open a
  different store than the one that was validated.

  Previously the `FleetBus` constructor ran inside a fire-and-forget async block
  whose `catch` swallowed the error, and `client.login` proceeded regardless: the
  bot appeared online and healthy with a dead bus. Connectivity stays in that
  block and remains non-fatal — a NATS outage must never hold up Discord. Only
  storage moved.

- **Operators keeping an existing store must pass
  `~/.claude/fleet-bus-dedup-<bot>.sqlite`** — that is the path the removed
  default produced and where every live bot's claim history already sits. The
  plugin now supplies it by default via `defaultDedupStorePath(botName)`, built
  with `homedir()` and never a literal `~`: no filesystem layer expands a tilde,
  so the string `~/.claude/...` would create a directory named `~` under the
  process cwd and open a brand-new empty store there. Each plugin instance runs
  as its own OS user from its own home, so per-user resolution is correct.

- New env knob `FLEET_BUS_DEDUP_STORE_PATH` overrides the store path. Unlike the
  numeric `FLEET_BUS_*` knobs, a blank or whitespace-only value is **rejected**
  rather than treated as unset — the library refuses a blank path anyway, and the
  operator deserves the error naming the variable instead of one raised from a
  FleetBus constructor.

- **Unusable storage is now a startup failure, not a silent Discord-only
  fallback.** With `FLEET_BUS_DISABLED=0`, the store is opened on the same fatal
  path as the config parse — before the async supervisor block, whose `catch`
  swallows everything thrown inside it. A missing or unwritable parent
  directory, or a file that is not a SQLite database, writes a message naming
  the path and exits 1. Constructing the store *is* the check; the plugin does
  not re-implement it with `fs` probes that would drift from the library's.

  The opened store — not the path — is handed to `BusRuntime`, so the supervisor
  cannot open a different store than the one that was validated.

  Two things deliberately stay as they were: an **absent** store file is created
  rather than rejected (SPEC §14 `INITIAL`), and a **NATS** failure stays
  non-fatal inside the supervisor. Storage is a local precondition; the network
  is not, and Discord still never waits on it.

- #47 also removed the implicit `mkdir` for the store's parent directory, so
  that directory must pre-exist and be writable. `~/.claude` exists on every
  live host, so this is not a live problem today; a custom
  `FLEET_BUS_DEDUP_STORE_PATH` under a fresh directory needs the directory
  created as part of deployment — startup will now say so and exit rather than
  come up half-dead.

- When the bus is **disabled** none of this runs: no path is resolved and no
  store is opened, so a broken `FLEET_BUS_DEDUP_STORE_PATH` cannot stop a
  Discord-only bot from starting.

## 0.8.2

- Bump `@artifice-ia/fleet-bus` to `bazfer/yugo2#5f609e8`, deploying **yugo #26
  Release 1**: the dedup-store `INSERT` now names its columns explicitly instead
  of binding positionally, in both the TypeScript and Python ports.

  This is forward-compatibility groundwork with **no behavioural change today**.
  Release 2 adds `DEFAULT`ed columns to `envelope_dedup_v2`, and an
  unnamed-column `INSERT` fails against a wider table *regardless of DEFAULT*
  (`table envelope_dedup_v2 has 7 columns but 6 values were supplied`). So the
  named form has to reach every accessor before the columns exist, which is only
  possible as its own release.

  Verified against the live six-column stores: the named columns match on disk
  exactly — same names, same order, same count. No migration, no existing row
  reinterpreted.

  **Known coverage gap, recorded deliberately:** the yugo suite passes with this
  change reverted, because every test uses a six-column table where positional
  and named `INSERT` behave identically. Neither repo's CI distinguishes the two
  forms. A test with teeth requires a *wider* table — create the v2 table,
  `ALTER TABLE ... ADD COLUMN`, then claim — and that arrives with Release 2.

## 0.8.1

- Bump manifests to 0.8.1; correct the `Uint8Array` comment.

## 0.8.0

- **Validate every tool handler's arguments at runtime, not just `bus_reply`**
  (`src/args-validation.ts`, issue #39). The MCP low-level SDK validates only the
  generic `tools/call` envelope — the `inputSchema` advertised in `tools/list` is
  documentation, not enforcement — so handlers previously received whatever the
  caller sent.

  **This narrows accepted input on several call sites.** Values the earlier
  release silently tolerated now return a tool error naming the offending key:
  `reply_to: null` and `files: null` (previously coerced to "absent"), a
  stringified `limit` such as `"50"` (previously coerced by `Math.min`), and
  stringified `wait` / `force` / `timeout_ms` on `bus_request` (previously
  ignored, taking the default). Each of these was already invalid against the
  published `inputSchema`; the validation makes the declared contract real.

  These throws are caught and converted to `{isError: true}` tool results — the
  process does not die and the caller can retry. If a bot goes unexpectedly quiet
  after upgrading, check stderr for `must be a string when provided` first.

- Add a `bun test` + `tsc --noEmit` CI workflow, a `tsconfig.json` and dev
  dependencies (issue #37). The repo previously had no typecheck at all.
- Pin `bus_reply`'s `req_id` / `payload` / `kind` guards with tests (issue #38).

## 0.7.4

- Propagate the fleet-bus reply authority token: `publishReply` takes a
  per-attempt `replyToken` as **required-and-nullable** (`string | null`) rather
  than optional. An optional parameter whose omission disables the feature
  compiles clean at every unmigrated call site and then fails every reply at
  runtime.
- Pin `@artifice-ia/fleet-bus` to Expand only (`37b01fd`).

## 0.7.3

- Add `claude-opus-5` to the context-window map.

## 0.7.2

- Point `@artifice-ia/fleet-bus` at `bazfer/yugo2` (`3ee65d1`). Same package, same
  version (0.2.0), same exports — the merged repo now carries the TypeScript
  contract at its root alongside the Python implementation. No source changes.
- The move was forced by bun: it cannot install a git dependency from a
  subdirectory (oven-sh/bun#15506 open, PR #33251 unmerged), so the package must
  live at a repo root. Merging in place would have broken this plugin's
  dependency, which is why yugo2 is a new repo rather than a rewritten one.

## 0.7.0 - 2026-08-27
- Wire `@artifice-ia/fleet-bus@0.2.0` (`bazfer/fleet-bus` at 71c2c6c) — Stage 4 adapter work per `~/vault/projects/fleet/bus/adapter-designs/CLAUDE-CODE-SESSION-ADAPTER-DESIGN.md` (v3).
- Replace stub `FleetBus.connect()` with the package's supervisor loop (`bus.run()` / `bus.stop()`); reconnects across NATS blips (SPEC §1.7).
- Add four MCP tools for bus-side reasoning: `bus_request`, `bus_reply`, `bus_status`, `bus_history`.
- Injection frame now surfaces baton lineage (`root_id`, `origin`, `owner`, `hops`), `unsolicited="true"` on ledger-unmatched `.result`, and `late_reply_env_id` on evicted-request replies. Payload body uses the package's 8KB cap + XML escape.
- New env knobs: `FLEET_BUS_MODE` (`primary` / `publish-only`), `FLEET_BUS_HEARTBEAT_INTERVAL_MS`, `FLEET_BUS_SUPERVISOR_SLEEP_MS`, plus the package's `FLEET_BUS_RATE_*` overrides.
- `bus_request` default-appends an adapter-aware reply-discipline hint on `kind: 'text_message'` — routed by recipient runtime. Codex-container peers get the `<BUS to='<self>' kind='result'>` extract hint; Claude Code peers get a `bus_reply` MCP-tool hint; unknown recipients get a protocol-neutral hint. Peer sets are env-overridable via `FLEET_CODEX_BOTS` and `FLEET_CLAUDE_BOTS` (comma-separated). Disable with `payload_wrap_hint: false`.
- Removed the `in_reply_to_env_id` bus_request parameter (Ohm PR #23 round-2 P1, Option B). The handler previously accepted it and logged to stderr while still originating a fresh request — a false-success contract violation. Request→reply lineage now flows exclusively through `bus_reply(req_id, ...)`. Follow-up issue tracks Option A (package receive-ledger accessor for wire-id lookup).
- `bus_status.state` reports `'connected'` only after the wrapped `connectFn` resolves a live NATS connection — prior behavior flipped to `'connected'` eagerly right after `start()` returned, so health checks saw green during a full outage (Ohm PR #23 round-3 blocker, closed issue #24). Initial state renamed `connecting` → `starting`.
- `parseOptionalPositiveInt` now rejects interval values above INT32_MAX (2,147,483,647 ms — Node's setTimeout ceiling). Above the ceiling, Node silently coerces the delay to 1ms, so `FLEET_BUS_HEARTBEAT_INTERVAL_MS=99999999999` would heartbeat 1000×/sec instead of ~once/year. Class check on the parser — every current and future `FLEET_BUS_*_MS` env inherits it (Ohm PR #23 round-3 blocker, closed issue #25).
- Version bump 0.5.0 → 0.7.0 (subsumes the deferred #22 refactor which swapped local Stage 1+2 for the packaged import).

## 0.2.8 - 2026-07-14
- `stop-context-tracker.js`: resolve context window per model instead of assuming 200K. Maps Opus 4.6/4.7/4.8, Sonnet 4.6/5, and Fable 5 to their real 1M windows; Opus 4.5, Haiku 4.5, and unknown models fall back to 200K. Honors `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` and clamps 1M to 200K when `ANTHROPIC_BASE_URL` is set (gateway can't advertise 1M unless the `sonnet[1m]` alias is picked). Fixes the >100% ctx numbers Deet was reporting on Opus 4.7.

## 0.2.7 - 2026-07-03
- Pin @discordjs/builders to 1.14.1 to work around a crash caused by the @sapphire/shapeshift@4.0.0 nativeEnum regression on discord.js 14.25.x
- Sync .claude-plugin/plugin.json version with package.json

## 0.2.6 - 2026-07-03
- Update the opus model mapping to claude-opus-4-8

## 0.2.5 - 2026-07-02
- Skip post-reply preamble forwarding immediately when the reply tool is sending non-empty text, preventing duplicate sends
- Remove unregistered orphan hook `hooks/discord-preply-forward.js`
- Update the `sonnet` model mapping to `claude-sonnet-5`
- Reword README upstream attribution to say the plugin is based on `anthropics/claude-plugins-official` without fork framing

## 0.2.4 - 2026-07-02
- Add fable model support in /model command

## 0.2.3 - 2026-06-30
- Correct author/owner attribution
- Drop internal keyword; add SEO-relevant keywords (claude-code, agent, ai)
- README opening rewritten to lead with user benefit
- Trim Fork note callout
- Add "What's different from the official plugin" section
- Add CHANGELOG.md
- Add version + license badges
- Fix package.json formatting

## 0.2.2 - 2026-06-30
- Polish public-facing descriptions in marketplace.json and plugin.json (drop internal references)

## 0.2.1 - 2026-06-30
- Minor cleanup of internal references in comments, variable names, and state file paths
- Replace PLAN.md (internal dev tracker) with CONTRIBUTING.md (public standing rules)

## 0.2.0 - 2026-06-30
- Genericize hardcoded Discord user ID — DISCORD_VOICE_USER_ID env var now required
- Template user-visible voice strings against new DISCORD_VOICE_USER_NAME env var
- voiceUserName() helper trims/validates env input; falls back to "The configured user" if empty or >50 chars
- Slash command descriptions stay under Discord's 100-char limit

## 0.1.0 - 2026-05-28
- Initial fork of anthropics/claude-plugins-official discord plugin
