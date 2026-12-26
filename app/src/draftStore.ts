// Client-side draft layer.
//
// format-quorum is a shared service: writing config/test edits straight to the
// server means concurrent users clobber each other. Instead every edit lands
// here, in localStorage, as a personal draft over the live server state. The UI
// renders "server merged with draft"; nothing reaches the server until the user
// hits Publish (which flushes the whole draft) or Discard (which drops it).
import { useSyncExternalStore } from 'react'
import type { TestCase } from './types'
import { resolveFormatter } from './formatters'

const KEY = 'fq-draft-v1'
const JSON_H = { 'Content-Type': 'application/json' }

// a shadow config: a named alt .clang-format that reuses a real version's binary
// (`base`) but its own config. It appears in the UI as a pseudo-version.
export interface ShadowMeta {
  id: string // `shadow-<n>`; also the clang_version it's selected as
  formatter: string
  base: string // the real clang-format version whose binary it runs on
  name: string
}
export interface ShadowDraft extends ShadowMeta {
  content: string // the shadow's .clang-format text (its config draft lives here)
}

export interface Draft {
  // overridden config text per config key. The key is `python` or, since cpp
  // configs are per clang-format version, `cpp@<version>` (see configKey()).
  heads: Record<string, number>
  deleteRevisions: Record<string, number>
  configs: Record<string, string>
  created: Record<string, TestCase> // draft-only tests (id starts with "draft-")
  updated: Record<string, Partial<TestCase>> // patches to existing server tests
  deleted: string[] // ids of server tests marked for deletion
  // shadow configs created locally (id → meta+content); their config text lives
  // here rather than in `configs`, so creating one counts as a single change.
  shadowsCreated: Record<string, ShadowDraft>
  shadowsDeleted: string[] // ids of *published* shadows staged for deletion
}

const empty = (): Draft => ({
  heads: {},
  deleteRevisions: {},
  configs: {},
  created: {},
  updated: {},
  deleted: [],
  shadowsCreated: {},
  shadowsDeleted: [],
})

let storageWarning = ''
let persisted: string | null = null
let invalid = false

function load(): Draft {
  try {
    const raw = localStorage.getItem(KEY)
    persisted = raw
    if (!raw) return empty()
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Invalid drafts')
    const value = parsed as Partial<Draft>
    const record = <T>(candidate: unknown): Record<string, T> =>
      typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)
        ? candidate as Record<string, T>
        : {}
    const strings = (candidate: unknown): string[] =>
      Array.isArray(candidate) ? candidate.filter((item): item is string => typeof item === 'string') : []
    const draft = {
      heads: record<number>(value.heads),
      deleteRevisions: record<number>(value.deleteRevisions),
      configs: record<string>(value.configs),
      created: record<TestCase>(value.created),
      updated: record<Partial<TestCase>>(value.updated),
      deleted: strings(value.deleted),
      shadowsCreated: record<ShadowDraft>(value.shadowsCreated),
      shadowsDeleted: strings(value.shadowsDeleted),
    }
    if (Object.values(draft.configs).some((text) => typeof text !== 'string') ||
      Object.values(draft.created).some((test) => !test || typeof test.input !== 'string' || typeof test.expected !== 'string') ||
      Object.values(draft.shadowsCreated).some((sh) => !sh || typeof sh.content !== 'string')) {
      throw new Error('Invalid drafts')
    }
    return draft
  } catch {
    invalid = true
    storageWarning = 'Local draft storage is unavailable or invalid; export edits before reloading.'
  }
  return empty()
}

let state: Draft = load()
const listeners = new Set<() => void>()

function commit(next: Draft) {
  state = next
  try {
    if (invalid) throw new Error('Refusing to overwrite unreadable storage')
    if (localStorage.getItem(KEY) !== persisted) {
      storageWarning = 'Another tab changed drafts. This tab is in memory only; copy changes before reloading.'
    } else {
      const serialized = JSON.stringify(state)
      localStorage.setItem(KEY, serialized)
      persisted = serialized
      storageWarning = ''
    }
  } catch {
    storageWarning = 'Cannot persist drafts. Copy changes before reloading.'
  }
  listeners.forEach((l) => l())
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if ((event.key === KEY || event.key === null) && !storageWarning) {
      state = load()
      listeners.forEach((l) => l())
    }
  })
}
export const useStorageWarning = () => useSyncExternalStore(subscribe, () => storageWarning)

export function subscribe(l: () => void) {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}
export const getDraft = () => state

