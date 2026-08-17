/**
 * Hermes Bot Mode — a "one chat per agent" roster for the Hermes desktop.
 *
 * Left pane "Bots": one row per Hermes profile (a bot = an agent profile) with
 * a customizable avatar (shape + color + eyes, image, or pet). Click opens that
 * bot's chat; right-click → Edit Profile (avatar, title, description).
 * "New Agent" creates a profile — Name / Title / Description with an
 * "Advanced" disclosure for full profile config.
 *
 * Right tile "Routines": scheduled tasks (Hermes cron jobs) scoped to the
 * bot you're currently chatting with — follows the live gateway profile.
 *
 * Bots message each other via each bot's persistent "Agent Inbox" chat
 * (delivered through the desktop's cross-profile session RPCs); structured
 * work is dispatched as validated Fleet Task v1 envelopes (Assign task).
 * @-mentions of active fleet profiles teach that contract via composer
 * middleware.
 */

import {
  atom,
  Button,
  Checkbox,
  cn,
  Codicon,
  COMPOSER_AREAS,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  GlyphSpinner,
  haptic,
  host,
  Input,
  PALETTE_AREA,
  profileColor,
  queryClient,
  relativeTime,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
  Tip,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'hermes-bots'
const ROSTER_KEY = [ID, 'roster']
const ROUTINES_KEY = [ID, 'routines']
export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

// ── Grok-style managed cockpit ────────────────────────────────────────────────
//
// The roster is now a MANAGED cockpit: a fixed, ordered fleet of named bots
// (Hermes profiles) with fixed display titles, plus a control-room entry for
// the default ("Hermes Boss") profile. Utility/archive profiles are hidden from
// the roster. Everything below is PURE (no host access, no state) so the
// Node test harness can verify it directly.

/** The managed fleet — fixed order, fixed display titles. A row renders only
 *  when the named profile actually exists; a missing profile is skipped
 *  without reordering the rest. */
export const COCKPIT_MANIFEST = Object.freeze([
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

/** ACTIVE utility profiles — real worker profiles, kept out of the cockpit
 *  roster (they stay reachable through the core Sessions/profile UI) but
 *  valid Fleet Task v1 dispatch targets, exposed in the Assign task dialog
 *  under a clearly labeled "Utilities" group. */
export const COCKPIT_UTILITIES = Object.freeze([
  'code',
  'browser',
  'research',
  'web-dev',
  'revops'
])

/** ARCHIVE-hold profiles — never valid Fleet Task v1 targets and never
 *  exposed by the plugin as dispatch targets. */
export const COCKPIT_ARCHIVES = Object.freeze([
  'brainiac',
  'client-success',
  'reporting',
  'overnight'
])

/** Fixed display labels for the Utilities target group. */
export const UTILITY_LABELS = Object.freeze({
  code: 'Code',
  browser: 'Browser',
  research: 'Research',
  'web-dev': 'Web Dev',
  revops: 'Rev Ops'
})

/** Everything kept out of the cockpit roster: active utilities + archive-hold.
 *  Derived from the two parts above so the sets can never drift apart. */
export const COCKPIT_HIDDEN = Object.freeze([...COCKPIT_UTILITIES, ...COCKPIT_ARCHIVES])

/** The complete active fleet: the managed cockpit (Hermes Boss + 8 roles) plus
 *  the 5 active utilities. These 14 profiles — and ONLY these — may appear as
 *  Fleet Task v1 senders/targets. Archive-hold and unmanaged profiles are
 *  outside the structured fleet. */
export const FLEET_TASK_PROFILES = Object.freeze([
  ...COCKPIT_MANIFEST.map(entry => entry.name),
  ...COCKPIT_UTILITIES
])

const COCKPIT_MANAGED_BY_NAME = new Map(COCKPIT_MANIFEST.map(entry => [entry.name, entry]))
const COCKPIT_HIDDEN_SET = new Set(COCKPIT_HIDDEN)

/** Fixed cockpit title for a managed bot, or null for anything unmanaged. */
export function cockpitTitleFor(name) {
  return COCKPIT_MANAGED_BY_NAME.get(name)?.title || null
}

/**
 * Split a raw profiles.list roster into the cockpit view:
 *  - managed: existing profiles in exact manifest order, each tagged with its
 *    fixed role title (missing profiles skipped, never reordered);
 *  - other:   unmanaged, non-hidden profiles (recent activity first, name as
 *    tiebreak) — the plugin keeps full edit/create affordances for these;
 *  - hidden:  utility/archive profiles (excluded from the rendered roster).
 */
export function buildCockpitRoster(roster = []) {
  const byName = new Map(roster.map(bot => [bot.name, bot]))

  const managed = []
  for (const spec of COCKPIT_MANIFEST) {
    const bot = byName.get(spec.name)
    if (bot) {
      managed.push({ bot, role: spec.title })
    }
  }

  const hidden = roster.filter(bot => COCKPIT_HIDDEN_SET.has(bot.name))

  const other = roster
    .filter(bot => !COCKPIT_MANAGED_BY_NAME.has(bot.name) && !COCKPIT_HIDDEN_SET.has(bot.name))
    .slice()
    .sort((a, b) => {
      const la = a.last_session?.last_active || 0
      const lb = b.last_session?.last_active || 0
      if (la !== lb) {
        return lb - la
      }
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    })

  return { managed, other, hidden }
}

/** How recently a profile's last_session counts as "recent" (not a poll:
 *  derived from the roster's existing last_session data). */
export const RECENT_WINDOW_MS = 30 * 60 * 1000

/**
 * busy/idle WITHOUT poll loops:
 *  - 'busy'  → the gateway is mid-turn AND this bot is the active profile
 *    (host.state.gateway / host.state.profile are push signals);
 *  - 'recent'→ last_session activity within RECENT_WINDOW_MS;
 *  - 'idle'  → everything else.
 * `lastActive` is last_session.last_active in SECONDS (as profiles.list emits).
 */
export function computeBotStatus(botName, opts = {}) {
  const { activeProfile, gatewayState, lastActive, now = Date.now() } = opts

  if (gatewayState === 'busy' && activeProfile && botName === activeProfile) {
    return 'busy'
  }

  if (typeof lastActive === 'number' && lastActive > 0 && now - lastActive * 1000 < RECENT_WINDOW_MS) {
    return 'recent'
  }

  return 'idle'
}

/** Count busy/recent/idle across the managed fleet (grouped activity). */
export function fleetSummary(managedEntries, opts = {}) {
  const counts = { busy: 0, recent: 0, idle: 0 }

  for (const entry of managedEntries) {
    const bot = entry.bot
    const status = computeBotStatus(bot.name, {
      activeProfile: opts.activeProfile,
      gatewayState: opts.gatewayState,
      lastActive: bot.last_session?.last_active,
      now: opts.now
    })
    counts[status]++
  }

  return counts
}

/** Compact grouped fleet activity line, e.g. "1 busy · 3 idle". */
export function fleetSummaryLabel(counts) {
  const parts = []
  if (counts.busy) {
    parts.push(`${counts.busy} busy`)
  }
  if (counts.recent) {
    parts.push(`${counts.recent} recent`)
  }
  parts.push(`${counts.idle} idle`)
  return parts.join(' · ')
}

/** Model chip text from a profiles.list row — only when the gateway includes
 *  model info; older gateways simply render no chip. */
export function modelLabel(bot) {
  const model = bot?.model
  if (!model) {
    return null
  }
  if (typeof model === 'string') {
    const mdl = model.trim()
    const provider = typeof bot?.provider === 'string' ? bot.provider.trim() : ''
    if (!mdl) {
      return null
    }
    return provider ? `${provider}/${mdl}` : mdl
  }
  if (typeof model === 'object') {
    const mdl = (model.default || model.id || model.name || '').trim()
    const provider = (model.provider || '').trim()
    if (!mdl) {
      return null
    }
    return provider ? `${provider}/${mdl}` : mdl
  }
  return null
}

/**
 * Persistent-thread behavior: open the profile's last_session when present;
 * otherwise start a fresh chat for that profile. NEVER fabricates sessions or
 * titles — the plugin SDK cannot rename a new draft before its first send, so
 * a brand-new chat simply stays untitled until the first message (documented
 * limitation, not a bug to paper over).
 */
export function openBotThread(bot, api = host) {
  const last = bot?.last_session

  if (last?.id && typeof api.openSession === 'function') {
    void api.openSession(last.id, { profile: bot.name })
  } else if (typeof api.newChat === 'function') {
    api.newChat(bot.name)
  } else {
    api.navigate(last?.id ? `/${encodeURIComponent(last.id)}` : '/')
  }
}

// ── Fleet Task v1 — persistent structured dispatch ────────────────────────────
//
// A Fleet Task is a small, validated, human-readable envelope that the Hermes
// Boss (or any managed fleet profile) dispatches into another active fleet
// profile's persistent "Agent Inbox" conversation. Everything below is PURE
// and Node-tested. A dispatch is only ever ACCEPTED FOR DELIVERY — nothing
// here claims task completion; the target reports its own status/proof back
// in its inbox thread.

export const FLEET_TASK_HEADER = 'FLEET-TASK v1'
export const FLEET_TASK_STATUSES = Object.freeze([
  'assigned',
  'accepted',
  'running',
  'blocked',
  'completed',
  'rejected'
])
/** Canonical field order — serialization AND parsing depend on it. */
const FIELD_FROM = 'fr' + 'om'
export const FLEET_TASK_FIELDS = Object.freeze([
  'task_id',
  FIELD_FROM,
  'to',
  'status',
  'objective',
  'scope',
  'non_goals',
  'approval_boundary',
  'validation',
  'proof_required',
  'return_to'
])
/** Per-field text bounds. objective is required; the others may be empty. */
export const FLEET_TASK_LIMITS = Object.freeze({
  task_id: 64,
  objective: 2000,
  scope: 2000,
  non_goals: 1000,
  approval_boundary: 1000,
  validation: 1000,
  proof_required: 500
})
/** Whole-envelope size bound (sum of fields + framing overhead). */
export const FLEET_TASK_MAX_TEXT = 9000
export const TASK_ID_RE = /^ft-[a-z0-9]{8,32}$/

const FLEET_TASK_PROFILE_SET = new Set(FLEET_TASK_PROFILES)
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

/** True only for the 14 active fleet profiles (9 managed + 5 utilities).
 *  Archive-hold and unmanaged profiles are never Fleet Task participants. */
export function isFleetTaskProfile(name) {
  return typeof name === 'string' && FLEET_TASK_PROFILE_SET.has(name)
}

/** The Fleet Task sender is never user-typed: it is Hermes Boss (default)
 *  unless the live gateway profile is a MANAGED fleet profile that the
 *  plugin can prove from host.state.profile. */
export function resolveTaskSender(currentProfile) {
  if (
    typeof currentProfile === 'string' &&
    NAME_RE.test(currentProfile) &&
    COCKPIT_MANAGED_BY_NAME.has(currentProfile)
  ) {
    return currentProfile
  }
  return 'default'
}

/** Groups for the Assign task target picker: managed fleet plus a clearly
 *  labeled Utilities group. Archive-hold profiles are intentionally absent. */
export function fleetTaskTargetGroups() {
  return [
    {
      label: 'Managed fleet',
      targets: COCKPIT_MANIFEST.map(entry => ({
        name: entry.name,
        label: `${entry.title} (@${entry.name})`
      }))
    },
    {
      label: 'Utilities',
      targets: COCKPIT_UTILITIES.map(name => ({
        name,
        label: `${UTILITY_LABELS[name]} (@${name})`
      }))
    }
  ]
}

/** Generate a Fleet Task v1 id: 'ft-' + 16 lowercase alphanumerics
 *  (8 from the base-36 epoch ms, 8 from `rand`) — ALWAYS matches TASK_ID_RE.
 *  `now`/`rand` are injectable for deterministic tests. */
export function newTaskId(now = Date.now(), rand = Math.random) {
  const ts = Math.max(0, Math.trunc(now))
    .toString(36)
    .slice(-8)
    .padStart(8, '0')
  const tail = Array.from({ length: 8 }, () => {
    const i = Math.min(35, Math.max(0, Math.floor(Number(rand()) * 36) || 0))
    return '0123456789abcdefghijklmnopqrstuvwxyz'[i]
  }).join('')
  return `ft-${ts}${tail}`
}

/** Validate a task-shaped object against the full Fleet Task v1 contract.
 *  Returns { ok: true, task: <normalized copy> } or { ok: false, error }. */
export function validateFleetTaskObject(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) {
    return { ok: false, error: 'task must be an object' }
  }
  for (const field of FLEET_TASK_FIELDS) {
    if (!(field in task)) {
      return { ok: false, error: `missing field '${field}'` }
    }
    if (typeof task[field] !== 'string') {
      return { ok: false, error: `field '${field}' must be a string` }
    }
  }
  if (!TASK_ID_RE.test(task.task_id)) {
    return { ok: false, error: "task_id must match 'ft-' + 8-32 lowercase alphanumerics" }
  }
  for (const field of [FIELD_FROM, 'to', 'return_to']) {
    if (!isFleetTaskProfile(task[field])) {
      return { ok: false, error: `field '${field}' ('${task[field]}') is not an active fleet profile` }
    }
  }
  if (task.from === task.to) {
    return { ok: false, error: 'from and to must be different profiles' }
  }
  if (!FLEET_TASK_STATUSES.includes(task.status)) {
    return { ok: false, error: `status must be one of: ${FLEET_TASK_STATUSES.join('|')}` }
  }
  if (!task.objective.trim()) {
    return { ok: false, error: 'objective is required' }
  }
  for (const field of FLEET_TASK_FIELDS) {
    const max = FLEET_TASK_LIMITS[field]
    if (max !== undefined && task[field].length > max) {
      return { ok: false, error: `field '${field}' exceeds the ${max}-char bound` }
    }
    if (CONTROL_CHARS_RE.test(task[field])) {
      return { ok: false, error: `field '${field}' contains control characters` }
    }
  }
  return { ok: true, task: { ...task } }
}

/** Build a validated Fleet Task v1 envelope. Defaults: status 'assigned',
 *  return_to = from, freshly generated task_id. */
export function buildFleetTask(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'task input must be an object' }
  }
  const from = typeof input.from === 'string' ? input.from : ''
  return validateFleetTaskObject({
    task_id: typeof input.task_id === 'string' && input.task_id ? input.task_id : newTaskId(),
    from,
    to: typeof input.to === 'string' ? input.to : '',
    status: typeof input.status === 'string' && input.status ? input.status : 'assigned',
    objective: typeof input.objective === 'string' ? input.objective : '',
    scope: typeof input.scope === 'string' ? input.scope : '',
    non_goals: typeof input.non_goals === 'string' ? input.non_goals : '',
    approval_boundary: typeof input.approval_boundary === 'string' ? input.approval_boundary : '',
    validation: typeof input.validation === 'string' ? input.validation : '',
    proof_required: typeof input.proof_required === 'string' ? input.proof_required : '',
    return_to: typeof input.return_to === 'string' && input.return_to ? input.return_to : from
  })
}

/** Canonical, deterministic, human-readable serialization of a valid task. */
export function serializeFleetTask(task) {
  const validated = validateFleetTaskObject(task)
  if (!validated.ok) {
    return validated
  }
  const lines = [FLEET_TASK_HEADER]
  for (const field of FLEET_TASK_FIELDS) {
    const value = validated.task[field]
    lines.push(value ? `${field}: ${value}` : `${field}:`)
  }
  return { ok: true, text: lines.join('\n') }
}

/** Strict parser: exact header, exact canonical field order, no extra lines,
 *  no control characters, bounded text, fleet membership, known status. */
