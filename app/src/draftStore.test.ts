import { beforeEach, describe, expect, it, vi } from 'vitest'

const storage = new Map<string, string>()

beforeEach(() => {
  storage.clear()
  vi.resetModules()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  })
})

describe('draft persistence', () => {
  it('recovers from structurally invalid saved data', async () => {
    storage.set('fq-draft-v1', JSON.stringify({ configs: null, deleted: {} }))
    const drafts = await import('./draftStore')
    expect(drafts.draftCount()).toBe(0)
  })

  it('removes successful operations after a partial publish', async () => {
    storage.set('fq-draft-v1', JSON.stringify({
      created: {
        'draft-1': {
          id: 'draft-1', name: 'one', language: 'cpp', input: 'a', expected: 'a', muted: false,
        },
        'draft-2': {
          id: 'draft-2', name: 'two', language: 'cpp', input: 'b', expected: 'b', muted: false,
        },
      },
    }))
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(success({ id: 'one', name: 'one', language: 'cpp', input: 'a', expected: 'a', muted: false }))
      .mockResolvedValueOnce(new Response('{"error":"failed"}', { status: 500 }))
      .mockResolvedValueOnce(success({ id: 'two', name: 'two', language: 'cpp', input: 'b', expected: 'b', muted: false }))
    vi.stubGlobal('fetch', fetchMock)
    const drafts = await import('./draftStore')

    expect((await drafts.publishDraft()).ok).toBe(false)
    expect(drafts.draftCount()).toBe(1)
    expect((await drafts.publishDraft()).ok).toBe(true)
    expect(drafts.draftCount()).toBe(0)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})

const sample = { id: 'draft-1', name: 'first', language: 'python', input: 'x=1', expected: 'x = 1', muted: false }
const success = (data: unknown) => new Response(JSON.stringify(data), { status: 200 })

describe('publishing invariants', () => {
  it('uses the saved ID for an edit made while creation is in flight', async () => {
    const d = await import('./draftStore')
    const fetch = vi.fn().mockResolvedValueOnce(success({ ...sample, id: 'server', revision: 1 }))
      .mockResolvedValueOnce(success({ revision: 2 }))
    vi.stubGlobal('fetch', fetch)
    d.addDraftTest(sample)
    const first = d.publishDraft()
    d.patchTest(sample.id, { name: 'second' })
    await first
    expect(d.getDraft().updated.server).toMatchObject({ name: 'second', revision: 1 })
    await d.publishDraft()
    expect(fetch.mock.calls.map(([url, req]) => [url, req.method])).toEqual([
      ['/api/tests', 'POST'], ['/api/tests/server', 'PUT'],
    ])
    expect(d.draftCount()).toBe(0)
  })

  it('retries a lost response with the same creation token and retains new edits', async () => {
    const d = await import('./draftStore')
    const fetch = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(success({ ...sample, id: 'server', revision: 1 }))
    vi.stubGlobal('fetch', fetch)
    d.addDraftTest(sample)
    await expect(d.publishDraft()).rejects.toThrow('offline')
    d.patchTest(sample.id, { name: 'newer' })
    await d.publishDraft()
    expect(fetch.mock.calls.map(([, req]) => JSON.parse(req.body).creation_id)).toEqual([sample.id, sample.id])
    expect(d.getDraft().updated.server.name).toBe('newer')
  })

  it('keeps shadows on their own formatter even with shared versions', async () => {
    const d = await import('./draftStore')
    const fetch = vi.fn().mockResolvedValueOnce(success({}))
    vi.stubGlobal('fetch', fetch)
    d.addDraftShadow({ formatter: 'prettier-js', id: 'shadow-a', name: 'A', base: '3.4.2' }, '{}')
    expect(d.draftCreatedShadows('prettier-ts')).toHaveLength(0)
    expect(d.effectiveShadows([], 'prettier-js')).toHaveLength(1)
    await d.publishDraft()
    expect(JSON.parse(fetch.mock.calls[0][1].body).formatter).toBe('prettier-js')
  })

  it('does not silently assign legacy shadows to the wrong formatter', async () => {
    storage.set('fq-draft-v1', JSON.stringify({ shadowsCreated: {
      'shadow-x': { id: 'shadow-x', name: 'old', content: 'old config', base: '0.1.1' },
    } }))
    const d = await import('./draftStore')
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    expect((await d.publishDraft()).ok).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
    expect(d.draftShadow('shadow-x')?.content).toBe('old config')
  })

  it('keeps a config and its revision when the server reports a conflict', async () => {
    const d = await import('./draftStore')
    const fetch = vi.fn().mockResolvedValueOnce(new Response('{"error":"changed"}', { status: 409 }))
    vi.stubGlobal('fetch', fetch)
    d.setConfigDraft('ruff@0.1.1', 'draft', 3)
    expect((await d.publishDraft()).ok).toBe(false)
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ expected_seq: 3, version: '0.1.1' })
    expect(d.draftConfig('ruff@0.1.1')).toBe('draft')
  })
})

it('prevents a stale tab from overwriting data and keeps its edits available for export', async () => {
  const d = await import('./draftStore')
  const other = JSON.stringify({ configs: { ruff: 'other tab' } })
  storage.set('fq-draft-v1', other)
  d.setConfigDraft('ruff', 'my text', 0)
  expect(storage.get('fq-draft-v1')).toBe(other)
  expect(d.getDraft().configs.ruff).toBe('my text')
})

it('supports explicit rebase or recovery when the published test disappears', async () => {
  const d = await import('./draftStore')
  const test = { ...sample, id: 'real', revision: 1 }
  d.patchTest(test.id, test)
  d.resolveTestConflict(test.id, { ...test, revision: 2 }, true)
  expect(d.getDraft().updated.real.revision).toBe(2)
  d.resolveTestConflict(test.id, undefined, true)
  expect(Object.values(d.getDraft().created)[0].input).toBe(test.input)
  expect(d.getDraft().updated).toEqual({})
})

it('does not drop a local draft if a successful response has no server identity', async () => {
  const d = await import('./draftStore')
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(success({})))
  d.addDraftTest(sample)
  expect((await d.publishDraft()).ok).toBe(false)
  expect(d.draftCount()).toBe(1)
})