export function draftCount(s: Draft = state): number {
  return (
    Object.keys(s.configs).length +
    Object.keys(s.created).length +
    Object.keys(s.updated).length +
    s.deleted.length +
    Object.keys(s.shadowsCreated).length +
    s.shadowsDeleted.length
  )
}

// getRandomValues is also available on local HTTP deployments.
const uniqueId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  (byte) => byte.toString(16).padStart(2, '0')).join('')
export const newDraftId = () => `draft-${uniqueId()}`
export const isDraftId = (id: string) => id.startsWith('draft-')

// ── config drafts ───────────────────────────────────────────────────────────
// A config draft is keyed by *formatter*: `<formatter>` for an unversioned one
// (e.g. `ruff`), or `<formatter>@<version>` for a versioned one (e.g.
// `clang-format@22.1.8`). configKey() resolves the formatter from the code's
// language; it returns undefined for a versioned formatter when the version
// isn't known yet so callers fall back to the server's resolved-default config.
// `formatter` is a formatter id (or a legacy language, resolved to its default)
export function configKey(formatter: string, version?: string): string | undefined {
  const fmt = resolveFormatter(formatter)
  if (!fmt) return undefined
  if (!fmt.versioned) return fmt.id
  return version ? `${fmt.id}@${version}` : undefined
}
export function parseConfigKey(key: string): { formatter: string; version?: string } {
  const at = key.indexOf('@')
  if (at < 0) return { formatter: key }
  return { formatter: key.slice(0, at), version: key.slice(at + 1) }
}

// a `<formatter>@<id>` key whose id is a locally-created shadow → that shadow's
// content lives in shadowsCreated, not in `configs`
function shadowIdOfKey(key: string): string | undefined {
  const at = key.indexOf('@')
  if (at < 0) return undefined
  const id = key.slice(at + 1)
  return state.shadowsCreated[id]?.formatter === key.slice(0, at) ? id : undefined
}

export function setConfigDraft(key: string, content: string, head?: number) {
  const sid = shadowIdOfKey(key)
  if (sid) {
    const sh = state.shadowsCreated[sid]
    commit({ ...state, shadowsCreated: { ...state.shadowsCreated, [sid]: { ...sh, content } } })
    return
  }
  const heads = { ...state.heads }
  if (head !== undefined) heads[key] = head
  commit({ ...state, heads, configs: { ...state.configs, [key]: content } })
}
export function clearConfigDraft(key: string) {
  const configs = { ...state.configs }
  delete configs[key]
  const heads = { ...state.heads }
  delete heads[key]
  commit({ ...state, configs, heads })
}
export const draftConfig = (key: string | undefined): string | undefined => {
  if (key === undefined) return undefined
  const sid = shadowIdOfKey(key)
  if (sid) return state.shadowsCreated[sid].content
  return state.configs[key]
}

// ── shadow configs ──────────────────────────────────────────────────────────
export const isShadowId = (id: string | undefined): boolean =>
  !!id && id.startsWith('shadow-')
export const newShadowId = () => `shadow-${uniqueId()}`

export function addDraftShadow(meta: ShadowMeta, content: string) {
  commit({
    ...state,
    shadowsCreated: { ...state.shadowsCreated, [meta.id]: { ...meta, content } },
  })
}
/** Delete a shadow: drop a local draft one, or stage a published one for deletion. */
export function deleteShadow(id: string) {
  if (state.shadowsCreated[id]) {
    const shadowsCreated = { ...state.shadowsCreated }
    delete shadowsCreated[id]
    commit({ ...state, shadowsCreated })
  } else {
    const shadowsDeleted = state.shadowsDeleted.includes(id)
      ? state.shadowsDeleted
      : [...state.shadowsDeleted, id]
    commit({ ...state, shadowsDeleted })
  }
}
export const draftShadow = (id: string | undefined): ShadowDraft | undefined =>
  id === undefined ? undefined : state.shadowsCreated[id]

// locally-created (unpublished) shadows — the server doesn't know these yet, so
// the matrix takes them as ad-hoc columns to run before they're published
export const draftCreatedShadows = (formatter: string): ShadowDraft[] =>
  Object.values(state.shadowsCreated).filter((sh) => sh.formatter === formatter)

// server shadows merged with the local draft — what the UI's version lists show
export function effectiveShadows(server: ShadowMeta[], formatter: string): ShadowMeta[] {
  const kept = server.filter((s) => !state.shadowsDeleted.includes(s.id))
  return [...kept, ...draftCreatedShadows(formatter).filter((sh) => !kept.some((s) => s.id === sh.id))]
}