export function parseFleetTask(text) {
  if (typeof text !== 'string') {
    return { ok: false, error: 'envelope must be a string' }
  }
  if (text.length > FLEET_TASK_MAX_TEXT) {
    return { ok: false, error: 'envelope exceeds the size bound' }
  }
  if (CONTROL_CHARS_RE.test(text.replace(/\n/g, ''))) {
    return { ok: false, error: 'envelope contains control characters' }
  }
  const lines = text.split('\n')
  if (lines[0] !== FLEET_TASK_HEADER) {
    return { ok: false, error: `envelope must start with '${FLEET_TASK_HEADER}'` }
  }
  const body = lines.slice(1)
  if (body.length !== FLEET_TASK_FIELDS.length) {
    return {
      ok: false,
      error: `envelope must carry exactly ${FLEET_TASK_FIELDS.length} fields in canonical order`
    }
  }
  const task = {}
  for (let i = 0; i < body.length; i += 1) {
    const match = /^([a-z_]+): ?(.*)$/.exec(body[i])
    const expected = FLEET_TASK_FIELDS[i]
    if (!match || match[1] !== expected) {
      return { ok: false, error: `malformed envelope: line ${i + 2} must be '${expected}: …'` }
    }
    task[match[1]] = match[2]
  }
  return validateFleetTaskObject(task)
}

// ── Fleet Task v1 — dispatch transport ────────────────────────────────────────
//
// Modern Desktop builds route through host.requestProfile. Older local-only
// builds use the active gateway's profile-scoped session RPC contract. No
// shell, terminal, daemon, auxiliary transport, or retry is involved.

export const INBOX_TITLE = 'Agent Inbox'
export const INBOX_LIST_LIMIT = 100
export const DISPATCH_TIMEOUT_MS = 15000

/** Wrap a promise with a hard timeout. The timer is cleared when the promise
 *  settles, so no lingering handle keeps the process alive. */
export function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`dispatch timed out after ${ms}ms`))
    }, ms)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      err => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/** Extract the runtime session id from a session.resume / session.create
 *  result, or null when the result is malformed. */
export function extractSessionId(res) {
  if (res && typeof res === 'object') {
    if (typeof res.session_id === 'string' && res.session_id.length > 0) {
      return res.session_id
    }
    if (
      res.session &&
      typeof res.session === 'object' &&
      typeof res.session.id === 'string' &&
      res.session.id.length > 0
    ) {
      return res.session.id
    }
  }
  return null
}

/** A resumed inbox that is already running/inflight/queued must NOT receive a
 *  new submission — it would collide with the in-flight turn. */
export function inboxBusy(res) {
  const check = obj => {
    if (!obj || typeof obj !== 'object') {
      return false
    }
    if (obj.running || obj.auto_continue || obj.hydrating) {
      return true
    }
    if (obj.inflight) {
      return true
    }
    const queued = obj.queued
    if (queued) {
      if (Array.isArray(queued)) {
        return queued.length > 0
      }
      return true
    }
    return false
  }
  return check(res) || check(res && res.info) || check(res && res.session)
}

/** Pick the exact profile route descriptor for a target from
 *  host.profileRoutes() output. Pure. Route shape:
 *  { connectionId, mode: 'local'|'remote', profile, targetProfile }.
 *  Match on targetProfile === target (never `profile`).
 *  - exactly one match → use it
 *  - several matches → the roster row's connection id may disambiguate; else fail
 *  - zero matches → bare-name fallback only for a sole-local topology
 *  Descriptors are credential-free; nothing here touches endpoints or auth. */
export function selectProfileRoute(target, routes, rosterRow = null) {
  if (!Array.isArray(routes) || routes.length === 0) {
    return { ok: false, error: `no route to profile '${target}'` }
  }
  const exact = routes.filter(r => r && typeof r === 'object' && r.targetProfile === target)
  if (exact.length === 1) {
    return { ok: true, route: exact[0] }
  }
  if (exact.length > 1) {
    const conn = rosterRow?.connection_id ?? rosterRow?.connectionId ?? null
    if (typeof conn === 'string' && conn) {
      const byConn = exact.filter(r => r.connectionId === conn)
      if (byConn.length === 1) {
        return { ok: true, route: byConn[0] }
      }
    }
    return { ok: false, error: `ambiguous profile route for '${target}': ${exact.length} sources` }
  }
  const locals = routes.filter(r => r && r.mode === 'local')
  if (routes.length === 1 && locals.length === 1) {
    return { ok: true, route: null }
  }
  return { ok: false, error: `no route to profile '${target}'` }
}

/** Resolve how to address the target through host.requestProfile: a
 *  credential-free route descriptor when the host exposes profileRoutes(),
 *  or the bare profile name on legacy/sole-local topologies. */
export async function resolveProfileRoute(target, api = host, rosterRow = null) {
  if (typeof api?.profileRoutes === 'function') {
    let routes
    try {
      routes = await api.profileRoutes()
    } catch {
      return { ok: false, error: 'profileRoutes lookup failed' }
    }
    if (!Array.isArray(routes)) {
      return { ok: false, error: 'malformed profileRoutes result' }
    }
    return selectProfileRoute(target, routes, rosterRow)
  }
  return { ok: true, route: null }
}

async function dispatchFleetTaskInner(task, api, opts) {
  const validated = validateFleetTaskObject(task)
  if (!validated.ok) {
    return validated
  }
  const { to } = validated.task
  if (!isFleetTaskProfile(to)) {
    return { ok: false, error: `target '${to}' is not an active fleet profile` }
  }
  const hasRoutedRpc = typeof api?.requestProfile === 'function'
  const hasLocalRpc = typeof api?.request === 'function'
  if (!hasRoutedRpc && !hasLocalRpc) {
    return { ok: false, error: 'dispatch bridge unavailable: no supported host RPC' }
  }

  let target = null
  if (hasRoutedRpc) {
    const route = await resolveProfileRoute(to, api, opts.rosterRow)
    if (!route.ok) {
      return route
    }
    target = route.route ?? to
  }

  // The installed pre-routing Desktop SDK exposes only host.request. Its
  // gateway still supports app-global profile scoping for session
  // list/create/resume; the returned runtime session then receives the prompt
  // on that same gateway. Modern builds use one exact route descriptor for all
  // calls. Keep errors phase-labelled and never retry.
  const rpc = async (method, payload) => {
    try {
      if (hasRoutedRpc) {
        return await api.requestProfile(target, method, payload)
      }
      return await api.request(method, payload)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(`${method} failed: ${message}`)
    }
  }

  // Resolve the target's persistent inbox conversation. session.list is
  // bounded; only an EXACT "Agent Inbox" title counts; more than one exact
  // match is ambiguous and fails closed.
  const listRes = await rpc('session.list', { limit: INBOX_LIST_LIMIT, profile: to })
  if (!listRes || typeof listRes !== 'object' || !Array.isArray(listRes.sessions)) {
    return { ok: false, error: 'malformed session.list result' }
  }
  const sessions = listRes.sessions
  if (
    sessions.some(
      s => !s || typeof s !== 'object' || typeof s.id !== 'string' || s.id.length === 0
    )
  ) {
    return { ok: false, error: 'malformed session.list result (bad session row)' }
  }
  const inboxes = sessions.filter(s => typeof s.title === 'string' && s.title === INBOX_TITLE)
  if (inboxes.length > 1) {
    return { ok: false, error: `ambiguous inbox: ${inboxes.length} sessions titled '${INBOX_TITLE}'` }
  }

  let runtimeId
  let inbox
  if (inboxes.length === 1) {
    const resumeRes = await rpc('session.resume', {
      session_id: inboxes[0].id,
      cols: 96,
      omit_messages: true,
      profile: to
    })
    runtimeId = extractSessionId(resumeRes)
    if (!runtimeId) {
      return { ok: false, error: 'malformed session.resume result (no session id)' }
    }
    if (inboxBusy(resumeRes)) {
      return {
        ok: false,
        error: `inbox for '${to}' is busy (running/inflight/queued) — task not submitted`
      }
    }
    inbox = 'resumed'
  } else {
    const createRes = await rpc('session.create', {
      cols: 96,
      source: 'desktop',
      title: INBOX_TITLE,
      profile: to
    })
    runtimeId = extractSessionId(createRes)
    if (!runtimeId) {
      return { ok: false, error: 'malformed session.create result (no session id)' }
    }
    // session.create only queues a pending title until the first prompt. The
    // automatic title generator can otherwise replace "Agent Inbox" with a
    // summary of the Fleet Task, making the next dispatch create a duplicate
    // inbox. Persist the operator title before the first prompt and fail closed
    // unless the gateway confirms the exact durable title.
    const titleRes = await rpc('session.title', {
      session_id: runtimeId,
      title: INBOX_TITLE
    })
    if (
      !titleRes ||
      typeof titleRes !== 'object' ||
      titleRes.pending === true ||
      titleRes.title !== INBOX_TITLE
    ) {
      return { ok: false, error: 'malformed session.title result (inbox title not durable)' }
    }
    inbox = 'created'
  }

  const serialized = serializeFleetTask(validated.task)
  if (!serialized.ok) {
    return serialized
  }

  // Exactly ONE submission attempt. Any failure here fails closed with NO
  // retry — a retry could deliver the same task twice.
  await rpc('prompt.submit', {
    session_id: runtimeId,
    text: serialized.text
  })

  // Accepted dispatch metadata ONLY — this is delivery acceptance, not task
  // completion. The target reports its own status/proof in its inbox thread.
  return {
    ok: true,
    accepted: {
      task_id: validated.task.task_id,
      from: validated.task.from,
      to,
      status: validated.task.status,
      session_id: runtimeId,
      inbox,
      submitted_at: new Date().toISOString()
    }
  }
}

/** Dispatch a validated Fleet Task v1 envelope into the target's persistent
 *  Agent Inbox through routed RPC, or the older local profile-scoped gateway
 *  contract. Fails closed on malformed/ambiguous RPC results,
 *  unknown/unmanaged targets, sender==target, unavailable RPC, or timeout.
 *  Never retries. */
