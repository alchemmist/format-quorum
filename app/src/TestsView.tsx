import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  Checkbox,
  Dialog,
  Icon,
  Label,
  Select,
  Spin,
  Text,
  TextInput,
} from '@gravity-ui/uikit'
import { LayoutCells, Magnifier, Pencil, PlayFill, Plus, TrashBin } from '@gravity-ui/icons'
import CodeMirrorEditor, { type Language } from './CodeMirrorEditor'
import { languageLabel } from './languages'
import { availableLanguages, useFormatters } from './formatters'
import { getQueryParam, setQueryParam, testShareUrl } from './url'
import { useRequest } from './useRequest'
import { computeDiff } from './useDiff'
import type { TestCase } from './types'
import {
  useDraft,
  effectiveTests,
  addDraftTest,
  patchTest,
  resolveTestConflict,
  removeTest as draftRemoveTest,
  newDraftId,
  formatOverrides,
} from './draftStore'

export type { TestCase } from './types'

interface RunResult {
  id: string
  passed: boolean
  actual: string
  error: string | null
}

type Display = 'pass' | 'fail' | 'muted' | 'unknown'

interface Props {
  /** the selected language — tests are scoped to it (shared with the playground) */
  language: Language
  /** the selected formatter for that language; the suite runs against it */
  formatter: string
  playgroundInput: string
  playgroundOutput: string
  /** selected version per formatter, shared with the playground tab */
  versionByFmt: Record<string, string | undefined>
  /** bumped after a Publish so the server tests reload */
  refreshKey?: number
  /** open the tests×versions matrix drawer */
  onOpenMatrix?: () => void
  /** a test id to focus + scroll to (picked from the matrix) */
  focusTest?: string | null
  /** nonce: bumping it re-triggers the focus even for the same test id */
  focusSeq?: number
}

function displayStatus(test: TestCase, result?: RunResult): Display {
  if (test.muted) return 'muted'
  if (!result) return 'unknown'
  return result.passed ? 'pass' : 'fail'
}

const STATUS_THEME: Record<Display, 'success' | 'danger' | 'warning' | 'unknown'> = {
  pass: 'success',
  fail: 'danger',
  muted: 'warning',
  unknown: 'unknown',
}

const STATUS_LABEL: Record<Display, string> = {
  pass: 'pass',
  fail: 'fail',
  muted: 'muted',
  unknown: 'not run',
}

const emptyForm = (lang: Language): Omit<TestCase, 'id'> => ({
  name: '',
  language: lang,
  input: '',
  expected: '',
  muted: false,
  note: '',
})