/**
 * What to send to /api/format (and friends) for a (language, selected version),
 * applying any local draft. Returns the `formatter` + `version` + `config`
 * overrides ready to spread into the request body.
 *
 * A *draft* shadow isn't on the server yet, so we run its base version with its
 * draft config. A *published* shadow is selected by its id (the server resolves
 * the binary); a draft edit of its config rides along as a `config` override.
 */
export function formatOverrides(
  formatter: string,
  version: string | undefined,
): { formatter?: string; version?: string; config?: string } {
  const fmt = resolveFormatter(formatter)
  if (!fmt) return {}
  if (!fmt.versioned) {
    const cfg = draftConfig(fmt.id)
    return { formatter: fmt.id, ...(cfg !== undefined ? { config: cfg } : {}) }
  }
  if (!version) return { formatter: fmt.id }
  const sh = state.shadowsCreated[version]
  if (sh?.formatter === fmt.id) return { formatter: fmt.id, version: sh.base, config: sh.content }
  const cfg = draftConfig(`${fmt.id}@${version}`)
  return { formatter: fmt.id, version, ...(cfg !== undefined ? { config: cfg } : {}) }
}

// ── test drafts ─────────────────────────────────────────────────────────────
export function addDraftTest(t: TestCase) {
  commit({ ...state, created: { ...state.created, [t.id]: t } })
}
export function patchTest(id: string, patch: Partial<TestCase>) {
  if (isDraftId(id)) {
    commit({ ...state, created: { ...state.created, [id]: { ...state.created[id], ...patch } } })
  } else {
    commit({ ...state, updated: { ...state.updated, [id]: { ...state.updated[id], ...patch } } })
  }
}
export function removeTest(id: string, revision = 0) {
  if (isDraftId(id)) {
    const created = { ...state.created }
    delete created[id]
    commit({ ...state, created })
  } else {
    const updated = { ...state.updated }
    delete updated[id]
    const deleted = state.deleted.includes(id) ? state.deleted : [...state.deleted, id]
    commit({ ...state, updated, deleted, deleteRevisions: { ...state.deleteRevisions, [id]: revision } })
  }
}
// Do not silently overwrite a concurrently published test. The review panel
// explicitly discards, rebases, or saves the local copy as a separate test.
export function resolveTestConflict(id: string, remote?: TestCase, keepLocal = false) {
  const updated = { ...state.updated }
  const deleteRevisions = { ...state.deleteRevisions }
  const created = { ...state.created }
  const patch = updated[id]
  delete updated[id]
  delete deleteRevisions[id]
  const deleted = state.deleted.filter((item) => item !== id)
  if (keepLocal && remote) {
    if (patch) updated[id] = { ...patch, revision: remote.revision ?? 0 }
    else {
      deleted.push(id)
      deleteRevisions[id] = remote.revision ?? 0
    }
  } else if (keepLocal && patch?.language && patch.name && patch.input !== undefined && patch.expected !== undefined) {
    const newId = newDraftId()
    created[newId] = { ...patch, id: newId, name: patch.name, language: patch.language,
      input: patch.input, expected: patch.expected, muted: Boolean(patch.muted) }
  }
  commit({ ...state, updated, deleted, created, deleteRevisions })
}

export const discardAll = () => commit(empty())

// server tests merged with the draft overlay — what the UI actually shows
export async function fetchCases(language: string, signal: AbortSignal) {
  const response = await fetch('/api/tests', { signal })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Cannot load tests')
  return effectiveTests(data).filter((t) => t.language === language)
}

export function effectiveTests(server: TestCase[]): TestCase[] {
  const merged = server
    .filter((t) => !state.deleted.includes(t.id))
    .map((t) => (state.updated[t.id] ? { ...t, ...state.updated[t.id] } : t))
  return [...merged, ...Object.values(state.created)]
}

// ── publish ─────────────────────────────────────────────────────────────────
let inFlight: Promise<{ ok: boolean; errors: string[] }> | undefined
export function publishDraft() {
  inFlight ??= publishSnapshot().finally(() => { inFlight = undefined })
  return inFlight
}

