/**
 * Grok-style managed cockpit — tests for the pure logic in plugin.js.
 *
 * Run:  node --import ./test/register-stubs.mjs --test ./test/cockpit.test.mjs
 *
 * These tests deliberately import named exports that do not exist yet —
 * they MUST fail before the cockpit implementation lands (TDD RED), and
 * pass afterwards (GREEN). They never touch the desktop app, the live
 * gateway, or any profile data.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import plugin, {
  COCKPIT_ARCHIVES,
  COCKPIT_MANIFEST,
  COCKPIT_HIDDEN,
  COCKPIT_UTILITIES,
  FLEET_TASK_PROFILES,
  NAME_RE,
  RECENT_WINDOW_MS,
  TASK_ID_RE,
  buildFleetTask,
  buildCockpitRoster,
  cockpitTitleFor,
  computeBotStatus,
  dispatchFleetTask,
  fleetTaskTargetGroups,
  fleetSummary,
  fleetSummaryLabel,
  modelLabel,
  newTaskId,
  parseFleetTask,
  resolveTaskSender,
  selectProfileRoute,
  serializeFleetTask,
  openBotThread
} from '../plugin.js'

const NOW = 1_800_000_000_000 // fixed epoch ms for deterministic status math

// ── manifest: exact managed roster, order and titles ─────────────────────────

test('managed manifest: exact roster, order and titles', () => {
  assert.deepEqual(COCKPIT_MANIFEST, [
    { name: 'default', title: 'Hermes Boss' },
    { name: 'paid-media', title: 'Google Ads' },
    { name: 'formlabs', title: 'Form Labs' },
    { name: 'ops', title: 'Hermes Ops' },
    { name: 'seo', title: 'Client Blogs' },
    { name: 'campaign-manager', title: 'Shoutout Delivery' },
    { name: 'content', title: 'Media' },
    { name: 'social', title: 'Social' },
    { name: 'life', title: 'Life' }
  ])
})

test('hidden roster is exactly the utility/archive set, disjoint from managed', () => {
  assert.deepEqual(
    [...COCKPIT_HIDDEN].sort(),
    ['brainiac', 'browser', 'client-success', 'code', 'overnight', 'reporting', 'research', 'revops', 'web-dev']
  )
  const managedNames = COCKPIT_MANIFEST.map(entry => entry.name)
  for (const name of COCKPIT_HIDDEN) {
    assert.ok(!managedNames.includes(name), `${name} must not be managed and hidden`)
  }
})

test('every manifest and hidden name is a valid Hermes profile name', () => {
  for (const entry of COCKPIT_MANIFEST) {
    assert.match(entry.name, NAME_RE, `managed name ${entry.name}`)
  }
  for (const name of COCKPIT_HIDDEN) {
    assert.match(name, NAME_RE, `hidden name ${name}`)
  }
})

test('cockpitTitleFor maps managed names to fixed titles only', () => {
  assert.equal(cockpitTitleFor('default'), 'Hermes Boss')
  assert.equal(cockpitTitleFor('campaign-manager'), 'Shoutout Delivery')
  assert.equal(cockpitTitleFor('social'), 'Social')
  assert.equal(cockpitTitleFor('experiment-x'), null)
  assert.equal(cockpitTitleFor('code'), null)
})

// ── roster builder ───────────────────────────────────────────────────────────

const FULL_ROSTER = [
  { name: 'overnight' }, // hidden
  { name: 'code' }, // hidden
  { name: 'revops' }, // hidden
  { name: 'default', last_session: { id: 'a', last_active: 100 } },
  { name: 'paid-media', last_session: { id: 'b', last_active: 300 } },
  { name: 'formlabs', last_session: { id: 'c', last_active: 200 } },
  { name: 'ops' },
  { name: 'seo' },
  { name: 'campaign-manager' },
  { name: 'content' },
  { name: 'social' },
  { name: 'life' },
  { name: 'experiment-x', last_session: { id: 'd', last_active: 500 } }, // other
  { name: 'misc', last_session: { id: 'e', last_active: 150 } }, // other
  { name: 'alpha', last_session: { id: 'f', last_active: 150 } } // other, ties with misc
]

test('buildCockpitRoster keeps the exact manifest order for managed bots', () => {
  const { managed } = buildCockpitRoster(FULL_ROSTER)
  assert.deepEqual(
    managed.map(entry => [entry.bot.name, entry.role]),
    COCKPIT_MANIFEST.map(spec => [spec.name, spec.title])
  )
})

test('buildCockpitRoster drops missing managed profiles without reordering', () => {
  const roster = FULL_ROSTER.filter(bot => bot.name !== 'formlabs')
  const { managed } = buildCockpitRoster(roster)
  assert.deepEqual(
    managed.map(entry => entry.bot.name),
    ['default', 'paid-media', 'ops', 'seo', 'campaign-manager', 'content', 'social', 'life']
  )
})

test('buildCockpitRoster hides utility profiles from managed and other', () => {
  const { managed, other, hidden } = buildCockpitRoster(FULL_ROSTER)
  for (const entry of managed) {
    assert.ok(!COCKPIT_HIDDEN.includes(entry.bot.name), `${entry.bot.name} leaked into managed`)
  }
  for (const bot of other) {
    assert.ok(!COCKPIT_HIDDEN.includes(bot.name), `${bot.name} leaked into other`)
  }
  // `hidden` is exactly the intersection of the roster and the hidden set.
  const expectedHidden = FULL_ROSTER.filter(bot => COCKPIT_HIDDEN.includes(bot.name))
    .map(bot => bot.name)
    .sort()
  assert.deepEqual(hidden.map(bot => bot.name).sort(), expectedHidden)
})

test('buildCockpitRoster sorts unmanaged profiles by last activity, then name', () => {
  const { other } = buildCockpitRoster(FULL_ROSTER)
  assert.deepEqual(
    other.map(bot => bot.name),
    ['experiment-x', 'alpha', 'misc']
  )
})

test('buildCockpitRoster is total on empty/malformed input', () => {
  assert.deepEqual(buildCockpitRoster(), { managed: [], other: [], hidden: [] })
  assert.deepEqual(buildCockpitRoster([]), { managed: [], other: [], hidden: [] })
})

// ── busy/recent/idle status (no poll loops: gateway/profile state + last_session) ──

test('computeBotStatus: busy only for the active profile while the gateway runs a turn', () => {
  assert.equal(
    computeBotStatus('default', { activeProfile: 'default', gatewayState: 'busy', now: NOW }),
    'busy'
  )
  assert.equal(
    computeBotStatus('seo', { activeProfile: 'default', gatewayState: 'busy', now: NOW }),
    'idle'
  )
})

test('computeBotStatus: recent within the window, driven by last_session', () => {
  const lastActive = NOW / 1000 - 60 // 60 seconds ago
  assert.equal(
    computeBotStatus('ops', { activeProfile: 'default', gatewayState: 'open', lastActive, now: NOW }),
    'recent'
  )
})

test('computeBotStatus: activity at/over the window boundary is idle, not recent', () => {
  const atBoundary = NOW / 1000 - RECENT_WINDOW_MS / 1000
  assert.equal(
    computeBotStatus('ops', { activeProfile: 'default', gatewayState: 'open', lastActive: atBoundary, now: NOW }),
    'idle'
  )
})

test('computeBotStatus: busy on another profile does not mask this bot being recent', () => {
  const lastActive = NOW / 1000 - 5
  assert.equal(
    computeBotStatus('seo', { activeProfile: 'default', gatewayState: 'busy', lastActive, now: NOW }),
    'recent'
  )
})

test('computeBotStatus: idle when there is no session activity', () => {
  assert.equal(
    computeBotStatus('content', { activeProfile: 'default', gatewayState: 'open', lastActive: null, now: NOW }),
    'idle'
  )
  assert.equal(
    computeBotStatus('content', { activeProfile: null, gatewayState: 'open', lastActive: 1, now: NOW }),
    'idle'
  )
})

// ── compact grouped fleet activity ───────────────────────────────────────────

test('fleetSummary counts busy/recent/idle across managed entries', () => {
  const entries = [
    { bot: { name: 'default', last_session: { last_active: NOW / 1000 - 10 } } },
    { bot: { name: 'paid-media' } },
    { bot: { name: 'formlabs', last_session: { last_active: NOW / 1000 - 3600 } } },
    { bot: { name: 'ops' } }
  ]
  assert.deepEqual(
    fleetSummary(entries, { activeProfile: 'default', gatewayState: 'busy', now: NOW }),
    { busy: 1, recent: 0, idle: 3 }
  )
  assert.deepEqual(
    fleetSummary(entries, { activeProfile: null, gatewayState: 'open', now: NOW }),
    { busy: 0, recent: 1, idle: 3 }
  )
  assert.deepEqual(fleetSummary([], { activeProfile: null, gatewayState: 'open', now: NOW }), {
    busy: 0,
    recent: 0,
    idle: 0
  })
})

test('fleetSummaryLabel formats compact grouped activity', () => {
  assert.equal(fleetSummaryLabel({ busy: 1, recent: 0, idle: 3 }), '1 busy · 3 idle')
  assert.equal(fleetSummaryLabel({ busy: 0, recent: 2, idle: 7 }), '2 recent · 7 idle')
  assert.equal(fleetSummaryLabel({ busy: 0, recent: 0, idle: 9 }), '9 idle')
  assert.equal(fleetSummaryLabel({ busy: 0, recent: 0, idle: 0 }), '0 idle')
})

// ── compact role/model presentation ──────────────────────────────────────────

test('modelLabel renders provider/model from list rows when the gateway includes it', () => {
  assert.equal(
    modelLabel({ provider: 'openai-codex', model: 'gpt-5.6-sol' }),
    'openai-codex/gpt-5.6-sol'
  )
  assert.equal(
    modelLabel({ model: { provider: 'openrouter', default: 'anthropic/claude-fable' } }),
    'openrouter/anthropic/claude-fable'
  )
  assert.equal(modelLabel({ model: 'nous/hermes' }), 'nous/hermes')
  assert.equal(modelLabel({ model: { id: 'gpt-5' } }), 'gpt-5')
  assert.equal(modelLabel({ model: { provider: 'openrouter' } }), null)
  assert.equal(modelLabel({}), null)
  assert.equal(modelLabel(null), null)
})

// ── persistent-thread behavior ───────────────────────────────────────────────

test('openBotThread opens the profile last_session when present', () => {
  const calls = []
  const api = { openSession: (...args) => calls.push(['openSession', ...args]) }
  openBotThread({ name: 'paid-media', last_session: { id: 'sess-9' } }, api)
  assert.deepEqual(calls, [['openSession', 'sess-9', { profile: 'paid-media' }]])
})

test('openBotThread falls back to newChat when openSession is unavailable', () => {
  const calls = []
  const api = { newChat: name => calls.push(['newChat', name]) }
  openBotThread({ name: 'paid-media', last_session: { id: 'sess-9' } }, api)
  assert.deepEqual(calls, [['newChat', 'paid-media']])
})

test('openBotThread starts a fresh chat only when there is no last_session', () => {
  const calls = []
  const api = {
    openSession: () => calls.push('openSession'),
    newChat: name => calls.push(['newChat', name])
  }
  openBotThread({ name: 'life' }, api)
  assert.deepEqual(calls, [['newChat', 'life']])
})

test('openBotThread degrades to navigate without openSession/newChat', () => {
  const calls = []
  const api = { navigate: path => calls.push(['navigate', path]) }
  openBotThread({ name: 'seo', last_session: { id: 'x y' } }, api)
  openBotThread({ name: 'seo' }, api)
  assert.deepEqual(calls, [
    ['navigate', '/x%20y'],
    ['navigate', '/']
  ])
})

// ── Fleet Task v1 contract and target policy ─────────────────────────────────

function sampleTask(patch = {}) {
  return {
    task_id: 'ft-12345678',
    from: 'default',
    to: 'research',
    status: 'assigned',
    objective: 'Return a bounded research finding.',
    scope: 'Read-only inspection.',
    non_goals: 'No mutations.',
    approval_boundary: 'No consequential action.',
    validation: 'Hermes Boss checks the cited evidence.',
    proof_required: 'Paths and command results.',
    return_to: 'default',
    ...patch
  }
}

test('Fleet Task participants are exactly 9 managed plus 5 active utilities', () => {
  assert.deepEqual(FLEET_TASK_PROFILES, [
    ...COCKPIT_MANIFEST.map(entry => entry.name),
    ...COCKPIT_UTILITIES
  ])
  assert.equal(new Set(FLEET_TASK_PROFILES).size, 14)
  for (const archived of COCKPIT_ARCHIVES) {
    assert.ok(!FLEET_TASK_PROFILES.includes(archived))
  }
})

test('target groups expose utilities, exclude archives, and keep fixed labels', () => {
  const groups = fleetTaskTargetGroups()
  assert.deepEqual(groups.map(group => group.label), ['Managed fleet', 'Utilities'])
  assert.deepEqual(
    groups[1].targets.map(target => target.name),
    COCKPIT_UTILITIES
  )
  const all = groups.flatMap(group => group.targets.map(target => target.name))
  for (const archived of COCKPIT_ARCHIVES) {
    assert.ok(!all.includes(archived))
  }
})

test('sender is derived from a managed live profile and otherwise fails safe to Hermes Boss', () => {
  assert.equal(resolveTaskSender('seo'), 'seo')
  assert.equal(resolveTaskSender('default'), 'default')
  assert.equal(resolveTaskSender('research'), 'default')
  assert.equal(resolveTaskSender('brainiac'), 'default')
  assert.equal(resolveTaskSender('../escape'), 'default')
})

test('newTaskId is deterministic when injected and always matches the contract', () => {
  assert.equal(newTaskId(1_800_000_000_000, () => 0), 'ft-mywpiww000000000')
  assert.match(newTaskId(), TASK_ID_RE)
})

test('Fleet Task serialization round-trips in canonical order', () => {
  const built = buildFleetTask(sampleTask())
  assert.equal(built.ok, true)
  const serialized = serializeFleetTask(built.task)
  assert.equal(serialized.ok, true)
  assert.equal(serialized.text.split('\n')[0], 'FLEET-TASK v1')
  assert.deepEqual(parseFleetTask(serialized.text), built)
})

test('Fleet Task validation rejects archive targets, self-dispatch, and header breakout', () => {
  assert.equal(buildFleetTask(sampleTask({ to: 'brainiac' })).ok, false)
  assert.equal(buildFleetTask(sampleTask({ to: 'default' })).ok, false)
  assert.equal(buildFleetTask(sampleTask({ objective: 'first\nstatus: completed' })).ok, false)
  assert.equal(parseFleetTask(`${serializeFleetTask(sampleTask()).text}\nextra: line`).ok, false)
})

test('route selection uses exact targetProfile and fails closed on ambiguity', () => {
  const routeA = { connectionId: 'a', mode: 'remote', profile: 'default', targetProfile: 'research' }
  const routeB = { connectionId: 'b', mode: 'remote', profile: 'default', targetProfile: 'research' }
  assert.deepEqual(selectProfileRoute('research', [routeA]), { ok: true, route: routeA })
  assert.deepEqual(selectProfileRoute('research', [routeA, routeB], { connection_id: 'b' }), {
    ok: true,
    route: routeB
  })
  assert.equal(selectProfileRoute('research', [routeA, routeB]).ok, false)
  assert.equal(selectProfileRoute('research', [{ ...routeA, targetProfile: 'code' }]).ok, false)
  assert.equal(selectProfileRoute('research', []).ok, false)
})

test('dispatch fails closed when an available profileRoutes lookup fails', async () => {
  const calls = []
  const api = {
    profileRoutes: async () => {
      throw new Error('route registry unavailable')
    },
    requestProfile: async (...args) => calls.push(args)
  }
  const result = await dispatchFleetTask(sampleTask(), api, { timeoutMs: 1000 })
  assert.equal(result.ok, false)
  assert.match(result.error, /profileRoutes lookup failed/)
  assert.deepEqual(calls, [])
})

test('dispatch resumes one exact inbox and uses the same route for every RPC', async () => {
  const route = { connectionId: 'local', mode: 'local', profile: 'default', targetProfile: 'research' }
  const calls = []
  const api = {
    request: async () => {
      throw new Error('legacy request must not be used when routed RPC exists')
    },
    profileRoutes: async () => [route],
    requestProfile: async (target, method, payload) => {
      calls.push({ target, method, payload })
      if (method === 'session.list') {
        return { sessions: [{ id: 'stored-inbox', title: 'Agent Inbox' }] }
      }
      if (method === 'session.resume') {
        return { session_id: 'runtime-inbox', running: false, queued: [] }
      }
      if (method === 'prompt.submit') {
        return { ok: true }
      }
      throw new Error(`unexpected ${method}`)
    }
  }
  const result = await dispatchFleetTask(sampleTask(), api, { timeoutMs: 1000 })
  assert.equal(result.ok, true)
  assert.equal(result.accepted.inbox, 'resumed')
  assert.deepEqual(calls.map(call => call.method), ['session.list', 'session.resume', 'prompt.submit'])
  assert.ok(calls.every(call => call.target === route), 'all RPCs must use the exact same route descriptor')
  assert.equal(calls.filter(call => call.method === 'prompt.submit').length, 1)
  assert.match(calls[2].payload.text, /^FLEET-TASK v1\n/)
})

test('dispatch supports the installed local-only SDK through profile-scoped gateway RPC', async () => {
  const calls = []
  const api = {
    request: async (method, payload) => {
      calls.push({ method, payload })
      if (method === 'session.list') {
        return { sessions: [{ id: 'stored-inbox', title: 'Agent Inbox' }] }
      }
      if (method === 'session.resume') {
        return { session_id: 'runtime-inbox', info: { running: false }, queued: [] }
      }
      if (method === 'prompt.submit') {
        return { ok: true }
      }
      throw new Error(`unexpected ${method}`)
    }
  }
  const result = await dispatchFleetTask(sampleTask(), api, { timeoutMs: 1000 })
  assert.equal(result.ok, true)
  assert.deepEqual(calls.map(call => call.method), ['session.list', 'session.resume', 'prompt.submit'])
  assert.equal(calls[0].payload.profile, 'research')
  assert.equal(calls[1].payload.profile, 'research')
  assert.equal('profile' in calls[2].payload, false)
  assert.equal(calls.filter(call => call.method === 'prompt.submit').length, 1)
})

test('busy detection follows the real resume response shape', async () => {
  for (const response of [
    { session_id: 'runtime', info: { running: true } },
    { session_id: 'runtime', inflight: { turn: 1 } },
    { session_id: 'runtime', queued: [{ text: 'next' }] },
    { session_id: 'runtime', auto_continue: true },
    { session_id: 'runtime', hydrating: true }
  ]) {
    const calls = []
    const result = await dispatchFleetTask(
      sampleTask(),
      {
        request: async method => {
          calls.push(method)
          if (method === 'session.list') {
            return { sessions: [{ id: 'stored-inbox', title: 'Agent Inbox' }] }
          }
          if (method === 'session.resume') {
            return response
          }
          throw new Error('prompt.submit must not be called')
        }
      },
      { timeoutMs: 1000 }
    )
    assert.equal(result.ok, false)
    assert.ok(!calls.includes('prompt.submit'))
  }
})

test('local compatibility errors are phase-labelled and submission is never retried', async () => {
  const calls = []
  const result = await dispatchFleetTask(
    sampleTask(),
    {
      request: async method => {
        calls.push(method)
        if (method === 'session.list') {
          return { sessions: [] }
        }
        if (method === 'session.create') {
          return { session_id: 'runtime' }
        }
        if (method === 'session.title') {
          return { pending: false, title: 'Agent Inbox' }
        }
        throw new Error('offline')
      }
    },
    { timeoutMs: 1000 }
  )
  assert.equal(result.ok, false)
  assert.match(result.error, /prompt\.submit failed: offline/)
  assert.equal(calls.filter(method => method === 'prompt.submit').length, 1)
})

test('dispatch creates a missing inbox, submits once, and reports delivery acceptance only', async () => {
  const calls = []
  const api = {
    requestProfile: async (target, method, payload) => {
      calls.push({ target, method, payload })
      if (method === 'session.list') {
        return { sessions: [] }
      }
      if (method === 'session.create') {
        return { session: { id: 'new-runtime-inbox' } }
      }
      if (method === 'session.title') {
        return { pending: false, title: 'Agent Inbox' }
      }
      if (method === 'prompt.submit') {
        return { ok: true }
      }
      throw new Error(`unexpected ${method}`)
    }
  }
  const result = await dispatchFleetTask(sampleTask(), api, { timeoutMs: 1000 })
  assert.equal(result.ok, true)
  assert.deepEqual(calls.map(call => call.method), [
    'session.list',
    'session.create',
    'session.title',
    'prompt.submit'
  ])
  assert.deepEqual(calls[2].payload, {
    session_id: 'new-runtime-inbox',
    title: 'Agent Inbox'
  })
  assert.ok(calls.every(call => call.target === 'research'))
  assert.equal(result.accepted.inbox, 'created')
  assert.equal(result.accepted.status, 'assigned')
  assert.equal('completed' in result.accepted, false)
})

test('dispatch fails closed when a new inbox title is not durably confirmed', async () => {
  const calls = []
  const result = await dispatchFleetTask(
    sampleTask(),
    {
      request: async (method, payload) => {
        calls.push({ method, payload })
        if (method === 'session.list') return { sessions: [] }
        if (method === 'session.create') return { session_id: 'runtime' }
        if (method === 'session.title') return { pending: true, title: 'Agent Inbox' }
        throw new Error('prompt.submit must not be called')
      }
    },
    { timeoutMs: 1000 }
  )
  assert.equal(result.ok, false)
  assert.match(result.error, /inbox title not durable/)
  assert.ok(!calls.some(call => call.method === 'prompt.submit'))
})

test('dispatch fails closed for duplicate/busy inboxes and never submits', async () => {
  for (const scenario of ['duplicate', 'busy']) {
    const calls = []
    const api = {
      requestProfile: async (_target, method) => {
        calls.push(method)
        if (method === 'session.list') {
          return scenario === 'duplicate'
            ? { sessions: [{ id: 'a', title: 'Agent Inbox' }, { id: 'b', title: 'Agent Inbox' }] }
            : { sessions: [{ id: 'a', title: 'Agent Inbox' }] }
        }
        if (method === 'session.resume') {
          return { session_id: 'runtime', running: true }
        }
        throw new Error('prompt.submit must not be called')
      }
    }
    const result = await dispatchFleetTask(sampleTask(), api, { timeoutMs: 1000 })
    assert.equal(result.ok, false)
    assert.ok(!calls.includes('prompt.submit'))
  }
})

test('a failed prompt submission is not retried', async () => {
  const calls = []
  const api = {
    requestProfile: async (_target, method) => {
      calls.push(method)
      if (method === 'session.list') {
        return { sessions: [] }
      }
      if (method === 'session.create') {
        return { session_id: 'runtime' }
      }
      if (method === 'session.title') {
        return { pending: false, title: 'Agent Inbox' }
      }
      if (method === 'prompt.submit') {
        throw new Error('submission failed')
      }
      throw new Error(`unexpected ${method}`)
    }
  }
  const result = await dispatchFleetTask(sampleTask(), api, { timeoutMs: 1000 })
  assert.equal(result.ok, false)
  assert.equal(calls.filter(method => method === 'prompt.submit').length, 1)
})

// ── plugin surface + security ────────────────────────────────────────────────

test('plugin default export keeps id and register', () => {
  assert.equal(plugin.id, 'hermes-bots')
  assert.equal(plugin.name, 'Bots')
  assert.equal(typeof plugin.register, 'function')
})

test('plugin.js adds no network surface and no secret handling', () => {
  const source = readFileSync(new URL('../plugin.js', import.meta.url), 'utf8')
  // The ONLY fetch in the plugin is the pre-existing pet-sprite download
  // (gateway-provided URL, unchanged by this work).
  assert.equal((source.match(/\bfetch\s*\(/g) || []).length, 1)
  assert.ok(!/WebSocket|XMLHttpRequest|EventSource/.test(source), 'no new transport APIs')
  assert.ok(!/https?:\/\//.test(source), 'no literal URLs')
  assert.ok(!/api[_-]?key|secret|password|token/i.test(source), 'no secret handling')
})

test('plugin.js passes the installed runtime-loader import scanner', () => {
  const source = readFileSync(new URL('../plugin.js', import.meta.url), 'utf8')
  const importSpecifierRe = /(from\s*|import\s*\(\s*|import\s+)(['"])([^'"]+)\2/g
  const supported = new Set(['@hermes/plugin-sdk', 'react', 'react/jsx-runtime'])
  const unsupported = [...source.matchAll(importSpecifierRe)]
    .map(match => match[3])
    .filter(spec => spec && !/^[./]/.test(spec) && !/^[a-z][a-z0-9+.-]*:/i.test(spec) && !supported.has(spec))
  assert.deepEqual(unsupported, [])
})