export default function TestsView({
  language,
  formatter,
  playgroundInput,
  playgroundOutput,
  versionByFmt,
  refreshKey,
  onOpenMatrix,
  focusTest,
  focusSeq,
}: Props) {
  useFormatters() // re-render when the formatter registry loads (language options)
  const [serverTests, setServerTests] = useState<TestCase[]>([])
  const [loaded, setLoaded] = useState(false)
  const drafts = useDraft()
  const runRequest = useRequest()
  // what the UI shows: server tests with the local draft overlaid
  const tests = effectiveTests(serverTests)
  const [results, setResults] = useState<Record<string, RunResult>>({})
  const [running, setRunning] = useState(false)
  const [runningId, setRunningId] = useState<string | null>(null)
  const initialStatus = getQueryParam('status')
  const [statusFilter, setStatusFilter] = useState<'all' | Display>(
    initialStatus === 'pass' || initialStatus === 'fail' || initialStatus === 'muted'
      ? initialStatus
      : 'all',
  )
  const [focusedId, setFocusedId] = useState<string | null>(() => getQueryParam('test'))
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(
    () => new Set(getQueryParam('test') ? [getQueryParam('test') as string] : []),
  )
  const [error, setError] = useState<string | null>(null)
  const didScrollRef = useRef(false)

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState(emptyForm(language))

  useEffect(() => {
    let cancelled = false
    setLoaded(false)
    fetch('/api/tests')
      .then(async (res) => {
        const body = await res.json()
        if (!res.ok) throw new Error(body.error ?? 'Cannot load tests')
        return body
      })
      .then((data) => {
        if (cancelled) return
        setLoaded(true)
        setServerTests(data)
        setResults({})
      })
      .catch((cause) => {
        if (!cancelled) setError(String(cause))
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  // keep the status filter in the URL so the link is shareable (the language
  // lives in the path, shared with the playground)
  useEffect(() => {
    setQueryParam('status', statusFilter === 'all' ? null : statusFilter)
  }, [statusFilter])

  // once the tests are loaded, scroll to the test linked via ?test=<id>
  useEffect(() => {
    if (didScrollRef.current || !focusedId || tests.length === 0) return
    const el = document.getElementById(`test-${focusedId}`)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      didScrollRef.current = true
    }
  }, [tests, focusedId])

  // focus + scroll to a test picked from the version matrix; clear filters that
  // could hide it, expand it, and update the shareable ?test= URL
  useEffect(() => {
    if (!focusSeq || !focusTest) return
    // the focused test belongs to the current language (the matrix runs on it),
    // so it's already in view; just clear the status filter that could hide it
    setStatusFilter('all')
    setFocusedId(focusTest)
    setQueryParam('test', focusTest)
    setExpanded((prev) => new Set(prev).add(focusTest))
    const t = window.setTimeout(() => {
      document
        .getElementById(`test-${focusTest}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 80)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSeq])

  // tests of the selected language — summary counts are computed over these
  const langTests = useMemo(
    () => tests.filter((t) => t.language === language),
    [tests, language],
  )

  const summary = useMemo(() => {
    let pass = 0
    let fail = 0
    let muted = 0
    for (const t of langTests) {
      const s = displayStatus(t, results[t.id])
      if (s === 'pass') pass++
      else if (s === 'fail') fail++
      else if (s === 'muted') muted++
    }
    return { pass, fail, muted, total: langTests.length }
  }, [langTests, results])

  // the status chips additionally narrow the list (counts stay full)
  const visibleTests = useMemo(
    () =>
      statusFilter === 'all'
        ? langTests
        : langTests.filter((t) => displayStatus(t, results[t.id]) === statusFilter),
    [langTests, statusFilter, results],
  )

  const version = versionByFmt[formatter]
  useEffect(() => {
    runRequest.cancel()
    setRunning(false)
    setRunningId(null)
    setResults({})
  }, [runRequest, formatter, language, version, drafts, serverTests, refreshKey])

  // Use the server's comparison rules for single and batch runs alike, but
  // send the visible snapshot so unpublished tests and edits participate.
  const run = async (test?: TestCase) => {
    const signal = runRequest.start()
    setRunning(!test)
    setRunningId(test?.id ?? null)
    setError(null)
    try {
      const response = await fetch('/api/tests/run', {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language, ...formatOverrides(formatter || language, version),
          cases: test ? [test] : langTests }),
      })
      const data = await response.json()
      if (signal.aborted) return
      if (!response.ok) throw new Error(data.error ?? 'Test run failed')
      const rows: RunResult[] = data.results
      setResults((prev) => ({ ...(test ? prev : {}), ...Object.fromEntries(rows.map((r) => [r.id, r])) }))
      if (test) setExpanded((prev) => new Set(prev).add(test.id))
    } catch (e) {
      if (!signal.aborted) setError(String(e))
    } finally {
      if (!signal.aborted) {
        setRunning(false)
        setRunningId(null)
      }
    }
  }

  const toggleMute = useCallback((test: TestCase) => {
    patchTest(test.id, { revision: test.revision ?? 0, muted: !test.muted })
  }, [])

  const removeTest = useCallback((id: string) => {
    draftRemoveTest(id, serverTests.find((t) => t.id === id)?.revision)
    setResults((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [serverTests])

  const toggleExpand = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  // copy a shareable deep link to one test and focus it
  const shareTest = useCallback((id: string) => {
    navigator.clipboard?.writeText(testShareUrl(id)).catch(() => {})
    setFocusedId(id)
    setQueryParam('test', id)
    setExpanded((prev) => new Set(prev).add(id))
    setCopiedId(id)
    window.setTimeout(() => setCopiedId((c) => (c === id ? null : c)), 1500)
  }, [])

  const openCreate = useCallback(() => {
    setEditingId(null)
    setForm(emptyForm(language))
    setError(null)
    setDialogOpen(true)
  }, [language])

  const openEdit = useCallback((test: TestCase) => {
    setEditingId(test.id)
    setForm({
      revision: test.revision ?? 0,
      name: test.name,
      language: test.language,
      input: test.input,
      expected: test.expected,
      muted: test.muted,
      note: test.note ?? '',
    })
    setError(null)
    setDialogOpen(true)
  }, [])

  const save = useCallback(() => {
    setError(null)
    if (!form.name.trim()) {
      setError('Name is required')
      return
    }
    if (editingId !== null) {
      patchTest(editingId, form)
      // a changed test may now format differently; drop its stale result
      setResults((prev) => {
        const next = { ...prev }
        delete next[editingId]
        return next
      })
    } else {
      addDraftTest({ id: newDraftId(), ...form })
    }
    setDialogOpen(false)
  }, [editingId, form])

  const deleteFromDialog = useCallback(() => {
    if (editingId === null) return
    removeTest(editingId)
    setDialogOpen(false)
  }, [editingId, removeTest])

  const conflicts = loaded ? [...Object.keys(drafts.updated), ...drafts.deleted].flatMap((id) => {
    const remote = serverTests.find((t) => t.id === id)
    const patch = drafts.updated[id]
    const revision = patch?.revision ?? drafts.deleteRevisions[id]
    if (remote && (revision === undefined || revision === (remote.revision ?? 0))) return []
    if (!remote && !patch) return []
    return [{ id, remote, patch }]
  }) : []

  return (
    <div className="tests-view">
      <div className="tests-toolbar">
        <Button view="action" size="m" onClick={() => run()} disabled={!loaded || running || runningId !== null}>
          {running ? (
            <span className="btn-spin">
              <Spin size="xs" />
              Running
            </span>
          ) : (
            <>
              <Icon data={PlayFill} size={16} />
              Run all
            </>
          )}
        </Button>

        <div className="tests-summary">
          {(['pass', 'fail', 'muted'] as const).map((s) => (
            <Label
              key={s}
              theme={STATUS_THEME[s] as 'success' | 'danger' | 'warning'}
              interactive
              className={`status-chip${statusFilter === s ? ' active' : ''}`}
              onClick={() =>
                setStatusFilter((cur) => (cur === s ? 'all' : s))
              }
            >
              {summary[s]} {s}
            </Label>
          ))}
          <Text color="secondary">/ {summary.total}</Text>
        </div>

        <Button
          view="outlined"
          size="m"
          className="tests-matrix-btn"
          onClick={onOpenMatrix}
          title="Run every test on every installed version of the selected formatter"
        >
          <Icon data={LayoutCells} size={16} />
          Matrix
        </Button>

        <Button view="normal" size="m" className="tests-add-btn" onClick={openCreate}>
          <Icon data={Plus} size={16} />
          Add test
        </Button>
      </div>

      {error && (
        <Text color="danger" className="tests-error">
          {error}
        </Text>
      )}

      {conflicts.length > 0 && (
        <section className="test-conflicts" aria-label="Publishing conflicts">
          {conflicts.map(({ id, remote, patch }) => (
            <details key={id}>
              <summary>Review conflict: {remote?.name ?? patch?.name ?? id} · {remote ? 'changed' : 'removed'} on server</summary>
              <div className="conflict-columns">
                <pre>Published: {JSON.stringify(remote ?? null, null, 2)}</pre>
                <pre>Local: {JSON.stringify(patch ?? 'Delete', null, 2)}</pre>
              </div>
              <Button size="s" onClick={() => resolveTestConflict(id)}>Discard this change</Button>{' '}
              {(remote || (patch?.language && patch.name && patch.input !== undefined && patch.expected !== undefined)) && (
                <Button size="s" onClick={() => resolveTestConflict(id, remote, true)}>
                  {remote ? 'Rebase local change' : 'Recover as new test'}
                </Button>
              )}
            </details>
          ))}
        </section>
      )}
      <div className="tests-list">
        {visibleTests.length === 0 && (
          <Text color="secondary" className="tests-empty">
            No tests yet. Add a BEFORE → AFTER case to get started.
          </Text>
        )}
        {visibleTests.map((test) => {
          const result = results[test.id]
          const status = displayStatus(test, result)
          const isOpen = expanded.has(test.id)
          return (
            <div
              key={test.id}
              id={`test-${test.id}`}
              className={`test-row status-${status}${
                test.id === focusedId ? ' focused' : ''
              }`}
            >
              <div className="test-row-head" onClick={() => toggleExpand(test.id)}>
                <span className={`status-dot status-${status}`} />
                <span className="test-name">{test.name}</span>
                <span
                  className="test-id"
                  title="Copy a shareable link to this test"
                  onClick={(e) => {
                    e.stopPropagation()
                    shareTest(test.id)
                  }}
                >
                  {copiedId === test.id ? 'link copied ✓' : `#${test.id}`}
                </span>
                <Label theme="unknown" size="xs">
                  {languageLabel(test.language)}
                </Label>
                <Label theme={STATUS_THEME[status]} size="xs">
                  {STATUS_LABEL[status]}
                </Label>
                <span className="test-row-spacer" />
                <span onClick={(e) => e.stopPropagation()}>
                  <Checkbox
                    checked={test.muted}
                    onUpdate={() => toggleMute(test)}
                    size="m"
                  >
                    mute
                  </Checkbox>
                </span>
                <Button
                  view="flat"
                  size="s"
                  title="Run this test"
                  disabled={running || runningId !== null}
                  onClick={(e) => {
                    e.stopPropagation()
                    run(test)
                  }}
                >
                  {runningId === test.id ? (
                    <Spin size="xs" />
                  ) : (
                    <Icon data={PlayFill} size={16} />
                  )}
                </Button>
                <Button
                  view="flat"
                  size="s"
                  title="Edit test"
                  onClick={(e) => {
                    e.stopPropagation()
                    openEdit(test)
                  }}
                >
                  <Icon data={Pencil} size={16} />
                </Button>
              </div>

              {isOpen && (
                <div className="test-row-body">
                  {result?.error && (
                    <Text color="danger" className="test-run-error">
                      {result.error}
                    </Text>
                  )}
                  <div className="test-panes">
                    <TestPane title="Before (input)" code={test.input} language={test.language} />
                    <TestPane
                      title="Desired (expected)"
                      code={test.expected}
                      language={test.language}
                    />
                    <TestPane
                      title="Actual (current config)"
                      code={result ? result.actual : '— run to see —'}
                      language={test.language}
                      diffAgainst={result ? test.expected : undefined}
                    />
                  </div>
                  {test.note && (
                    <Text color="secondary" className="test-note">
                      {test.note}
                    </Text>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>

      <Dialog open={dialogOpen} onClose={() => setDialogOpen(false)} size="l">
        <Dialog.Header caption={editingId ? 'Edit test' : 'Add test'} />
        <Dialog.Body>
          <div className="add-form-top">
            <TextInput
              value={form.name}
              onUpdate={(name) => setForm((f) => ({ ...f, name }))}
              placeholder="Test name"
              size="m"
            />
            <Select
              value={[form.language]}
              onUpdate={(v) => setForm((f) => ({ ...f, language: v[0] as Language }))}
              size="m"
              width={120}
            >
              {availableLanguages().map((l) => (
                <Select.Option key={l} value={l}>
                  {languageLabel(l)}
                </Select.Option>
              ))}
            </Select>
            <Checkbox
              checked={form.muted}
              onUpdate={(muted) => setForm((f) => ({ ...f, muted }))}
              size="m"
            >
              muted
            </Checkbox>
            <Button
              view="outlined"
              size="m"
              className="grab-playground-btn"
              onClick={() =>
                setForm((f) => ({
                  ...f,
                  language,
                  input: playgroundInput,
                  expected: playgroundOutput || f.expected,
                }))
              }
            >
              Grab from playground
            </Button>
            {editingId && (
              <Button
                view="flat-danger"
                size="m"
                title="Delete test"
                onClick={deleteFromDialog}
              >
                <Icon data={TrashBin} size={16} />
              </Button>
            )}
          </div>

          <div className="add-form-panes">
            <div className="add-form-pane">
              <Text color="secondary" variant="caption-2">
                Before (input)
              </Text>
              <div className="add-form-editor">
                <CodeMirrorEditor
                  value={form.input}
                  language={form.language}
                  onChange={(input) => setForm((f) => ({ ...f, input }))}
                />
              </div>
            </div>
            <div className="add-form-pane">
              <Text color="secondary" variant="caption-2">
                Desired (expected)
              </Text>
              <div className="add-form-editor">
                <CodeMirrorEditor
                  value={form.expected}
                  language={form.language}
                  onChange={(expected) => setForm((f) => ({ ...f, expected }))}
                />
              </div>
            </div>
          </div>

          <TextInput
            value={form.note ?? ''}
            onUpdate={(note) => setForm((f) => ({ ...f, note }))}
            placeholder="Note (optional) — e.g. why muted, ticket link"
            size="m"
          />
        </Dialog.Body>
        <Dialog.Footer
          onClickButtonCancel={() => setDialogOpen(false)}
          textButtonCancel="Cancel"
          onClickButtonApply={save}
          textButtonApply={editingId ? 'Save changes' : 'Add test'}
          propsButtonApply={{ disabled: !form.name.trim() }}
        />
      </Dialog>
    </div>
  )
}

// hold this key while hovering a pane to peek at it enlarged; release to close.
const PEEK_KEY = 'Alt'
const PEEK_HINT = 'Alt'

// Track the live cursor position so that on keydown we can hit-test it against
// each pane's current rect. Keyboard events carry no coordinates, and
// mouseenter/leave flags can get stuck (the overlay covers the cursor, a leave
// is missed) — geometry from the real pointer is the reliable signal.
let lastPointerX = -1
let lastPointerY = -1
if (typeof window !== 'undefined') {
  window.addEventListener(
    'mousemove',
    (e) => {
      lastPointerX = e.clientX
      lastPointerY = e.clientY
    },
    { passive: true },
  )
}

function TestPane({
  title,
  code,
  language,
  diffAgainst,
}: {
  title: string
  code: string
  language: Language
  diffAgainst?: string
}) {
  const [zoom, setZoom] = useState(false)
  const [shown, setShown] = useState(false)
  const paneRef = useRef<HTMLDivElement>(null)
  // true when the enlarged view was opened by holding the key (so releasing it
  // closes it); a click-opened view stays until backdrop/Escape
  const heldRef = useRef(false)
  const diffRanges = useMemo(
    () => (diffAgainst !== undefined ? computeDiff(diffAgainst, code) : undefined),
    [diffAgainst, code],
  )

  const openZoom = useCallback((held = false) => {
    heldRef.current = held
    setZoom(true)
    requestAnimationFrame(() => setShown(true))
  }, [])
  const closeZoom = useCallback(() => {
    heldRef.current = false
    setShown(false)
    window.setTimeout(() => setZoom(false), 160)
  }, [])

  // hold PEEK_KEY while hovering this pane → open; release → close
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== PEEK_KEY || e.repeat || zoom) return
      // open this pane only if the cursor is geometrically inside it right now
      const el = paneRef.current
      if (!el) return
      const r = el.getBoundingClientRect()
      const inside =
        lastPointerX >= r.left &&
        lastPointerX <= r.right &&
        lastPointerY >= r.top &&
        lastPointerY <= r.bottom
      if (inside) openZoom(true)
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === PEEK_KEY && heldRef.current) closeZoom()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [zoom, openZoom, closeZoom])

  // close the enlarged view on Escape, or if the window loses focus (so a
  // held-open peek can't get stuck when the keyup is swallowed)
  useEffect(() => {
    if (!zoom) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeZoom()
    }
    const onBlur = () => closeZoom()
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onBlur)
    }
  }, [zoom, closeZoom])
  return (
    <div className="test-pane" ref={paneRef}>
      <div className="test-pane-titlebar">
        <Text color="secondary" variant="caption-2" className="test-pane-title">
          {title}
        </Text>
        <button
          type="button"
          className="test-pane-zoom"
          title={`Enlarge — or hover and hold ${PEEK_HINT}`}
          aria-label="Enlarge this code"
          onClick={() => openZoom()}
        >
          <Icon data={Magnifier} size={14} />
        </button>
      </div>
      <div className="test-pane-editor">
        <CodeMirrorEditor
          value={code}
          language={language}
          readOnly
          diffRanges={diffRanges}
          showDiff={diffRanges !== undefined}
        />
      </div>

      {zoom && (
        <div className={`zoom-overlay${shown ? ' shown' : ''}`} onClick={closeZoom}>
          <div
            className="zoom-code"
            onClick={(e) => e.stopPropagation()}
            // interacting inside the enlarged view (e.g. placing the cursor to
            // select) pins it open — releasing the hold key no longer closes it,
            // only Escape or a backdrop click does
            onMouseDown={() => {
              heldRef.current = false
            }}
          >
            <CodeMirrorEditor
              value={code}
              language={language}
              readOnly
              diffRanges={diffRanges}
              showDiff={diffRanges !== undefined}
            />
          </div>
        </div>
      )}
    </div>
  )
}