async function publishSnapshot(): Promise<{ ok: boolean; errors: string[] }> {
  const s = state
  if (Object.values(s.shadowsCreated).some((sh) => !sh.formatter)) {
    return { ok: false, errors: ['Choose a formatter for legacy shadows first'] }
  }
  const errors: string[] = []
  const fail = async (label: string, r: Response) =>
    errors.push(`${label}: ${(await r.json().catch(() => ({}))).error ?? r.status}`)

  const clearRecord = <K extends 'updated' | 'shadowsCreated'>(
    field: K,
    key: string,
    published: Draft[K][string],
  ) => {
    if (state[field][key] !== published) return
    const next = { ...state[field] }
    delete next[key]
    commit({ ...state, [field]: next })
  }

  const clearList = (field: 'shadowsDeleted', id: string) => {
    if (!state[field].includes(id)) return
    commit({ ...state, [field]: state[field].filter((item) => item !== id) })
  }

  // shadow configs first, so their config key exists before any config edit of
  // a published shadow lands; the create call carries the shadow's content
  for (const sh of Object.values(s.shadowsCreated)) {
    const r = await fetch('/api/shadow-configs', {
      method: 'POST', headers: JSON_H,
      body: JSON.stringify(sh),
    })
    if (!r.ok) await fail(`shadow "${sh.name}"`, r)
    else clearRecord('shadowsCreated', sh.id, sh)
  }
  for (const key of Object.keys(s.configs)) {
    const { formatter, version } = parseConfigKey(key)
    const r = await fetch(`/api/config/${formatter}`, {
      method: 'PUT', headers: JSON_H,
      body: JSON.stringify({ content: s.configs[key], expected_seq: s.heads[key], ...(version ? { version } : {}) }),
    })
    if (!r.ok) await fail(`config ${key}`, r)
    else if (state.configs[key] === s.configs[key]) clearConfigDraft(key)
    else if (state.configs[key] !== undefined) {
      const { seq } = await r.json()
      commit({ ...state, heads: { ...state.heads, [key]: seq } })
    }
  }
  for (const id of s.deleted) {
    const revision = s.deleteRevisions[id]
    const query = revision === undefined ? '' : `?revision=${revision}`
    const r = await fetch(`/api/tests/${id}${query}`, { method: 'DELETE' })
    if (!r.ok && r.status !== 404) await fail(`delete ${id}`, r)
    else resolveTestConflict(id)
  }
  for (const id of Object.keys(s.updated)) {
    const r = await fetch(`/api/tests/${id}`, {
      method: 'PUT', headers: JSON_H, body: JSON.stringify(s.updated[id]),
    })
    if (!r.ok) await fail(`update ${id}`, r)
    else if (state.updated[id] === s.updated[id]) clearRecord('updated', id, s.updated[id])
    else {
      const saved = await r.json()
      if (state.updated[id]) patchTest(id, { revision: saved.revision })
    }
  }
  for (const t of Object.values(s.created)) {
    const body = {
      creation_id: t.id,
      name: t.name,
      language: t.language,
      input: t.input,
      expected: t.expected,
      muted: t.muted,
      note: t.note,
    }
    const r = await fetch('/api/tests', { method: 'POST', headers: JSON_H, body: JSON.stringify(body) })
    if (!r.ok) await fail(`create "${t.name}"`, r)
    else {
      const saved: TestCase = await r.json()
      if (!saved?.id) {
        errors.push(`create ${t.name}: missing ID in server response`)
        continue
      }
      const latest = state.created[t.id]
      // Another tab may already have completed this same creation.
      if (!latest) continue
      // A retry after a lost response may return the original, older payload.
      // Keep any subsequent edit, but now address it by the server's ID.
      const created = { ...state.created }
      const updated = { ...state.updated }
      delete created[t.id]
      if ((['name', 'language', 'input', 'expected', 'muted', 'note'] as const)
        .some((key) => (latest[key] ?? '') !== (saved[key] ?? ''))) {
        updated[saved.id] = { ...latest, id: saved.id, revision: saved.revision }
      }
      commit({ ...state, created, updated })
    }
  }
  for (const id of s.shadowsDeleted) {
    const r = await fetch(`/api/shadow-configs/${id}`, { method: 'DELETE' })
    if (!r.ok && r.status !== 404) await fail(`delete shadow ${id}`, r)
    else clearList('shadowsDeleted', id)
  }
  return { ok: errors.length === 0, errors }
}

// ── hooks ───────────────────────────────────────────────────────────────────
export const useDraft = (): Draft => useSyncExternalStore(subscribe, getDraft)
export const useDraftCount = (): number => draftCount(useDraft())
// server shadows merged with the draft, re-rendering when the draft changes
export const useShadows = (server: ShadowMeta[], formatter: string): ShadowMeta[] => {
  useDraft()
  return effectiveShadows(server, formatter)
}