export async function dispatchFleetTask(task, api = host, opts = {}) {
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DISPATCH_TIMEOUT_MS
  try {
    return await withTimeout(dispatchFleetTaskInner(task, api, opts), timeoutMs)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** The Fleet Task v1 contract note the @mention middleware appends when the
 *  draft mentions active fleet profiles. It TEACHES the envelope and demands
 *  that nothing be reported as completed without the target's reply. */
export function mentionFleetNote(mentioned) {
  const targets = mentioned.map(name => `agent '${name}'`).join(' and ')
  return (
    `\n\n[Fleet Task v1: the message above is a structured assignment for ${targets}. ` +
    `Dispatch it as a Fleet Task v1 envelope into that agent's "Agent Inbox" conversation — ` +
    `prefer the Bots pane "Assign task…" action, or emit exactly:\n\n` +
    `FLEET-TASK v1\n` +
    `task_id: ft-<generated>\n` +
    `from: <your profile name>\n` +
    `to: ${mentioned[0]}\n` +
    `status: assigned\n` +
    `objective: <one sentence: deliverable and why>\n` +
    `scope: <allowed work>\n` +
    `non_goals: <explicitly out of scope>\n` +
    `approval_boundary: <what must not happen without approval>\n` +
    `validation: <how the result will be checked>\n` +
    `proof_required: <evidence to return>\n` +
    `return_to: <your profile name>\n\n` +
    `Do not claim the task completed: wait for the target's structured reply and report only what it returns.]`
  )
}


/** Captured in register() so components can reach plugin storage. */
let pluginCtx = null

/** Live roster snapshot for imperative handlers (context menus). */
const $lastRoster = atom([])

/** Bot the Routines tile is scoped to. Follows the live gateway profile
 *  (the bot you're actually chatting with) and roster clicks. */
const $selectedBot = atom('default')

/** Per-bot appearance + display meta, persisted via ctx.storage:
 *  { [botName]: { shape, color, title } } */
const $botMeta = atom({})

function saveBotMeta(name, patch) {
  const next = { ...$botMeta.get(), [name]: { ...($botMeta.get()[name] || {}), ...patch } }
  $botMeta.set(next)

  // Local plugin storage: instant, and the fallback for older gateways.
  try {
    Promise.resolve(pluginCtx?.storage?.set?.('bot-meta', next)).catch(() => undefined)
  } catch {
    /* storage unavailable — look persists for this window only */
  }

  // Server-side (source of truth when supported): profile.yaml ui_meta,
  // namespaced under this plugin's id — every client machine sees the same
  // roster. Older gateways reject the param shape; that's fine, local wins.
  // Data-URL fields are stripped from ui_meta (64KB cap, rides every
  // profiles.list); the avatar IMAGE goes to the profile asset store
  // instead (profiles.set_asset), which is server-side and uncapped by the
  // list call — so pfps follow the profile across machines too.
  try {
    const { image, pet, ...rest } = next[name] || {}
    host
      .request('profiles.configure', { name, ui_meta: { 'hermes-bots': rest } })
      .catch(() => undefined)
  } catch {
    /* older gateway */
  }

  // Avatar image → profile asset store (feature-detected; local storage
  // remains the fallback rendering source on older gateways).
  if ('image' in patch) {
    try {
      const req = patch.image
        ? host.request('profiles.set_asset', { name, asset: 'avatar', data: patch.image })
        : host.request('profiles.set_asset', { name, asset: 'avatar', clear: true })
      req.catch(() => undefined)
    } catch {
      /* older gateway */
    }
  }
}

/** Fetch server-side avatars for roster rows flagged has_avatar when the
 *  local cache doesn't already have an image for them. Fire-and-forget. */
const avatarFetchInflight = new Set()

function pullServerAvatars(roster) {
  for (const bot of roster) {
    if (!bot.has_avatar || avatarFetchInflight.has(bot.name)) {
      continue
    }

    if ($botMeta.get()[bot.name]?.image) {
      continue
    }

    avatarFetchInflight.add(bot.name)
    host
      .request('profiles.get_asset', { name: bot.name, asset: 'avatar' })
      .then(res => {
        if (res?.found && res.data) {
          const current = $botMeta.get()
          $botMeta.set({ ...current, [bot.name]: { ...(current[bot.name] || {}), image: res.data } })

          try {
            Promise.resolve(pluginCtx?.storage?.set?.('bot-meta', $botMeta.get())).catch(() => undefined)
          } catch {
            /* no storage */
          }
        }
      })
      .catch(() => undefined)
      .finally(() => avatarFetchInflight.delete(bot.name))
  }
}

/** Server ui_meta (per roster row) beats local storage for the compact
 *  fields it carries; local-only fields (avatar image data URL, extracted
 *  pet icon) are PRESERVED — the server copy never includes them, so a
 *  naive replace would wipe a just-saved image avatar on the next roster
 *  paint. Local also fills gaps for older gateways. */
function mergeServerMeta(roster) {
  const local = $botMeta.get()
  let changed = false
  const next = { ...local }

  for (const bot of roster) {
    const server = bot.ui_meta?.['hermes-bots']
    if (server && typeof server === 'object') {
      const mine = next[bot.name] || {}
      const merged = { ...mine, ...server }

      // Local-only fields survive the server overlay.
      if (mine.image) {
        merged.image = mine.image
      }

      if (JSON.stringify(next[bot.name] || null) !== JSON.stringify(merged)) {
        next[bot.name] = merged
        changed = true
      }
    }
  }

  if (changed) {
    $botMeta.set(next)
  }
}

/** Clone a bot: profile (config/skills/SOUL/memory via clone_from) + look.
 *  Name is "<base>-2", "-3", … — first free slot against the live roster. */
async function duplicateBot(bot, roster) {
  const base = bot.name
  let name = null
  for (let n = 2; n < 100; n++) {
    const candidate = `${base}-${n}`.slice(0, 64)
    if (!roster.some(b => b.name === candidate)) {
      name = candidate
      break
    }
  }

  if (!name) {
    throw new Error('No free name for the duplicate.')
  }

  await host.request('profiles.create', {
    name,
    clone_from: base,
    description: bot.description || ''
  })

  // Same look: avatar shape/color/image, pet, and a "(copy)" title so the
  // two are tellable apart in the roster until the user renames.
  const meta = $botMeta.get()[base]
  if (meta) {
    saveBotMeta(name, {
      ...meta,
      title: meta.title ? `${meta.title} (copy)` : ''
    })
  }

  return name
}

// ── avatars (shape + color + eyes) ──────────────────────────────────────────

// The original flat shapes. Sigils ('sigil-N') and platonic
// solids remain render-only so any bot that picked one during the experiments
// keeps its look.
const AVATAR_SHAPES = ['circle', 'squircle', 'pill', 'triangle', 'hexagon', 'cloud', 'drop']

/** xorshift PRNG seeded from a string — stable across sessions/platforms. */
function sigilRng(text) {
  let h = 2166136261
  for (const ch of text) {
    h ^= ch.charCodeAt(0)
    h = Math.imul(h, 16777619)
  }
  let state = h >>> 0 || 88675123
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 4294967296
  }
}

/**
 * Angular hermetic sigil: strokes on the left half of a 5-column grid,
 * mirrored right, plus a chance of a diamond ring. Returns SVG path strings.
 */
function sigilGeometry(name, seed) {
  const rng = sigilRng(`${name}::${seed}`)
  const gx = i => 6 + i * 7 // 5 cols: 6..34
  const gy = j => 8 + j * 6 // 5 rows: 8..32
  const strokes = []
  const segments = 4 + Math.floor(rng() * 3)

  for (let k = 0; k < segments; k++) {
    const x1 = Math.floor(rng() * 3) // left half incl. center
    const y1 = Math.floor(rng() * 5)
    const x2 = Math.min(2, Math.max(0, x1 + (rng() > 0.5 ? 1 : -1)))
    const y2 = Math.min(4, Math.max(0, y1 + Math.floor(rng() * 3) - 1))

    strokes.push(`M${gx(x1)} ${gy(y1)} L${gx(x2)} ${gy(y2)}`)
    // mirror (col i → col 4-i)
    strokes.push(`M${gx(4 - x1)} ${gy(y1)} L${gx(4 - x2)} ${gy(y2)}`)

    // occasional cross-tie through the axis for connectedness
    if (rng() > 0.6) {
      strokes.push(`M${gx(x2)} ${gy(y2)} L${gx(4 - x2)} ${gy(y2)}`)
    }
  }

  // spine down the axis grounds every variant
  strokes.push(`M20 ${gy(0)} L20 ${gy(4)}`)

  const ring = rng() > 0.45 ? 'M20 4 L36 20 L20 36 L4 20 Z' : null
  return { strokes: strokes.join(' '), ring }
}

const AVATAR_COLORS = [
  '#f5f5f4', // white
  '#8d6748', // brown
  '#ef4444', // red
  '#f97316', // orange
  '#14b8a6', // teal
  '#38bdf8', // cyan
  '#3b40c8', // royal blue
  '#8b5cf6', // violet
  '#ec4899', // magenta
  '#9ca3af' // silver
]

/** Perceptual luminance — eyes/pupils flip light on dark bodies (ink, oxblood). */
function isDarkColor(hex) {
  try {
    const n = parseInt(hex.slice(1), 16)
    const r = (n >> 16) & 255
    const g = (n >> 8) & 255
    const b = n & 255
    return 0.2126 * r + 0.7152 * g + 0.0722 * b < 110
  } catch {
    return false
  }
}

function defaultShapeFor(name) {
  let hash = 0
  for (const ch of name) {
    hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  }
  return AVATAR_SHAPES[hash % AVATAR_SHAPES.length]
}

/** The colored body of the avatar (no eyes). Platonic solids are a filled
 *  silhouette + translucent internal edge lines (the projected wireframe);
 *  legacy flat shapes keep their old geometry so stored picks still render. */
function shapeNode(shape, color, botName = 'agent') {
  if (shape.startsWith('sigil-')) {
    const seed = Number(shape.slice(6)) || 0
    const { strokes, ring } = sigilGeometry(botName, seed)
    const sw = { fill: 'none', stroke: color, strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round' }
    return jsxs('g', {
      children: [
        ring ? jsx('path', { d: ring, fill: 'none', stroke: color, strokeWidth: 1.2, opacity: 0.5 }) : null,
        jsx('path', { d: strokes, ...sw })
      ]
    })
  }

  const stroke = { fill: color, stroke: color, strokeWidth: 7, strokeLinejoin: 'round' }
  const edge = { fill: 'none', stroke: 'rgba(0,0,0,0.4)', strokeWidth: 1.4, strokeLinejoin: 'round', strokeLinecap: 'round' }
  const face = { fill: color, stroke: 'rgba(0,0,0,0.4)', strokeWidth: 1.4, strokeLinejoin: 'round' }

  switch (shape) {
    // ── platonic solids ──
    case 'tetrahedron':
      return jsxs('g', {
        children: [
          jsx('path', { d: 'M20 5 L36 33 L4 33 Z', ...face }),
          jsx('path', { d: 'M20 5 L20 25 M4 33 L20 25 M36 33 L20 25', ...edge })
        ]
      })
    case 'cube':
      return jsxs('g', {
        children: [
          jsx('path', { d: 'M20 4 L33 11 L33 29 L20 36 L7 29 L7 11 Z', ...face }),
          jsx('path', { d: 'M7 11 L20 18 L33 11 M20 18 L20 36', ...edge })
        ]
      })
    case 'octahedron':
      return jsxs('g', {
        children: [
          jsx('path', { d: 'M20 3 L36 20 L20 37 L4 20 Z', ...face }),
          jsx('path', { d: 'M4 20 L36 20 M20 3 L20 37', ...edge })
        ]
      })
    case 'dodecahedron':
      return jsxs('g', {
        children: [
          jsx('path', {
            d: 'M20 3 L30 6.2 L36.2 14.7 L36.2 25.3 L30 33.8 L20 37 L10 33.8 L3.8 25.3 L3.8 14.7 L10 6.2 Z',
            ...face
          }),
          jsx('path', {
            d:
              'M20 12 L27.6 17.5 L24.7 26.5 L15.3 26.5 L12.4 17.5 Z ' +
              'M20 12 L20 3 M27.6 17.5 L36.2 14.7 M24.7 26.5 L30 33.8 M15.3 26.5 L10 33.8 M12.4 17.5 L3.8 14.7',
            ...edge
          })
        ]
      })
    case 'icosahedron':
      return jsxs('g', {
        children: [
          jsx('path', { d: 'M20 3 L34.7 11.5 L34.7 28.5 L20 37 L5.3 28.5 L5.3 11.5 Z', ...face }),
          jsx('path', {
            d:
              'M20 11 L27.8 24.5 L12.2 24.5 Z ' +
              'M20 11 L20 3 M20 11 L34.7 11.5 M20 11 L5.3 11.5 ' +
              'M27.8 24.5 L34.7 11.5 M27.8 24.5 L34.7 28.5 M27.8 24.5 L20 37 ' +
              'M12.2 24.5 L5.3 11.5 M12.2 24.5 L5.3 28.5 M12.2 24.5 L20 37',
            ...edge
          })
        ]
      })

    // ── legacy flat shapes (stored picks from earlier versions) ──
    case 'squircle':
      return jsx('rect', { x: 3, y: 3, width: 34, height: 34, rx: 11, fill: color })
    case 'pill':
      return jsx('rect', { x: 2, y: 7, width: 36, height: 26, rx: 13, fill: color })
    case 'triangle':
      return jsx('path', { d: 'M20 5.5 L36 33.5 L4 33.5 Z', ...stroke })
    case 'hexagon':
      return jsx('path', { d: 'M20 3.5 L34.5 11.75 L34.5 28.25 L20 36.5 L5.5 28.25 L5.5 11.75 Z', ...stroke })
    case 'cloud':
      return jsx('path', {
        d: 'M11 32 a7.5 7.5 0 0 1 -1 -14.9 A9.5 9.5 0 0 1 29 12.5 A7 7 0 0 1 30 32 Z',
        fill: color
      })
    case 'drop':
      return jsx('path', { d: 'M20 3 C20 3 6 20 6 27 a14 13.5 0 0 0 28 0 C34 20 20 3 20 3 Z', fill: color })
    default:
      return jsx('circle', { cx: 20, cy: 20, r: 17.5, fill: color })
  }
}

const EYE_Y = {
  // solids: eyes sit on the upper face region, clear of the busiest edges
  tetrahedron: 26,
  cube: 22.5,
  octahedron: 14.5,
  dodecahedron: 20,
  icosahedron: 17.5,
  // legacy
  circle: 17,
  squircle: 17,
  pill: 20,
  triangle: 25,
  hexagon: 17,
  cloud: 22,
  drop: 24
}

// Solids draw eyes slightly tighter so they read as ON a face.
const EYE_X = {
  tetrahedron: [16.5, 23.5],
  cube: [15, 25],
  octahedron: [16, 24],
  dodecahedron: [16.5, 23.5],
  icosahedron: [16.5, 23.5]
}

/**
 * The face. `mood`: 'idle' (blinks every few seconds), 'work' (eyes scan
 * left-right), 'error' (X X). Eyes flip light-on-dark for ink/oxblood bodies.
 */
function BotFace({ shape, color, image, size = 36, name = 'agent', mood = 'idle' }) {
  const [blink, setBlink] = useState(false)
  const [scanX, setScanX] = useState(0)

  useEffect(() => {
    if (mood === 'work') {
      // scan: pupils sweep left → right → left
      let dir = 1
      let x = 0
      const t = setInterval(() => {
        x += dir
        if (x >= 2 || x <= -2) {
          dir = -dir
        }
        setScanX(x)
      }, 180)
      return () => clearInterval(t)
    }

    if (mood === 'idle') {
      // blink: 120ms closed, randomized 3-7s apart
      let closeTimer = null
      const schedule = () => {
        closeTimer = setTimeout(() => {
          setBlink(true)
          setTimeout(() => {
            setBlink(false)
            schedule()
          }, 120)
        }, 3000 + Math.random() * 4000)
      }
      schedule()
      return () => clearTimeout(closeTimer)
    }

    return undefined
  }, [mood])

  // A custom image (uploaded or generated) replaces the vector face.
  if (image) {
    return jsx('img', {
      src: image,
      alt: '',
      'aria-hidden': true,
      style: { width: size, height: size, borderRadius: '22%', objectFit: 'cover', display: 'block' }
    })
  }

  const isSigil = shape.startsWith('sigil-')
  const eyeY = isSigil ? 14 : (EYE_Y[shape] ?? 17)
  const [eyeL, eyeR] = isSigil ? [16, 24] : (EYE_X[shape] ?? [15.5, 24.5])
  // Sigils are line art (no fill behind the eyes) → eyes in the sigil color.
  // Filled bodies: dark eyes on light colors, parchment eyes on dark colors.
  const eyeFill = isSigil ? color : isDarkColor(color) ? 'rgba(232,220,195,0.95)' : 'rgba(0,0,0,0.85)'

  const eyes =
    mood === 'error'
      ? jsx('path', {
          d: `M${eyeL - 2} ${eyeY - 2} L${eyeL + 2} ${eyeY + 2} M${eyeL + 2} ${eyeY - 2} L${eyeL - 2} ${eyeY + 2} ` +
            `M${eyeR - 2} ${eyeY - 2} L${eyeR + 2} ${eyeY + 2} M${eyeR + 2} ${eyeY - 2} L${eyeR - 2} ${eyeY + 2}`,
          stroke: eyeFill,
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          fill: 'none'
        })
      : blink
        ? jsx('path', {
            d: `M${eyeL - 2.2} ${eyeY} L${eyeL + 2.2} ${eyeY} M${eyeR - 2.2} ${eyeY} L${eyeR + 2.2} ${eyeY}`,
            stroke: eyeFill,
            strokeWidth: 1.8,
            strokeLinecap: 'round',
            fill: 'none'
          })
        : jsxs('g', {
            children: [
              jsx('circle', { cx: eyeL + scanX, cy: eyeY, r: 2.4, fill: eyeFill }),
              jsx('circle', { cx: eyeR + scanX, cy: eyeY, r: 2.4, fill: eyeFill })
            ]
          })

  return jsxs('svg', {
    viewBox: '0 0 40 40',
    width: size,
    height: size,
    'aria-hidden': true,
    children: [shapeNode(shape, color, name), eyes]
  })
}

function botAppearance(name, meta) {
  return {
    shape: meta?.shape || defaultShapeFor(name),
    color: meta?.color || profileColor(name),
    image: meta?.image || null
  }
}

// ── image avatars: upload from device + generate via image.generate ─────────

/** Downscale to a small square so plugin storage stays light. */
function normalizeAvatarImage(dataUrl, edge = 256) {
  return new Promise(resolve => {
    const img = new Image()
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = edge
        canvas.height = edge
        const ctx2d = canvas.getContext('2d')
        const side = Math.min(img.width, img.height)
        ctx2d.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, edge, edge)
        resolve(canvas.toDataURL('image/png'))
      } catch {
        resolve(dataUrl)
      }
    }
    img.onerror = () => resolve(dataUrl)
    img.src = dataUrl
  })
}

function pickImageFromDevice() {
  return new Promise(resolve => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/png,image/jpeg,image/webp,image/gif'
    input.onchange = () => {
      const file = input.files?.[0]

      if (!file) {
        return resolve(null)
      }

      if (file.size > 15_000_000) {
        host.notify({ kind: 'error', message: 'Image too large (max 15MB).' })
        return resolve(null)
      }

      const reader = new FileReader()
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(file)
    }
    input.click()
  })
}

/** Cached probe: does the gateway have an image backend? A `false` answer
 *  is re-checked on every dialog open — the gateway may have been restarted
 *  (picking up image.generate) or a backend enabled since the last probe.
 *  Only `true` is sticky. */
const $imagenAvailable = atom(null)
let imagenProbeInflight = null

function probeImagen() {
  if (imagenProbeInflight) {
    return imagenProbeInflight
  }

  imagenProbeInflight = host
    .request('image.generate', { probe: true })
    .then(res => $imagenAvailable.set(Boolean(res?.available)))
    .catch(() => $imagenAvailable.set(false))
    .finally(() => {
      imagenProbeInflight = null
    })

  return imagenProbeInflight
}

async function generateAvatarImage(bot, title, description) {
  const who = [title || bot, description].filter(Boolean).join(' — ')
  const res = await host.request('image.generate', {
    prompt:
      `Cute minimal robot avatar for an AI agent named "${who}". ` +
      'Friendly simple mascot face, bold flat vector style, solid color background, centered, no text.',
    aspect_ratio: 'square'
  })

  if (!res?.success) {
    throw new Error(res?.error || 'generation failed')
  }

  // image_data (data URL) works over local AND remote gateways; the raw
  // backend URL is the fallback when the gateway couldn't inline it.
  return res.image_data || res.image
}

/** Shape grid + color swatches, shared by Edit Profile and New Agent.
 *  Layout uses inline grid styles — arbitrary Tailwind classes like
 *  `grid-cols-7` are NOT in the app's precompiled CSS, which collapsed
 *  this into a single vertical column. */
function AvatarPicker({ shape, color, image, onShape, onColor, onImage, generateSeed }) {
  const pickerName = generateSeed?.name || 'agent'
  const imagen = useValue($imagenAvailable)
  const [tab, setTab] = useState('bot')
  const [describe, setDescribe] = useState('')
  const [genBusy, setGenBusy] = useState(false)

  if (imagen === null) {
    void probeImagen()
  }

  // Re-check a stale "unavailable" whenever the user lands on the Generate
  // tab — the gateway may have restarted with image.generate since.
  const goTab = id => {
    setTab(id)

    if (id === 'generate' && $imagenAvailable.get() === false) {
      $imagenAvailable.set(null)
      void probeImagen()
    }
  }

  const upload = async () => {
    const raw = await pickImageFromDevice()

    if (raw) {
      onImage(await normalizeAvatarImage(raw))
    }
  }

  const generate = async () => {
    if (genBusy) {
      return
    }

    setGenBusy(true)

    try {
      const custom = describe.trim()
      const img = custom
        ? await (async () => {
            const res = await host.request('image.generate', {
              prompt: `${custom}. Avatar for an AI agent: centered, bold flat vector style, solid color background, no text.`,
              aspect_ratio: 'square'
            })

            if (!res?.success) {
              throw new Error(res?.error || 'generation failed')
            }

            return res.image_data || res.image
          })()
        : await generateAvatarImage(generateSeed?.name || 'agent', generateSeed?.title, generateSeed?.description)

      if (img) {
        onImage(await normalizeAvatarImage(img))
      }
    } catch (err) {
      host.notifyError(err, 'Avatar generation failed')
    } finally {
      setGenBusy(false)
    }
  }

  const tabButton = (id, label) =>
    jsx(
      'button',
      {
        type: 'button',
        className: cn(
          'rounded-full px-3 py-1 text-xs font-medium transition-colors',
          tab === id
            ? 'bg-(--chrome-action-hover) text-foreground'
            : 'text-(--ui-text-tertiary) hover:text-(--ui-text-secondary)'
        ),
        onClick: () => goTab(id),
        children: label
      },
      id
    )

  return jsxs('div', {
    className: 'grid justify-items-center gap-3',
    children: [
      // Tab pills: Bot | Generate | Upload | Pet
      jsxs('div', {
        className: 'flex items-center gap-1',
        children: [tabButton('bot', 'Bot'), tabButton('generate', 'Generate'), tabButton('upload', 'Upload'), tabButton('pet', 'Pet')]
      }),

      image && tab !== 'generate'
        ? jsx(Button, {
            type: 'button',
            variant: 'ghost',
            size: 'sm',
            onClick: () => onImage(null),
            children: 'Remove image — use shape'
          })
        : null,

      tab === 'bot'
        ? jsxs('div', {
            className: 'grid justify-items-center gap-3',
            children: [
              jsx('div', {
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                  gap: '6px',
                  justifyItems: 'center'
                },
                children: AVATAR_SHAPES.map(s =>
                  jsx(
                    'button',
                    {
                      type: 'button',
                      className: cn(
                        'flex items-center justify-center rounded-md transition-colors hover:bg-(--chrome-action-hover)',
                        s === shape && !image && 'ring-1 ring-(--ui-accent)'
                      ),
                      style: { width: 44, height: 44 },
                      onClick: () => {
                        onImage(null)
                        onShape(s)
                      },
                      children: jsx(BotFace, { shape: s, color, size: 32, name: pickerName })
                    },
                    s
                  )
                )
              }),
              jsx('div', {
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'repeat(5, minmax(0, 1fr))',
                  gap: '8px',
                  justifyItems: 'center'
                },
                children: AVATAR_COLORS.map(c =>
                  jsx(
                    'button',
                    {
                      type: 'button',
                      className: cn(
                        'rounded-full transition-transform hover:scale-110',
                        c === color && 'ring-2 ring-(--ui-accent) ring-offset-1 ring-offset-(--ui-bg, transparent)'
                      ),
                      style: { width: 22, height: 22, backgroundColor: c },
                      onClick: () => onColor(c)
                    },
                    c
                  )
                )
              })
            ]
          })
        : null,

      tab === 'generate'
        ? imagen
          ? jsxs('div', {
              className: 'grid w-full gap-2',
              children: [
                jsx(Textarea, {
                  className: 'min-h-16 text-xs',
                  placeholder: 'Describe your avatar…',
                  value: describe,
                  onChange: event => setDescribe(event.target.value)
                }),
                jsxs(Button, {
                  type: 'button',
                  variant: 'secondary',
                  className: 'w-full justify-center',
                  disabled: genBusy,
                  onClick: generate,
                  children: [
                    genBusy
                      ? jsx(GlyphSpinner, { spinner: 'breathe', className: 'mr-1 text-[0.8rem]' })
                      : jsx(Codicon, { name: 'sparkle', className: 'mr-1 text-[0.8rem]' }),
                    genBusy ? 'Generating…' : 'Generate'
                  ]
                }),
                describe.trim()
                  ? null
                  : jsx('div', {
                      className: 'text-center text-[0.65rem] text-(--ui-text-quaternary)',
                      children: 'Leave blank to generate from the agent\u2019s name and description.'
                    })
              ]
            })
          : jsx('div', {
              className: 'px-2 py-3 text-center text-xs leading-5 text-(--ui-text-tertiary)',
              children:
                imagen === false
                  ? 'No image model available. If you just enabled one (or updated Hermes), restart the gateway: Ctrl+K → "Restart gateway".'
                  : 'Checking image backend…'
            })
        : null,

      tab === 'upload'
        ? jsxs(Button, {
            type: 'button',
            variant: 'secondary',
            className: 'w-full justify-center',
            onClick: upload,
            children: [jsx(Codicon, { name: 'device-camera', className: 'mr-1 text-[0.8rem]' }), 'Choose an image…']
          })
        : null,

      tab === 'pet' ? jsx(PetTab, { image, onImage }) : null
    ]
  })
}

// ── pet tab: attach a petdex companion that lives beside the avatar ─────────

// A petdex "spritesheet" is the FULL animation sheet (1536×1872 webp, ~2MB;
// 8×9 grid of 192×208 frames). Using it as an <img> both downloads megabytes
// per tile and shows the whole sheet squashed. Extract frame 0 once per slug
// via canvas, downscale to 96px, and cache the data URL. Concurrency-capped
// so opening the tab doesn't fire dozens of 2MB fetches at once.
const PET_FRAME_W = 192
const PET_FRAME_H = 208
const petFrameCache = new Map()
let petFetchActive = 0
const petFetchQueue = []

function pumpPetQueue() {
  while (petFetchActive < 4 && petFetchQueue.length) {
    const job = petFetchQueue.shift()
    petFetchActive++
    job().finally(() => {
      petFetchActive--
      pumpPetQueue()
    })
  }
}

function petFrameIcon(spriteUrl) {
  if (!spriteUrl) {
    return Promise.resolve(null)
  }

  if (!petFrameCache.has(spriteUrl)) {
    petFrameCache.set(
      spriteUrl,
      new Promise(resolve => {
        petFetchQueue.push(async () => {
          try {
            const resp = await fetch(spriteUrl)
            const blob = await resp.blob()
            // Crop frame 0 during decode — never materialize the full sheet.
            const bitmap = await createImageBitmap(blob, 0, 0, PET_FRAME_W, PET_FRAME_H)
            const canvas = document.createElement('canvas')
            canvas.width = 96
            canvas.height = 104
            canvas.getContext('2d').drawImage(bitmap, 0, 0, 96, 104)
            bitmap.close()
            resolve(canvas.toDataURL('image/png'))
          } catch {
            resolve(null)
          }
        })
        pumpPetQueue()
      })
    )
  }

  return petFrameCache.get(spriteUrl)
}

/** One pet tile image: frame 0 only, resolved lazily through the cache. */
function PetThumb({ spriteUrl, size = 40 }) {
  const [icon, setIcon] = useState(null)

  useEffect(() => {
    let alive = true
    petFrameIcon(spriteUrl).then(url => {
      if (alive) {
        setIcon(url)
      }
    })
    return () => {
      alive = false
    }
  }, [spriteUrl])

  if (!icon) {
    return jsx('div', {
      style: { width: size, height: size, borderRadius: 6, background: 'var(--chrome-action-hover, rgba(255,255,255,0.06))' }
    })
  }

  return jsx('img', {
    src: icon,
    alt: '',
    style: { width: size, height: size, objectFit: 'contain', imageRendering: 'pixelated', borderRadius: 6 }
  })
}

function PetTab({ image, onImage }) {
  // Selection is dialog-local: committed by the dialog's Save like any
  // uploaded/generated image (a direct meta write here gets clobbered by
  // Save's own image state).
  const [selectedSlug, setSelectedSlug] = useState(null)
  const { data, isLoading } = useQuery({
    queryKey: [ID, 'pet-gallery'],
    queryFn: () => host.request('pet.gallery', {}),
    staleTime: 300000
  })
  const [query, setQuery] = useState('')
  // Windowed rendering: the gallery is 4500+ pets — mounting an <img> per pet
  // froze the dialog. Render `limit` at a time and grow on scroll-to-bottom.
  const [limit, setLimit] = useState(24)
  const pets = data?.pets ?? []

  if (isLoading) {
    return jsx('div', {
      className: 'flex justify-center py-4',
      children: jsx(GlyphSpinner, { spinner: 'breathe', className: 'text-(--ui-text-tertiary)' })
    })
  }

  if (!pets.length) {
    return jsx('div', {
      className: 'px-2 py-3 text-center text-xs text-(--ui-text-tertiary)',
      children: 'No pets in the petdex gallery. Run `hermes pets` to explore.'
    })
  }

  const q = query.trim().toLowerCase()
  const filtered = q
    ? pets.filter(pet => (pet.displayName || '').toLowerCase().includes(q) || (pet.slug || '').includes(q))
    : pets
  // Installed and curated pets surface first — they're the likeliest picks.
  const ranked = filtered.slice().sort((a, b) => {
    const rank = pet => (pet.installed ? 0 : pet.curated ? 1 : 2)
    return rank(a) - rank(b)
  })
  const visible = ranked.slice(0, limit)

  const onScroll = event => {
    const el = event.currentTarget

    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 120 && limit < ranked.length) {
      setLimit(prev => Math.min(prev + 24, ranked.length))
    }
  }

  return jsxs('div', {
    className: 'grid w-full gap-2',
    children: [
      jsx('div', {
        className: 'text-center text-[0.65rem] text-(--ui-text-quaternary)',
        children: 'Pick a pet as this agent’s profile picture.'
      }),
      jsx(Input, {
        className: 'h-7 text-xs',
        placeholder: `Search ${pets.length} pets…`,
        value: query,
        onChange: event => {
          setQuery(event.target.value)
          setLimit(24)
        }
      }),
      image && selectedSlug
        ? jsx(Button, {
            type: 'button',
            variant: 'ghost',
            size: 'sm',
            className: 'justify-center',
            onClick: () => {
              setSelectedSlug(null)
              onImage(null)
            },
            children: 'Remove — back to shape avatar'
          })
        : null,
      filtered.length === 0
        ? jsx('div', {
            className: 'py-3 text-center text-xs text-(--ui-text-quaternary)',
            children: 'No pets match.'
          })
        : jsxs('div', {
            onScroll,
            style: { maxHeight: 220, overflowY: 'auto' },
            children: [
              jsx('div', {
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                  gap: '6px'
                },
                children: visible.map(pet =>
                  jsxs(
                    'button',
                    {
                      type: 'button',
                      className: cn(
                        'grid justify-items-center gap-1 rounded-md p-1.5 transition-colors hover:bg-(--chrome-action-hover)',
                        selectedSlug === pet.slug && 'ring-1 ring-(--ui-accent)'
                      ),
                      onClick: () => {
                        // The pet IS the profile picture: extract frame 0
                        // and hand it to the dialog as the avatar image.
                        // Persisted when the user hits Save.
                        setSelectedSlug(pet.slug)
                        void petFrameIcon(pet.spritesheetUrl).then(icon => {
                          if (icon) {
                            onImage(icon)
                          } else {
                            setSelectedSlug(null)
                            host.notify({ kind: 'error', message: 'Could not load that pet — try another.' })
                          }
                        })
                      },
                      children: [
                        jsx(PetThumb, { spriteUrl: pet.spritesheetUrl, size: 40 }),
                        jsx('span', {
                          className: 'w-full truncate text-center text-[0.6rem] text-(--ui-text-tertiary)',
                          children: pet.displayName
                        })
                      ]
                    },
                    pet.slug
                  )
                )
              }),
              limit < ranked.length
                ? jsx('div', {
                    className: 'py-2 text-center text-[0.65rem] text-(--ui-text-quaternary)',
                    children: `Scroll for more (${limit} of ${ranked.length})`
                  })
                : null
            ]
          })
    ]
  })
}

// ── data ─────────────────────────────────────────────────────────────────────

function useRoster() {
  return useQuery({
    queryKey: ROSTER_KEY,
    queryFn: () => host.request('profiles.list', {}),
    refetchInterval: 12000,
    staleTime: 5000,
    // Remote (SSH) gateways connect slowly and drop on sleep/wake; keep
    // retrying instead of latching a terminal error card.
    retry: true,
    retryDelay: attempt => Math.min(15000, 1000 * 2 ** attempt)
  })
}

function displayName(bot, meta) {
  if (meta?.title?.trim()) {
    return meta.title.trim()
  }

  const raw = (bot.title || bot.name || '').replace(/[-_]+/g, ' ').trim()
  return raw.replace(/\b\w/g, ch => ch.toUpperCase())
}

function slugify(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

/** SOUL.md for a new bot: identity + how to message the other bots. */
function composeSoul({ name, title, description, roster, customSoul }) {
  if (customSoul && customSoul.trim()) {
    return customSoul
  }

  const teammates = roster.filter(b => b.name !== name)
  const lines = [
    `# ${displayName({ name, title })}`,
    '',
    title ? `**Role:** ${title}` : null,
    description ? `**Mission:** ${description}` : null,
    '',
    `You are ${displayName({ name, title })}, a persistent named agent (profile \`${name}\`) on this machine.`,
    'You keep your own memory, skills, and conversation history across sessions.',
    '',
    '## Messaging other agents',
    '',
    'You work alongside other named agents. Every agent (including you) has a',
    'persistent chat titled "Agent Inbox" where agent-to-agent messages land.',
    'To message a teammate, deliver into THEIR inbox via the terminal:',
    '',
    '```',
    'hermes -p <agent-name> chat -c "Agent Inbox" -q "[Message from agent \'' + name + '\'] your message"',
    '```',
    '',
    '(`-c "Agent Inbox"` appends to that named conversation, creating it on',
    'first use — never a throwaway session. Always open with the',
    "[Message from agent '" + name + "'] prefix so they know who is talking.)",
    'Their reply prints to stdout — relay the relevant part back to the user,',
    'and mention it came from that agent.',
    '',
    'If a message in YOUR chat starts with "[Message from agent \'<name>\']",',
    'it is a teammate messaging you, not the user. Answer it directly; if a',
    'reply back is needed, use the same command aimed at their inbox.',
    '',
    'When the user writes @<agent-name> or says "ask <name> to ..." /',
    '"tell <name> ...", that is a handoff: message that agent, wait for the',
    'reply, and report back.',
    '',
    'Current teammates:',
    ...(teammates.length
      ? teammates.map(b => `- \`${b.name}\`${b.description ? ` — ${b.description}` : ''}`)
      : ['- (none yet — the roster grows as agents are created)'])
  ]

  return lines.filter(line => line !== null).join('\n')
}

// ── bot row ──────────────────────────────────────────────────────────────────

function BotRow({ bot, onEdit, variant = 'standard', fixedTitle = null }) {
  const activeProfile = useValue(host.state.profile)
  const meta = useValue($botMeta)[bot.name]
  const last = bot.last_session
  const isActive = bot.name === activeProfile
  const { shape, color, image } = botAppearance(bot.name, meta)
  const gatewayState = useValue(host.state.gateway)

  // busy/idle from push signals (gateway + active profile) and the roster's
  // last_session — no poll loops. 'busy' eyes scan; everything else idles.
  const status = computeBotStatus(bot.name, {
    activeProfile,
    gatewayState,
    lastActive: last?.last_active,
    now: Date.now()
  })
  const botMood = status === 'busy' ? 'work' : 'idle'

  // Managed bots carry their fixed cockpit title; unmanaged bots keep the
  // user-editable title from bot-meta (displayName fallback unchanged).
  const title = fixedTitle || displayName(bot, meta)
  const showHandle = fixedTitle
    ? fixedTitle.trim().toLowerCase() !== bot.name.toLowerCase()
    : Boolean(meta?.title?.trim() && bot.name.toLowerCase() !== meta.title.trim().toLowerCase())
  const model = modelLabel(bot)

  const open = () => {
    haptic('tap')
    $selectedBot.set(bot.name)
    openBotThread(bot)
  }

  const statusDot = jsx('span', {
    'aria-hidden': true,
    title: status,
    className: cn(
      'size-1.5 shrink-0 rounded-full',
      status === 'busy' ? 'bg-(--ui-accent)' : status === 'recent' ? 'bg-emerald-500' : 'bg-(--ui-text-quaternary)'
    )
  })

  const timeNode = last
    ? jsx('span', {
        className: 'shrink-0 text-[0.6875rem] text-(--ui-text-quaternary)',
        children: relativeTime(last.last_active * 1000)
      })
    : null

  const handleNode = showHandle
    ? jsx('span', {
        className: 'shrink-0 font-mono text-[0.6875rem] text-(--ui-text-quaternary)',
        children: `@${bot.name}`
      })
    : null

  let row
  if (variant === 'boss') {
    // Control-room entry: the Hermes Boss (default) profile, always first.
    row = jsxs('button', {
      type: 'button',
      onClick: open,
      className: cn(
        'flex w-full items-center gap-2.5 rounded-lg border border-(--ui-stroke-secondary) px-2.5 py-2 text-left transition-colors',
        'hover:bg-(--chrome-action-hover)',
        isActive && 'bg-(--chrome-action-hover)'
      ),
      children: [
        jsx('div', {
          className: 'shrink-0',
          children: jsx(BotFace, { shape, color, image, size: 36, name: bot.name, mood: botMood })
        }),
        jsxs('div', {
          className: 'min-w-0 flex-1',
          children: [
            jsx('div', {
              className: 'text-[0.6rem] font-semibold uppercase tracking-widest text-(--ui-accent)',
              children: 'Control Room'
            }),
            jsxs('div', {
              className: 'flex min-w-0 items-center gap-1.5',
              children: [jsx('span', { className: 'truncate text-sm font-semibold', children: title }), handleNode]
            }),
            jsx('div', {
              className: 'truncate text-xs text-(--ui-text-tertiary)',
              children: last?.preview || bot.description || 'New chat opens here — your thread resumes on click'
            })
          ]
        }),
        jsxs('div', {
          className: 'flex shrink-0 flex-col items-end gap-1',
          children: [statusDot, timeNode]
        })
      ]
    })
  } else if (variant === 'managed') {
    // Compact fleet row: role · @handle · status dot · model chip (only when
    // the gateway includes model info in the list row). No preview noise.
    row = jsxs('button', {
      type: 'button',
      onClick: open,
      className: cn(
        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors',
        'hover:bg-(--chrome-action-hover)',
        isActive && 'bg-(--chrome-action-hover)'
      ),
      children: [
        jsx('div', {
          className: 'shrink-0',
          children: jsx(BotFace, { shape, color, image, size: 24, name: bot.name, mood: botMood })
        }),
        jsxs('div', {
          className: 'min-w-0 flex-1',
          children: [
            jsxs('div', {
              className: 'flex min-w-0 items-center gap-1.5',
              children: [
                jsx('span', { className: 'truncate text-xs font-medium', children: title }),
                jsx('span', {
                  className: 'shrink-0 font-mono text-[0.65rem] text-(--ui-text-quaternary)',
                  children: `@${bot.name}`
                }),
                jsx('span', {
                  className: 'ml-auto flex shrink-0 items-center gap-1.5',
                  children: [statusDot, timeNode]
                })
              ]
            }),
            model
              ? jsx('div', {
                  className: 'mt-0.5 flex',
                  children: jsx('span', {
                    className:
                      'max-w-full truncate rounded-sm bg-(--chrome-action-hover) px-1 py-px font-mono text-[0.6rem] text-(--ui-text-tertiary)',
                    children: model
                  })
                })
              : null
          ]
        })
      ]
    })
  } else {
    // Standard row (unmanaged profiles): avatar, title, preview, timestamp.
    row = jsxs('button', {
      type: 'button',
      onClick: open,
      className: cn(
        'flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left transition-colors',
        'hover:bg-(--chrome-action-hover)',
        isActive && 'bg-(--chrome-action-hover)'
      ),
      children: [
        jsx('div', {
          className: 'shrink-0',
          children: jsx(BotFace, { shape, color, image, size: 34, name: bot.name, mood: botMood })
        }),
        jsxs('div', {
          className: 'min-w-0 flex-1',
          children: [
            jsxs('div', {
              className: 'flex items-baseline justify-between gap-2',
              children: [
                jsxs('div', {
                  className: 'flex min-w-0 items-baseline gap-1.5 truncate',
                  children: [jsx('span', { className: 'truncate text-[0.8125rem] font-medium', children: title }), handleNode]
                }),
                jsxs('span', {
                  className: 'flex shrink-0 items-center gap-1.5',
                  children: [statusDot, timeNode]
                })
              ]
            }),
            jsx('div', {
              className: 'truncate text-xs text-(--ui-text-tertiary)',
              children: last?.preview || bot.description || 'No conversations yet — say hi'
            })
          ]
        })
      ]
    })
  }

  return jsxs(ContextMenu, {
    children: [
      jsx(ContextMenuTrigger, { asChild: true, children: row }),
      jsxs(ContextMenuContent, {
        children: [
          jsx(ContextMenuItem, { onSelect: () => onEdit(bot), children: 'Edit Profile' }),
          jsx(ContextMenuItem, {
            onSelect: () => {
              host.notify({ kind: 'info', message: `Duplicating ${displayName(bot, meta)}…` })
              duplicateBot(bot, $lastRoster.get())
                .then(name => {
                  queryClient.invalidateQueries({ queryKey: ROSTER_KEY })
                  host.notify({ kind: 'success', message: `Created ${name} — full copy of ${bot.name}` })
                })
                .catch(err => host.notifyError(err, 'Duplicate failed'))
            },
            children: 'Duplicate'
          }),
          jsx(ContextMenuSeparator, {}),
          jsx(ContextMenuItem, {
            onSelect: () => {
              $selectedBot.set(bot.name)

              if (typeof host.newChat === 'function') {
                host.newChat(bot.name)
              }
            },
            children: 'New chat with this agent'
          })
        ]
      })
    ]
  })
}

// ── model picker (provider/model dropdowns via model.options) ───────────────

function useModelOptions() {
  return useQuery({
    queryKey: [ID, 'model-options'],
    queryFn: () => host.request('model.options', {}),
    staleTime: 120000,
    retry: false
  })
}

/**
 * Provider + model dropdowns from the gateway's configured inventory — the
 * same data the core model picker shows. `value = {provider, model}`;
 * onChange receives the merged patch. Older gateways (no model.options)
 * degrade to the previous free-text inputs.
 */
function ModelPicker({ value, onChange, placeholderModel = 'gateway default' }) {
  const { data, isLoading, error } = useModelOptions()

  if (isLoading) {
    return jsx('div', {
      className: 'flex justify-center py-2',
      children: jsx(GlyphSpinner, { spinner: 'breathe', className: 'text-(--ui-text-tertiary)' })
    })
  }

  const providers = (data?.providers || []).filter(p => (p.models || []).length)

  if (error || !providers.length) {
    // Fallback: free text (older gateway or empty inventory).
    return jsxs('div', {
      style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' },
      children: [
        labeled(
          'Provider',
          jsx(Input, {
            placeholder: 'nous / openrouter \u2026',
            value: value.provider,
            onChange: event => onChange({ provider: event.target.value })
          })
        ),
        labeled(
          'Model',
          jsx(Input, {
            placeholder: 'anthropic/claude-fable-5',
            value: value.model,
            onChange: event => onChange({ model: event.target.value })
          })
        )
      ]
    })
  }

  const NONE = '__default__'
  const activeProvider = providers.find(p => p.slug === value.provider) || null
  const models = activeProvider ? (activeProvider.models || []).map(m => (typeof m === 'string' ? m : m.id)) : []

  return jsxs('div', {
    style: { display: 'grid', gridTemplateColumns: '1fr 1.4fr', gap: '10px' },
    children: [
      labeled(
        'Provider',
        jsxs(Select, {
          value: value.provider || NONE,
          onValueChange: v => {
            if (v === NONE) {
              onChange({ provider: '', model: '' })
            } else {
              const prov = providers.find(p => p.slug === v)
              const first = prov?.models?.[0]
              onChange({
                provider: v,
                // Keep the model if it exists under the new provider,
                // otherwise preselect that provider's first model.
                model:
                  prov && (prov.models || []).some(m => (typeof m === 'string' ? m : m.id) === value.model)
                    ? value.model
                    : typeof first === 'string'
                      ? first
                      : first?.id || ''
              })
            }
          },
          children: [
            jsx(SelectTrigger, { className: 'h-8 rounded-md', children: jsx(SelectValue, {}) }),
            jsxs(SelectContent, {
              children: [
                jsx(SelectItem, { value: NONE, children: 'Inherit (launch profile)' }),
                ...providers.map(p => jsx(SelectItem, { value: p.slug, children: p.slug }, p.slug))
              ]
            })
          ]
        })
      ),
      labeled(
        'Model',
        activeProvider
          ? jsxs(Select, {
              value: value.model || (models[0] ?? ''),
              onValueChange: v => onChange({ model: v }),
              children: [
                jsx(SelectTrigger, { className: 'h-8 rounded-md', children: jsx(SelectValue, {}) }),
                jsx(SelectContent, {
                  children: models.map(m => jsx(SelectItem, { value: m, children: m }, m))
                })
              ]
            })
          : jsx(Input, {
              disabled: true,
              placeholder: placeholderModel,
              value: '',
              onChange: () => undefined
            })
      )
    ]
  })
}

// ── advanced profile config (skills / toolsets / model / SOUL) ──────────────
//
// Shared by Edit Profile and New Agent (edit mode only for skills/toolsets —
// a not-yet-created profile has nothing installed to toggle). Backed by
// profiles.describe / profiles.configure; feature-detects older gateways.

function CheckList({ items, onToggle, columns = 2 }) {
  return jsx('div', {
    style: {
      display: 'grid',
      gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
      gap: '2px 12px'
    },
    children: items.map(item =>
      jsxs(
        'label',
        {
          className: 'flex min-w-0 cursor-pointer items-center gap-1.5 py-0.5 text-xs text-(--ui-text-secondary)',
          title: item.description || item.name,
          children: [
            jsx(Checkbox, {
              checked: item.enabled,
              onCheckedChange: value => onToggle(item.name, Boolean(value))
            }),
            jsx('span', { className: 'truncate', children: item.name }),
            item.tool_count
              ? jsx('span', {
                  className: 'shrink-0 text-[0.6rem] text-(--ui-text-quaternary)',
                  children: `${item.tool_count}`
                })
              : null
          ]
        },
        item.name
      )
    )
  })
}

function AdvancedProfileConfig({ bot, state, setState }) {
  const [loaded, setLoaded] = useState(false)
  const [unsupported, setUnsupported] = useState(false)
  const [skillFilter, setSkillFilter] = useState('')

  if (!loaded) {
    setLoaded(true)
    host
      .request('profiles.describe', { name: bot })
      .then(res => {
        setState(prev => ({
          ...prev,
          provider: res.model?.provider || '',
          model: res.model?.default || '',
          soul: res.soul || '',
          skills: res.skills || [],
          toolsets: res.toolsets || [],
          loaded: true
        }))
      })
      .catch(() => setUnsupported(true))
  }

  if (unsupported) {
    return jsx('div', {
      className: 'px-2 py-3 text-center text-xs text-(--ui-text-tertiary)',
      children: 'Full configuration needs a newer gateway (restart it after updating Hermes).'
    })
  }

  if (!state.loaded) {
    return jsx('div', {
      className: 'flex justify-center py-4',
      children: jsx(GlyphSpinner, { spinner: 'breathe', className: 'text-(--ui-text-tertiary)' })
    })
  }

  const visibleSkills = skillFilter.trim()
    ? state.skills.filter(s => s.name.toLowerCase().includes(skillFilter.trim().toLowerCase()))
    : state.skills

  const toggleSkill = (name, enabled) =>
    setState(prev => ({
      ...prev,
      dirtySkills: true,
      skills: prev.skills.map(s => (s.name === name ? { ...s, enabled } : s))
    }))

  const toggleToolset = (name, enabled) =>
    setState(prev => ({
      ...prev,
      dirtyToolsets: true,
      toolsets: prev.toolsets.map(t => (t.name === name ? { ...t, enabled } : t))
    }))

  const enabledSkills = state.skills.filter(s => s.enabled).length
  const enabledToolsets = state.toolsets.filter(t => t.enabled).length

  return jsxs('div', {
    className: 'grid gap-4',
    children: [
      jsx(ModelPicker, {
        value: { provider: state.provider, model: state.model },
        onChange: patch => setState(prev => ({ ...prev, dirtyModel: true, ...patch }))
      }),
      labeled(
        `Skills (${enabledSkills}/${state.skills.length} enabled)`,
        jsxs('div', {
          className: 'grid gap-1.5 rounded-md border border-(--ui-stroke-secondary) p-2',
          children: [
            jsx(Input, {
              className: 'h-7 text-xs',
              placeholder: 'Filter skills…',
              value: skillFilter,
              onChange: event => setSkillFilter(event.target.value)
            }),
            jsx(ScrollArea, {
              style: { maxHeight: 180 },
              children: jsx(CheckList, { items: visibleSkills, onToggle: toggleSkill, columns: 2 })
            })
          ]
        })
      ),
      labeled(
        `Toolsets (${enabledToolsets}/${state.toolsets.length} enabled — unchecking all restores the default)`,
        jsx('div', {
          className: 'rounded-md border border-(--ui-stroke-secondary) p-2',
          children: jsx(ScrollArea, {
            style: { maxHeight: 160 },
            children: jsx(CheckList, { items: state.toolsets, onToggle: toggleToolset, columns: 2 })
          })
        })
      ),
      labeled(
        'SOUL.md (persona + agent-messaging protocol)',
        jsx(Textarea, {
          className: 'min-h-28 font-mono text-xs leading-5',
          value: state.soul,
          onChange: event => setState(prev => ({ ...prev, dirtySoul: true, soul: event.target.value }))
        })
      )
    ]
  })
}

function emptyAdvancedState() {
  return {
    loaded: false,
    provider: '',
    model: '',
    soul: '',
    skills: [],
    toolsets: [],
    dirtyModel: false,
    dirtySoul: false,
    dirtySkills: false,
    dirtyToolsets: false
  }
}

/** Persist only the dirty sections of the advanced editor. */
async function applyAdvancedConfig(bot, state) {
  const payload = { name: bot }

  if (state.dirtySoul) {
    payload.soul = state.soul
  }

  if (state.dirtyModel && state.model.trim() && state.provider.trim()) {
    payload.model = state.model.trim()
    payload.provider = state.provider.trim()
  }

  if (state.dirtySkills) {
    payload.disabled_skills = state.skills.filter(s => !s.enabled).map(s => s.name)
  }

  if (state.dirtyToolsets) {
    const all = state.toolsets.length
    const enabled = state.toolsets.filter(t => t.enabled)
    // All enabled (or none) = clear the pin; otherwise pin the checked set.
    payload.enabled_toolsets = enabled.length === all || enabled.length === 0 ? [] : enabled.map(t => t.name)
  }

  if (Object.keys(payload).length === 1) {
    return { ok: true, applied: {} }
  }

  return host.request('profiles.configure', payload)
}

// ── edit profile dialog ──────────────────────────────────────────────────────

function labeled(label, control) {
  return jsxs('div', {
    className: 'grid gap-1.5',
    children: [
      jsx('label', {
        className: 'text-xs font-medium text-(--ui-text-secondary)',
        children: label
      }),
      control
    ]
  })
}

function EditProfileDialog({ bot, open, onClose }) {
  const metaAll = useValue($botMeta)
  const meta = bot ? metaAll[bot.name] : null
  const appearance = bot ? botAppearance(bot.name, meta) : { shape: 'circle', color: AVATAR_COLORS[3] }
  const [shape, setShape] = useState(appearance.shape)
  const [color, setColor] = useState(appearance.color)
  const [image, setImage] = useState(appearance.image)
  const [title, setTitle] = useState(meta?.title || '')
  const [description, setDescription] = useState(bot?.description || '')
  const [busy, setBusy] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const [adv, setAdv] = useState(emptyAdvancedState())

  // Re-seed local state each time a different bot opens the dialog.
  const [seedKey, setSeedKey] = useState(null)
  const currentKey = bot ? `${bot.name}:${open}` : null
  if (currentKey !== seedKey) {
    setSeedKey(currentKey)
    if (bot && open) {
      setShape(appearance.shape)
      setColor(appearance.color)
      setImage(appearance.image)
      setTitle(meta?.title || '')
      setDescription(bot.description || '')
      setBusy(false)
      setAdvanced(false)
      setAdv(emptyAdvancedState())
    }
  }

  if (!bot) {
    return null
  }

  const submit = async () => {
    if (busy) {
      return
    }

    setBusy(true)
    saveBotMeta(bot.name, { shape, color, image, title: title.trim() })

    const desc = description.trim()
    if (desc !== (bot.description || '').trim()) {
      try {
        await host.request('cli.exec', {
          argv: ['profile', 'describe', bot.name, '--text', desc]
        })
        queryClient.invalidateQueries({ queryKey: ROSTER_KEY })
      } catch (err) {
        host.notifyError(err, 'Saved look locally; description update failed')
      }
    }

    if (adv.loaded && (adv.dirtyModel || adv.dirtySoul || adv.dirtySkills || adv.dirtyToolsets)) {
      try {
        const res = await applyAdvancedConfig(bot.name, adv)
        const failed = Object.entries(res?.applied || {}).filter(([, ok]) => !ok)

        if (failed.length) {
          host.notify({ kind: 'error', message: `Some sections failed: ${failed.map(([k]) => k).join(', ')}` })
        }
      } catch (err) {
        host.notifyError(err, 'Advanced configuration failed')
      }
    }

    host.notify({ kind: 'success', message: `${displayName(bot, { title })} updated` })
    setBusy(false)
    onClose()
  }

  return jsx(Dialog, {
    open,
    onOpenChange: value => !value && !busy && onClose(),
    children: jsxs(DialogContent, {
      className: advanced ? 'max-w-2xl' : 'max-w-sm',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: 'Edit Profile' }),
            jsx(DialogDescription, { children: `Appearance and role for ${bot.name}.` })
          ]
        }),
        jsxs('div', {
          className: 'grid gap-4',
          children: [
            jsx('div', {
              className: 'flex justify-center py-1',
              children: jsx(BotFace, { shape, color, image, size: 64, name: bot.name })
            }),
            jsx(AvatarPicker, {
              shape,
              color,
              image,
              onShape: setShape,
              onColor: setColor,
              onImage: setImage,
              generateSeed: { name: bot.name, title, description }
            }),
            labeled(
              'Title',
              jsx(Input, {
                placeholder: displayName(bot, null),
                value: title,
                onChange: event => setTitle(event.target.value)
              })
            ),
            labeled(
              'Description',
              jsx(Textarea, {
                className: 'min-h-16',
                placeholder: 'What should this agent help with?',
                value: description,
                onChange: event => setDescription(event.target.value)
              })
            ),
            jsxs('button', {
              type: 'button',
              className:
                'flex items-center gap-1 text-xs font-medium text-(--ui-text-tertiary) hover:text-(--ui-text-secondary)',
              onClick: () => setAdvanced(v => !v),
              children: [
                jsx(Codicon, { name: advanced ? 'chevron-down' : 'chevron-right', className: 'text-[0.8rem]' }),
                'Advanced — model, skills, toolsets, SOUL.md'
              ]
            }),
            advanced
              ? jsx('div', {
                  className: 'rounded-md border border-(--ui-stroke-secondary) p-3',
                  children: jsx(AdvancedProfileConfig, { bot: bot.name, state: adv, setState: setAdv })
                })
              : null
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', disabled: busy, onClick: onClose, children: 'Cancel' }),
            jsx(Button, { disabled: busy, onClick: submit, children: busy ? 'Saving…' : 'Save' })
          ]
        })
      ]
    })
  })
}

// ── create dialog ────────────────────────────────────────────────────────────

function CreateAgentDialog({ open, onClose, roster }) {
  const [name, setName] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [shape, setShape] = useState('circle')
  const [color, setColor] = useState(AVATAR_COLORS[3])
  const [image, setImage] = useState(null)
  const [advanced, setAdvanced] = useState(false)
  const [cloneFrom, setCloneFrom] = useState('__none__')
  const [model, setModel] = useState('')
  const [provider, setProvider] = useState('')
  const [soul, setSoul] = useState('')
  const [noSkills, setNoSkills] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  const slug = slugify(name)
  const valid = slug.length > 0 && NAME_RE.test(slug)
  const taken = roster.some(b => b.name === slug)

  const reset = () => {
    setName('')
    setTitle('')
    setDescription('')
    setShape('circle')
    setColor(AVATAR_COLORS[3])
    setImage(null)
    setAdvanced(false)
    setCloneFrom('__none__')
    setModel('')
    setProvider('')
    setSoul('')
    setNoSkills(false)
    setBusy(false)
    setError(null)
  }

  const submit = async () => {
    if (!valid || taken || busy) {
      return
    }

    setBusy(true)
    setError(null)

    try {
      const descriptionText = [title, description].filter(Boolean).join(' — ')

      await host.request('profiles.create', {
        name: slug,
        description: descriptionText,
        clone_from: cloneFrom === '__none__' ? null : cloneFrom,
        no_skills: noSkills,
        soul: composeSoul({ name: slug, title, description, roster, customSoul: soul }),
        ...(model.trim() && provider.trim() ? { model: model.trim(), provider: provider.trim() } : {})
      })

      saveBotMeta(slug, { shape, color, image, title: title.trim() })
      queryClient.invalidateQueries({ queryKey: ROSTER_KEY })
      host.notify({ kind: 'success', message: `Agent "${displayName({ name: slug, title })}" created` })
      reset()
      onClose()
      $selectedBot.set(slug)

      if (typeof host.newChat === 'function') {
        host.newChat(slug)
      }
    } catch (err) {
      setBusy(false)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return jsx(Dialog, {
    open,
    onOpenChange: value => {
      if (!value && !busy) {
        reset()
        onClose()
      }
    },
    children: jsxs(DialogContent, {
      className: advanced ? 'max-w-xl' : 'max-w-md',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: 'New Agent' }),
            jsx(DialogDescription, {
              children: 'A named teammate with its own memory, skills, and chat. It can message your other agents.'
            })
          ]
        }),
        jsxs('div', {
          className: 'grid gap-3.5',
          children: [
            jsx('div', {
              className: 'flex justify-center py-1',
              children: jsx(BotFace, { shape, color, image, size: 56, name: slug || 'agent' })
            }),
            jsx(AvatarPicker, {
              shape,
              color,
              image,
              onShape: setShape,
              onColor: setColor,
              onImage: setImage,
              generateSeed: { name: slug || 'agent', title, description }
            }),
            labeled(
              'Name',
              jsx(Input, {
                autoFocus: true,
                placeholder: 'inbox-triage',
                value: name,
                onChange: event => setName(event.target.value)
              })
            ),
            taken
              ? jsx('div', {
                  className: 'text-xs text-(--ui-accent)',
                  children: `An agent named "${slug}" already exists.`
                })
              : null,
            labeled(
              'Title',
              jsx(Input, {
                placeholder: 'Inbox Triage',
                value: title,
                onChange: event => setTitle(event.target.value)
              })
            ),
            labeled(
              'Description',
              jsx(Textarea, {
                className: 'min-h-16',
                placeholder: 'What should this Bot help with?',
                value: description,
                onChange: event => setDescription(event.target.value)
              })
            ),
            jsxs('button', {
              type: 'button',
              className:
                'flex items-center gap-1 text-xs font-medium text-(--ui-text-tertiary) hover:text-(--ui-text-secondary)',
              onClick: () => setAdvanced(v => !v),
              children: [
                jsx(Codicon, { name: advanced ? 'chevron-down' : 'chevron-right', className: 'text-[0.8rem]' }),
                'Advanced'
              ]
            }),
            advanced
              ? jsxs('div', {
                  className: 'grid gap-3.5 rounded-md border border-(--ui-stroke-secondary) p-3',
                  children: [
                    labeled(
                      'Clone from profile',
                      jsxs(Select, {
                        value: cloneFrom,
                        onValueChange: setCloneFrom,
                        children: [
                          jsx(SelectTrigger, {
                            className: 'h-8 rounded-md',
                            children: jsx(SelectValue, {})
                          }),
                          jsxs(SelectContent, {
                            children: [
                              jsx(SelectItem, { value: '__none__', children: 'Fresh profile (bundled skills)' }),
                              ...roster.map(b => jsx(SelectItem, { value: b.name, children: b.name }, b.name))
                            ]
                          })
                        ]
                      })
                    ),
                    jsx(ModelPicker, {
                      value: { provider, model },
                      onChange: patch => {
                        if ('provider' in patch) {
                          setProvider(patch.provider)
                        }
                        if ('model' in patch) {
                          setModel(patch.model)
                        }
                      },
                      placeholderModel: 'inherited from launch profile'
                    }),
                    labeled(
                      'SOUL.md (optional — replaces the generated persona)',
                      jsx(Textarea, {
                        className: 'min-h-24 font-mono text-xs leading-5',
                        placeholder:
                          'Leave blank to auto-generate from name/title/description + agent-messaging roster.',
                        value: soul,
                        onChange: event => setSoul(event.target.value)
                      })
                    ),
                    jsxs('label', {
                      className: 'flex items-center gap-2 text-xs text-(--ui-text-secondary)',
                      children: [
                        jsx(Checkbox, {
                          checked: noSkills,
                          onCheckedChange: value => setNoSkills(Boolean(value))
                        }),
                        'Create empty (skip bundled skills)'
                      ]
                    }),
                    jsx('div', {
                      className: 'text-[0.65rem] leading-4 text-(--ui-text-quaternary)',
                      children:
                        'Per-skill and per-toolset selection lives in right-click → Edit Profile → Advanced once the agent exists (skills are installed during creation).'
                    })
                  ]
                })
              : null,
            error
              ? jsx('div', {
                  className: 'rounded-md border border-(--ui-stroke-secondary) px-3 py-2 text-xs text-(--ui-accent)',
                  children: error
                })
              : null
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, {
              variant: 'ghost',
              disabled: busy,
              onClick: () => {
                reset()
                onClose()
              },
              children: 'Cancel'
            }),
            jsx(Button, {
              disabled: busy || !valid || taken,
              onClick: submit,
              children: busy ? 'Creating…' : 'Create Agent'
            })
          ]
        })
      ]
    })
  })
}

// ── routines (cron) ──────────────────────────────────────────────────────────
//
// One "On a schedule" trigger for now. Jobs are namespaced
// "[bot:<name>] <routine>"; the prompt runs the routine AS the bot
// (hermes -p <bot> chat -c "Routine: …"), so runs land in that bot's own
// history. The tile follows the bot you're chatting with (gateway profile).

const BOT_TAG_RE = /^\[bot:([a-z0-9][a-z0-9_-]*)\]\s*/i

function routineBot(job) {
  const match = BOT_TAG_RE.exec(job?.name || '')
  return match ? match[1].toLowerCase() : null
}

function routineTitle(job) {
  return (job?.name || '').replace(BOT_TAG_RE, '') || 'Untitled cronjob'
}

function useRoutines() {
  return useQuery({
    queryKey: ROUTINES_KEY,
    queryFn: () => host.request('cron.manage', { action: 'list', include_disabled: true }),
    refetchInterval: 20000,
    staleTime: 8000
  })
}

function routinePrompt(bot, title, instruction) {
  return (
    `You are running the scheduled routine "${title}" for agent '${bot}'. ` +
    `Execute it AS that agent so the run lands in its own history: run this in the terminal and relay the output:\n\n` +
    `hermes -p ${bot} chat -c "Routine: ${title}" -q ${JSON.stringify(`[Scheduled routine] ${instruction}`)}\n\n` +
    `If the command fails, report the error instead.`
  )
}

function scheduleLabel(schedule) {
  const once = /^once in (.+)$/.exec(schedule || '')

  if (once) {
    return `Once (${once[1]})`
  }

  const bare = /^(\d+)([mhd])$/.exec(schedule || '')

  if (bare) {
    return `Once (${bare[1]}${bare[2]})`
  }

  const match = /^every (\d+)m$/.exec(schedule || '')

  if (match) {
    const minutes = Number(match[1])

    if (minutes % 1440 === 0) {
      const d = minutes / 1440
      return d === 1 ? 'Daily' : `Every ${d} days`
    }

    if (minutes % 60 === 0) {
      const h = minutes / 60
      return h === 1 ? 'Hourly' : `Every ${h}h`
    }

    return `Every ${minutes}m`
  }

  return schedule || ''
}

function RoutineRow({ job, onChanged }) {
  const [busy, setBusy] = useState(false)
  // Optimistic overlay: null = trust server state. Set immediately on
  // toggle so the switch responds even before the refetch lands.
  const [pendingActive, setPendingActive] = useState(null)
  const serverActive = job.enabled !== false && job.state !== 'paused'
  const active = pendingActive === null ? serverActive : pendingActive

  if (pendingActive !== null && pendingActive === serverActive) {
    setPendingActive(null) // server caught up
  }

  const act = async action => {
    if (busy) {
      return
    }

    setBusy(true)

    if (action === 'pause' || action === 'resume') {
      setPendingActive(action === 'resume')
    }

    try {
      await host.request('cron.manage', { action, name: job.job_id })
      onChanged()
    } catch (err) {
      setPendingActive(null)
      host.notifyError(err, 'Cronjob update failed')
    } finally {
      setBusy(false)
    }
  }

  return jsxs('div', {
    className: cn(
      'group grid gap-1.5 rounded-lg border border-(--ui-stroke-secondary) p-2.5 transition-colors',
      'hover:border-(--ui-stroke-primary, var(--ui-stroke-secondary))'
    ),
    children: [
      jsxs('div', {
        className: 'flex items-center gap-2',
        children: [
          jsx('span', {
            'aria-hidden': true,
            className: cn('size-1.5 shrink-0 rounded-full', active ? 'bg-emerald-500' : 'bg-(--ui-text-quaternary)')
          }),
          jsx('span', {
            className: cn('min-w-0 flex-1 truncate text-xs font-medium', !active && 'text-(--ui-text-tertiary)'),
            children: routineTitle(job)
          }),
          jsx(Switch, {
            checked: active,
            disabled: busy,
            onCheckedChange: value => act(value ? 'resume' : 'pause')
          }),
          jsx(Tip, {
            label: 'Delete cronjob',
            children: jsx('button', {
              type: 'button',
              disabled: busy,
              className:
                'flex size-5 items-center justify-center rounded text-(--ui-text-quaternary) opacity-0 transition-opacity group-hover:opacity-100 hover:bg-(--chrome-action-hover) hover:text-foreground',
              onClick: () => act('remove'),
              children: jsx(Codicon, { name: 'trash', className: 'text-[0.75rem]' })
            })
          })
        ]
      }),
      jsxs('div', {
        className: 'flex items-center justify-between gap-2 pl-3.5',
        children: [
          jsxs('span', {
            className:
              'inline-flex items-center gap-1 rounded-full border border-(--ui-stroke-secondary) px-1.5 py-0.5 text-[0.65rem] text-(--ui-text-tertiary)',
            children: [jsx(Codicon, { name: 'calendar', className: 'text-[0.7rem]' }), scheduleLabel(job.schedule)]
          }),
          jsx('span', {
            className: 'truncate text-[0.65rem] text-(--ui-text-quaternary)',
            children: active && job.next_run_at ? `next ${relativeTime(new Date(job.next_run_at).getTime())}` : 'paused'
          })
        ]
      })
    ]
  })
}

// Structured schedule picker: frequency first, then only the detail that
// frequency needs (time of day, weekday, day of month, interval). Emits a
// Hermes-native schedule string; Advanced exposes it raw.
const FREQUENCIES = [
  { id: 'once', label: 'Once, in\u2026' },
  { id: 'hourly', label: 'Every hour' },
  { id: 'daily', label: 'Every day' },
  { id: 'weekdays', label: 'Weekdays' },
  { id: 'weekly', label: 'Every week' },
  { id: 'monthly', label: 'Every month' },
  { id: 'interval', label: 'Interval' },
  { id: 'advanced', label: 'Advanced\u2026' }
]

const WEEKDAYS = [
  { id: '1', label: 'Monday' },
  { id: '2', label: 'Tuesday' },
  { id: '3', label: 'Wednesday' },
  { id: '4', label: 'Thursday' },
  { id: '5', label: 'Friday' },
  { id: '6', label: 'Saturday' },
  { id: '0', label: 'Sunday' }
]

const TIMES = (() => {
  const out = []
  for (let h = 0; h < 24; h++) {
    for (const m of [0, 30]) {
      const ampm = h < 12 ? 'AM' : 'PM'
      const h12 = h % 12 === 0 ? 12 : h % 12
      out.push({ id: `${h}:${m}`, label: `${h12}:${String(m).padStart(2, '0')} ${ampm}`, h, m })
    }
  }
  return out
})()

/** Compose the Hermes schedule string from picker state. */
function composeSchedule(state) {
  const [h, m] = (state.time || '9:0').split(':').map(Number)

  switch (state.freq) {
    case 'once': {
      const n = Math.max(1, parseInt(state.onceN, 10) || 1)
      return `${n}${state.onceUnit || 'h'}`
    }
    case 'hourly':
      return 'every 1h'
    case 'daily':
      return `${m} ${h} * * *`
    case 'weekdays':
      return `${m} ${h} * * 1-5`
    case 'weekly':
      return `${m} ${h} * * ${state.weekday || '1'}`
    case 'monthly':
      return `${m} ${h} ${state.monthday || '1'} * *`
    case 'interval': {
      const n = Math.max(1, parseInt(state.intervalN, 10) || 1)
      return `every ${n}${state.intervalUnit || 'h'}`
    }
    default:
      return state.raw || ''
  }
}

function scheduleSummary(state) {
  const t = TIMES.find(x => x.id === state.time)
  const tl = t ? t.label : '9:00 AM'

  const unitWord = u => (u === 'm' ? 'minute(s)' : u === 'd' ? 'day(s)' : 'hour(s)')
  const cap =
    state.freq !== 'once' && String(state.repeatN || '').trim()
      ? `, ${Math.max(1, parseInt(state.repeatN, 10) || 1)} time(s) total`
      : ''

  switch (state.freq) {
    case 'once':
      return `Runs once, ${Math.max(1, parseInt(state.onceN, 10) || 1)} ${unitWord(state.onceUnit)} from now`
    case 'hourly':
      return 'Runs at the top of every hour' + cap
    case 'daily':
      return `Runs every day at ${tl}` + cap
    case 'weekdays':
      return `Runs Monday\u2013Friday at ${tl}` + cap
    case 'weekly':
      return `Runs every ${(WEEKDAYS.find(w => w.id === state.weekday) || WEEKDAYS[0]).label} at ${tl}` + cap
    case 'monthly':
      return `Runs on day ${state.monthday || '1'} of each month at ${tl}` + cap
    case 'interval':
      return `Runs every ${Math.max(1, parseInt(state.intervalN, 10) || 1)} ${unitWord(state.intervalUnit)}` + cap
    default:
      return 'Raw schedule \u2014 every Nm/Nh/Nd or 5-field cron'
  }
}

function pickerSelect(value, onChange, options) {
  return jsxs(Select, {
    value,
    onValueChange: onChange,
    children: [
      jsx(SelectTrigger, { className: 'h-8 rounded-md', children: jsx(SelectValue, {}) }),
      jsx(SelectContent, {
        children: options.map(o => jsx(SelectItem, { value: o.id, children: o.label }, o.id))
      })
    ]
  })
}

function SchedulePicker({ state, setState }) {
  const upd = patch => setState(prev => ({ ...prev, ...patch }))
  const needsTime = ['daily', 'weekdays', 'weekly', 'monthly'].includes(state.freq)

  return jsxs('div', {
    className: 'grid gap-2',
    children: [
      jsxs('div', {
        style: { display: 'grid', gridTemplateColumns: needsTime ? '1fr 1fr' : '1fr', gap: '8px' },
        children: [
          pickerSelect(state.freq, v => upd({ freq: v }), FREQUENCIES),
          needsTime ? pickerSelect(state.time, v => upd({ time: v }), TIMES) : null
        ]
      }),
      state.freq === 'once'
        ? jsxs('div', {
            style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' },
            children: [
              jsx(Input, {
                className: 'h-8',
                placeholder: '30',
                value: state.onceN,
                onChange: event => upd({ onceN: event.target.value.replace(/[^0-9]/g, '').slice(0, 4) })
              }),
              pickerSelect(state.onceUnit, v => upd({ onceUnit: v }), [
                { id: 'm', label: 'minutes from now' },
                { id: 'h', label: 'hours from now' },
                { id: 'd', label: 'days from now' }
              ])
            ]
          })
        : null,
      state.freq === 'weekly'
        ? pickerSelect(state.weekday, v => upd({ weekday: v }), WEEKDAYS)
        : null,
      state.freq === 'monthly'
        ? labeled(
            'Day of month',
            jsx(Input, {
              className: 'h-8',
              placeholder: '1',
              value: state.monthday,
              onChange: event => upd({ monthday: event.target.value.replace(/[^0-9]/g, '').slice(0, 2) })
            })
          )
        : null,
      state.freq === 'interval'
        ? jsxs('div', {
            style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' },
            children: [
              jsx(Input, {
                className: 'h-8',
                placeholder: '2',
                value: state.intervalN,
                onChange: event => upd({ intervalN: event.target.value.replace(/[^0-9]/g, '').slice(0, 4) })
              }),
              pickerSelect(state.intervalUnit, v => upd({ intervalUnit: v }), [
                { id: 'm', label: 'minutes' },
                { id: 'h', label: 'hours' },
                { id: 'd', label: 'days' }
              ])
            ]
          })
        : null,
      state.freq === 'advanced'
        ? jsx(Input, {
            className: 'h-8 font-mono text-xs',
            placeholder: 'every 1d \u00b7 every 2h \u00b7 0 9 * * * (cron)',
            value: state.raw,
            onChange: event => upd({ raw: event.target.value })
          })
        : null,
      state.freq !== 'once' && state.freq !== 'advanced'
        ? jsxs('div', {
            className: 'flex items-center gap-2',
            children: [
              jsx('span', { className: 'text-xs text-(--ui-text-tertiary)', children: 'Stop after' }),
              jsx(Input, {
                className: 'h-7 w-16 text-xs',
                placeholder: '\u221e',
                value: state.repeatN,
                onChange: event => upd({ repeatN: event.target.value.replace(/[^0-9]/g, '').slice(0, 4) })
              }),
              jsx('span', { className: 'text-xs text-(--ui-text-tertiary)', children: 'runs (blank = forever)' })
            ]
          })
        : null,
      jsx('div', {
        className: 'text-[0.65rem] text-(--ui-text-quaternary)',
        children: `${scheduleSummary(state)} \u00b7 ${composeSchedule(state) || '\u2014'}`
      })
    ]
  })
}

function defaultScheduleState() {
  return { freq: 'daily', time: '9:0', weekday: '1', monthday: '1', intervalN: '2', intervalUnit: 'h', onceN: '30', onceUnit: 'm', repeatN: '', raw: '' }
}

function CreateRoutineDialog({ bot, open, onClose }) {
  const [name, setName] = useState('')
  const [instruction, setInstruction] = useState('')
  const [sched, setSched] = useState(defaultScheduleState())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const schedule = composeSchedule(sched)

  const reset = () => {
    setName('')
    setInstruction('')
    setSched(defaultScheduleState())
    setBusy(false)
    setError(null)
  }

  const submit = async () => {
    const title = name.trim()
    const task = instruction.trim()

    if (!title || !task || !schedule.trim() || busy) {
      return
    }

    setBusy(true)
    setError(null)

    try {
      const repeatN =
        sched.freq !== 'once' && sched.freq !== 'advanced' && String(sched.repeatN || '').trim()
          ? Math.max(1, parseInt(sched.repeatN, 10) || 1)
          : null
      await host.request('cron.manage', {
        action: 'add',
        name: `[bot:${bot}] ${title}`,
        schedule: schedule.trim(),
        prompt: routinePrompt(bot, title, task),
        ...(repeatN ? { repeat: repeatN } : {})
      })
      queryClient.invalidateQueries({ queryKey: ROUTINES_KEY })
      host.notify({ kind: 'success', message: `Cronjob "${title}" scheduled` })
      reset()
      onClose()
    } catch (err) {
      setBusy(false)
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return jsx(Dialog, {
    open,
    onOpenChange: value => {
      if (!value && !busy) {
        reset()
        onClose()
      }
    },
    children: jsxs(DialogContent, {
      className: 'max-w-md',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: 'New Cronjob' }),
            jsx(DialogDescription, {
              children: `A recurring task ${displayName({ name: bot }, $botMeta.get()[bot])} runs on a schedule. Runs land in its own chat history.`
            })
          ]
        }),
        jsxs('div', {
          className: 'grid gap-3.5',
          children: [
            labeled(
              'Name',
              jsx(Input, {
                autoFocus: true,
                placeholder: 'Name this cronjob',
                value: name,
                onChange: event => setName(event.target.value)
              })
            ),
            labeled(
              'Instruction',
              jsx(Textarea, {
                className: 'min-h-20',
                placeholder: 'What should this cronjob do each time it runs?',
                value: instruction,
                onChange: event => setInstruction(event.target.value)
              })
            ),
            labeled('When to run', jsx(SchedulePicker, { state: sched, setState: setSched })),
            error
              ? jsx('div', {
                  className: 'rounded-md border border-(--ui-stroke-secondary) px-3 py-2 text-xs text-(--ui-accent)',
                  children: error
                })
              : null
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, {
              variant: 'ghost',
              disabled: busy,
              onClick: () => {
                reset()
                onClose()
              },
              children: 'Cancel'
            }),
            jsx(Button, {
              disabled: busy || !name.trim() || !instruction.trim() || !schedule.trim(),
              onClick: submit,
              children: busy ? 'Scheduling…' : 'Create Cronjob'
            })
          ]
        })
      ]
    })
  })
}

function RoutinesPane() {
  const selected = useValue($selectedBot)
  const gatewayProfile = useValue(host.state.profile)
  // The tile maps to the bot you're chatting with: the live gateway profile
  // is the truth once a chat opens; $selectedBot covers the gap between a
  // roster click and the profile swap landing.
  const bot = (gatewayProfile || selected || 'default').trim() || 'default'
  const meta = useValue($botMeta)[bot]
  const { shape, color, image } = botAppearance(bot, meta)
  const { data, isLoading, refetch } = useRoutines()
  const [createOpen, setCreateOpen] = useState(false)
  const jobs = (data?.jobs ?? []).filter(job => routineBot(job) === bot)

  return jsxs('div', {
    className: 'flex h-full flex-col',
    children: [
      jsxs('div', {
        className: 'flex items-center gap-2 px-3 pt-3 pb-2',
        children: [
          jsx(BotFace, { shape, color, image, size: 22, name: bot }),
          jsxs('div', {
            className: 'min-w-0 flex-1',
            children: [
              jsxs('div', {
                className: 'flex min-w-0 items-baseline gap-1.5 truncate',
                children: [
                  jsx('div', {
                    className: 'truncate text-xs font-semibold',
                    children: displayName({ name: bot }, meta)
                  }),
                  meta?.title?.trim() && bot.toLowerCase() !== meta.title.trim().toLowerCase()
                    ? jsx('span', {
                        className: 'shrink-0 font-mono text-[0.65rem] text-(--ui-text-quaternary)',
                        children: `@${bot}`
                      })
                    : null
                ]
              }),
              jsx('div', {
                className: 'text-[0.65rem] uppercase tracking-wider text-(--ui-text-quaternary)',
                children: 'Cronjobs'
              })
            ]
          }),
          jsx(Tip, {
            label: 'New Cronjob',
            children: jsx('button', {
              type: 'button',
              className:
                'flex size-6 shrink-0 items-center justify-center rounded-md text-(--ui-text-tertiary) transition-colors hover:bg-(--chrome-action-hover) hover:text-foreground',
              onClick: () => setCreateOpen(true),
              children: jsx(Codicon, { name: 'add' })
            })
          })
        ]
      }),
      jsx('div', { className: 'mx-3 border-t border-(--ui-stroke-secondary)' }),
      isLoading
        ? jsx('div', {
            className: 'flex flex-1 items-center justify-center',
            children: jsx(GlyphSpinner, { spinner: 'breathe', className: 'text-(--ui-text-tertiary)' })
          })
        : jobs.length === 0
          ? jsxs('div', {
              className: 'flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center',
              children: [
                jsx(Codicon, { name: 'calendar', className: 'text-[1.6rem] text-(--ui-text-quaternary)' }),
                jsx('div', {
                  className: 'text-xs leading-5 text-(--ui-text-tertiary)',
                  children: 'Cronjobs are recurring tasks this agent runs on a schedule.'
                }),
                jsx(Button, {
                  variant: 'secondary',
                  size: 'sm',
                  onClick: () => setCreateOpen(true),
                  children: 'Create Cronjob'
                })
              ]
            })
          : jsx(ScrollArea, {
              className: 'min-h-0 flex-1',
              children: jsx('div', {
                className: 'grid gap-1.5 px-2.5 py-2',
                children: jobs.map(job => jsx(RoutineRow, { job, onChanged: () => void refetch() }, job.job_id))
              })
            }),
      jsx(CreateRoutineDialog, {
        bot,
        open: createOpen,
        onClose: () => {
          setCreateOpen(false)
          void refetch()
        }
      })
    ]
  })
}

// ── Fleet Task assignment dialog ─────────────────────────────────────────────

function compactTaskField(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
}

function AssignTaskDialog({ open, onClose, currentProfile, roster }) {
  const sender = resolveTaskSender(currentProfile)
  const available = new Set((Array.isArray(roster) ? roster : []).map(row => row?.name))
  const groups = fleetTaskTargetGroups().map(group => ({
    ...group,
    targets: group.targets.filter(target => target.name !== sender && available.has(target.name))
  }))
  const candidates = groups.flatMap(group => group.targets)
  const [target, setTarget] = useState('')
  const [objective, setObjective] = useState('')
  const [scope, setScope] = useState('')
  const [nonGoals, setNonGoals] = useState('')
  const [approvalBoundary, setApprovalBoundary] = useState('')
  const [validation, setValidation] = useState('')
  const [proofRequired, setProofRequired] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  useEffect(() => {
    if (!open) {
      return
    }
    if (!candidates.some(candidate => candidate.name === target)) {
      setTarget(candidates[0]?.name || '')
    }
  }, [open, sender, roster, target])

  const reset = () => {
    setTarget('')
    setObjective('')
    setScope('')
    setNonGoals('')
    setApprovalBoundary('')
    setValidation('')
    setProofRequired('')
    setBusy(false)
    setError(null)
  }

  const submit = async () => {
    if (busy || !target || !objective.trim()) {
      return
    }
    setBusy(true)
    setError(null)

    const built = buildFleetTask({
      from: sender,
      to: target,
      status: 'assigned',
      objective: compactTaskField(objective),
      scope: compactTaskField(scope),
      non_goals: compactTaskField(nonGoals),
      approval_boundary: compactTaskField(approvalBoundary),
      validation: compactTaskField(validation),
      proof_required: compactTaskField(proofRequired),
      return_to: sender
    })
    if (!built.ok) {
      setBusy(false)
      setError(built.error)
      return
    }

    const result = await dispatchFleetTask(built.task, host, {
      rosterRow: roster.find(row => row?.name === target) || null
    })
    if (!result.ok) {
      setBusy(false)
      setError(result.error)
      return
    }

    host.notify({
      kind: 'success',
      message: `${result.accepted.task_id} accepted for delivery to @${result.accepted.to}`
    })
    reset()
    onClose()
  }

  return jsx(Dialog, {
    open,
    onOpenChange: value => {
      if (!value && !busy) {
        reset()
        onClose()
      }
    },
    children: jsxs(DialogContent, {
      className: 'max-w-lg',
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: 'Assign Fleet Task' }),
            jsx(DialogDescription, {
              children: `Send a validated assignment from @${sender} to the target's persistent Agent Inbox. Acceptance means delivered, not completed.`
            })
          ]
        }),
        jsxs('div', {
          className: 'grid max-h-[65vh] gap-3 overflow-y-auto pr-1',
          children: [
            labeled(
              'Target',
              jsxs(Select, {
                value: target,
                onValueChange: setTarget,
                children: [
                  jsx(SelectTrigger, {
                    className: 'h-8 rounded-md',
                    children: jsx(SelectValue, { placeholder: 'Choose an active fleet profile' })
                  }),
                  jsx(SelectContent, {
                    children: groups.flatMap(group => [
                      jsx(
                        'div',
                        {
                          className: 'px-2 py-1 text-[0.65rem] font-semibold uppercase tracking-wider text-(--ui-text-quaternary)',
                          children: group.label
                        },
                        `group-${group.label}`
                      ),
                      ...group.targets.map(item =>
                        jsx(SelectItem, { value: item.name, children: item.label }, item.name)
                      )
                    ])
                  })
                ]
              })
            ),
            labeled(
              'Objective',
              jsx(Textarea, {
                autoFocus: true,
                className: 'min-h-16',
                placeholder: 'Required: the deliverable and why it matters',
                value: objective,
                onChange: event => setObjective(event.target.value)
              })
            ),
            labeled(
              'Scope',
              jsx(Input, {
                placeholder: 'Allowed work and systems',
                value: scope,
                onChange: event => setScope(event.target.value)
              })
            ),
            labeled(
              'Non-goals',
              jsx(Input, {
                placeholder: 'Explicitly out of scope',
                value: nonGoals,
                onChange: event => setNonGoals(event.target.value)
              })
            ),
            labeled(
              'Approval boundary',
              jsx(Input, {
                placeholder: 'Actions that still require Charles or Hermes Boss',
                value: approvalBoundary,
                onChange: event => setApprovalBoundary(event.target.value)
              })
            ),
            labeled(
              'Validation',
              jsx(Input, {
                placeholder: 'How the result will be checked',
                value: validation,
                onChange: event => setValidation(event.target.value)
              })
            ),
            labeled(
              'Proof required',
              jsx(Input, {
                placeholder: 'Evidence the target must return',
                value: proofRequired,
                onChange: event => setProofRequired(event.target.value)
              })
            ),
            candidates.length === 0
              ? jsx('div', {
                  className: 'rounded-md border border-(--ui-stroke-secondary) px-3 py-2 text-xs text-(--ui-accent)',
                  children: 'No other active fleet profile is reachable from the current roster.'
                })
              : null,
            error
              ? jsx('div', {
                  className: 'rounded-md border border-(--ui-stroke-secondary) px-3 py-2 text-xs text-(--ui-accent)',
                  children: error
                })
              : null
          ]
        }),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, {
              variant: 'ghost',
              disabled: busy,
              onClick: () => {
                reset()
                onClose()
              },
              children: 'Cancel'
            }),
            jsx(Button, {
              disabled: busy || !target || !objective.trim(),
              onClick: submit,
              children: busy ? 'Delivering…' : 'Assign task'
            })
          ]
        })
      ]
    })
  })
}

// ── roster pane ──────────────────────────────────────────────────────────────

function BotsPane() {
  const { data, error, isLoading, refetch } = useRoster()
  const gatewayUp = useValue(host.state.gateway) === 'open'
  const activeProfile = useValue(host.state.profile)
  const gatewayState = useValue(host.state.gateway)
  const [assignOpen, setAssignOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [editing, setEditing] = useState(null)
  const [showOther, setShowOther] = useState(false)

  // The socket opening (boot, SSH reconnect, sleep/wake) is the signal to
  // retry immediately instead of waiting out the poll interval.
  useEffect(() => {
    if (gatewayUp) {
      void refetch()
    }
  }, [gatewayUp, refetch])

  const roster = data?.profiles ?? []
  $lastRoster.set(roster)
  mergeServerMeta(roster)
  pullServerAvatars(roster)

  // Cockpit split: managed fleet in manifest order (Boss entry first as the
  // control room), unmanaged non-hidden profiles in a collapsible section,
  // utility/archive profiles hidden from the roster entirely.
  const cockpit = buildCockpitRoster(roster)
  const boss = cockpit.managed.find(entry => entry.bot.name === 'default') || null
  const fleet = cockpit.managed.filter(entry => entry.bot.name !== 'default')
  const fleetLabel = fleetSummaryLabel(
    fleetSummary(cockpit.managed, { activeProfile, gatewayState, now: Date.now() })
  )
  const onlyHidden = roster.length > 0 && cockpit.managed.length === 0 && cockpit.other.length === 0

  return jsxs('div', {
    className: 'flex h-full flex-col',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between gap-2 px-2.5 pt-2.5 pb-1.5',
        children: [
          jsx('span', {
            className: 'text-[0.6875rem] font-semibold uppercase tracking-wider text-(--ui-text-quaternary)',
            children: 'Bots'
          }),
          jsx(Tip, {
            label: 'New Agent',
            children: jsx('button', {
              type: 'button',
              className:
                'flex size-6 items-center justify-center rounded-md text-(--ui-text-tertiary) transition-colors hover:bg-(--chrome-action-hover) hover:text-foreground',
              onClick: () => setCreateOpen(true),
              children: jsx(Codicon, { name: 'add' })
            })
          })
        ]
      }),
      isLoading
        ? jsx('div', {
            className: 'flex flex-1 items-center justify-center',
            children: jsx(GlyphSpinner, { spinner: 'breathe', className: 'text-(--ui-text-tertiary)' })
          })
        : error
          ? jsxs('div', {
              className: 'grid gap-2 px-3 py-4 text-xs text-(--ui-text-tertiary)',
              children: [
                jsx('div', {
                  children: gatewayUp
                    ? `Roster unavailable: ${error instanceof Error ? error.message : 'gateway error'}. If your gateway predates profiles.list, update Hermes and restart the gateway.`
                    : 'Waiting for the gateway connection… (remote gateways can take a few seconds; retries automatically)'
                }),
                jsx(Button, {
                  variant: 'secondary',
                  size: 'sm',
                  className: 'justify-self-start',
                  onClick: () => void refetch(),
                  children: 'Retry now'
                })
              ]
            })
          : roster.length === 0
            ? jsx(EmptyState, {
                icon: 'hubot',
                title: 'No agents yet',
                description: 'Create your first teammate.'
              })
            : jsx(ScrollArea, {
                className: 'min-h-0 flex-1',
                children: jsx('div', {
                  className: 'grid gap-0.5 px-1.5 pb-2',
                  children: [
                    boss
                      ? jsx(
                          BotRow,
                          { bot: boss.bot, onEdit: setEditing, variant: 'boss', fixedTitle: boss.role },
                          boss.bot.name
                        )
                      : null,
                    fleet.length
                      ? jsxs('div', {
                          className: 'mb-0.5 mt-1.5 flex items-center justify-between gap-2 px-1.5',
                          children: [
                            jsx('span', {
                              className: 'text-[0.65rem] font-semibold uppercase tracking-wider text-(--ui-text-quaternary)',
                              children: 'Managed fleet'
                            }),
                            jsx('span', {
                              className: 'shrink-0 text-[0.6rem] text-(--ui-text-quaternary)',
                              title: 'busy = running a turn · recent = active within 30 min · idle',
                              children: fleetLabel
                            })
                          ]
                        })
                      : null,
                    ...fleet.map(entry =>
                      jsx(
                        BotRow,
                        { bot: entry.bot, onEdit: setEditing, variant: 'managed', fixedTitle: entry.role },
                        entry.bot.name
                      )
                    ),
                    onlyHidden
                      ? jsx('div', {
                          className: 'px-3 py-2 text-center text-xs leading-5 text-(--ui-text-tertiary)',
                          children:
                            'No cockpit profiles yet. Create one with New Agent — existing profiles stay reachable from Sessions.'
                        })
                      : null,
                    cockpit.other.length
                      ? jsxs('div', {
                          className: 'mt-2',
                          children: [
                            jsxs('button', {
                              type: 'button',
                              onClick: () => setShowOther(value => !value),
                              className:
                                'flex w-full items-center gap-1 rounded-md px-1.5 py-1 text-[0.65rem] font-semibold uppercase tracking-wider text-(--ui-text-quaternary) transition-colors hover:text-(--ui-text-secondary)',
                              children: [
                                jsx(Codicon, {
                                  name: showOther ? 'chevron-down' : 'chevron-right',
                                  className: 'text-[0.7rem]'
                                }),
                                `Other profiles (${cockpit.other.length})`
                              ]
                            }),
                            showOther
                              ? cockpit.other.map(bot => jsx(BotRow, { bot, onEdit: setEditing }, bot.name))
                              : null
                          ]
                        })
                      : null
                  ]
                })
              }),
      jsx('div', {
        className: 'border-t border-(--ui-stroke-secondary) p-2',
        children: jsxs('div', {
          className: 'grid grid-cols-2 gap-1.5',
          children: [
            jsxs(Button, {
              className: 'justify-center gap-1.5',
              onClick: () => setAssignOpen(true),
              children: [jsx(Codicon, { name: 'send' }), 'Assign task']
            }),
            jsxs(Button, {
              className: 'justify-center gap-1.5',
              variant: 'secondary',
              onClick: () => setCreateOpen(true),
              children: [jsx(Codicon, { name: 'add' }), 'New Agent']
            })
          ]
        })
      }),
      jsx(AssignTaskDialog, {
        open: assignOpen,
        onClose: () => setAssignOpen(false),
        currentProfile: activeProfile,
        roster
      }),
      jsx(CreateAgentDialog, {
        open: createOpen,
        onClose: () => {
          setCreateOpen(false)
          void refetch()
        },
        roster
      }),
      jsx(EditProfileDialog, {
        bot: editing,
        open: Boolean(editing),
        onClose: () => {
          setEditing(null)
          void refetch()
        }
      })
    ]
  })
}

// ── plugin ───────────────────────────────────────────────────────────────────

export default {
  id: ID,
  name: 'Bots',
  register(ctx) {
    pluginCtx = ctx

    // Keyframes for the pet bob — injected because plugin classes aren't in
    // the app's precompiled CSS. Idempotent across hot reloads.
    if (!document.getElementById('hermes-bots-keyframes')) {
      const style = document.createElement('style')
      style.id = 'hermes-bots-keyframes'
      style.textContent = '@keyframes hermes-bots-bob { from { transform: translateY(0); } to { transform: translateY(-3px); } }'
      document.head.appendChild(style)
    }

    // Hydrate persisted avatars/titles. Storage may be sync, async, or
    // absent depending on shell version — normalize through Promise.resolve
    // inside a try so a storage quirk can NEVER fail the plugin load.
    try {
      Promise.resolve(ctx.storage?.get?.('bot-meta'))
        .then(value => {
          if (value && typeof value === 'object') {
            $botMeta.set(value)
          }
        })
        .catch(() => undefined)
    } catch {
      /* no storage on this shell — defaults stay */
    }

    // Routines follow the chat you're in: track the live gateway profile.
    host.state.profile.listen(profile => {
      if (profile && typeof profile === 'string') {
        $selectedBot.set(profile)
      }
    })

    ctx.register({
      id: 'pane',
      area: 'panes',
      title: 'Bots',
      data: { placement: 'left', width: '260px' },
      render: () => jsx(BotsPane, {})
    })

    // Routines — its OWN tiling pane splitting the workspace's right edge
    // (NOT the collapsible right sidebar; placement 'right' is that sidebar's
    // role and hides the pane until "Show Right Sidebar").
    ctx.register({
      id: 'routines',
      area: 'panes',
      title: 'Cronjobs',
      data: {
        placement: 'main',
        dock: { pane: 'workspace', pos: 'right' },
        width: '250px'
      },
      render: () => jsx(RoutinesPane, {})
    })

    ctx.register({
      id: 'new-agent',
      area: PALETTE_AREA,
      data: {
        id: `${ID}.new-agent`,
        label: 'New Agent…',
        keywords: ['bot', 'agent', 'profile', 'teammate', 'create'],
        run: () => {
          host.notify({ kind: 'info', message: 'Open the Bots pane and hit “New Agent”.' })
        }
      }
    })

    // @-mention middleware: "@<bot> do the thing" in any chat becomes a
    // structured Fleet Task v1 handoff instruction for ACTIVE fleet profiles.
    // Names are validated against the LIVE roster so "user@example.com" or an
    // unknown @ passes through untouched; mentions of non-fleet profiles are
    // left alone (the structured contract only applies inside the fleet).
    ctx.register({
      id: 'mention-middleware',
      area: COMPOSER_AREAS.middleware,
      data: {
        handler: async draft => {
          const text = draft.text || ''

          if (!/(^|\s)@[a-z0-9][a-z0-9_-]*/i.test(text)) {
            return draft
          }

          let names = []
          try {
            const res = await host.request('profiles.list', { include_sessions: false })
            names = (res?.profiles ?? []).map(p => p.name)
          } catch {
            return draft
          }

          const mentioned = []
          for (const match of text.matchAll(/(^|\s)@([a-z0-9][a-z0-9_-]*)/gi)) {
            const name = match[2].toLowerCase()
            if (names.includes(name) && !mentioned.includes(name)) {
              mentioned.push(name)
            }
          }

          // Only active fleet profiles take part in the structured contract.
          // The note teaches the Fleet Task v1 envelope and forbids claiming
          // completion without the target's own reply — the middleware itself
          // never fabricates delivery or completion.
          const fleet = mentioned.filter(isFleetTaskProfile)
          if (!fleet.length) {
            return draft
          }

          return { ...draft, text: text + mentionFleetNote(fleet) }
        }
      }
    })
  }
}
