import { useCallback, useEffect, useState } from 'react'
import { Button, Icon, Spin, Text } from '@gravity-ui/uikit'
import { ArrowRotateLeft, Check, Minus, StarFill, Xmark } from '@gravity-ui/icons'
import { useRequest } from './useRequest'
import { draftCreatedShadows, fetchCases, useDraft } from './draftStore'
import { ShadowLabel } from './ShadowLabel'
import CodeMirrorEditor, { type Language } from './CodeMirrorEditor'
import { formatterById } from './formatters'
import { computeDiff } from './useDiff'

interface Cell {
  status: 'pass' | 'fail' | 'muted'
  actual: string
  error: string | null
  passed: boolean
}

interface Row {
  id: string
  name: string
  expected: string
  muted: boolean
  cells: Record<string, Cell | null>
  muted_passes_somewhere: boolean
}

interface ShadowMeta {
  id: string
  base: string
  name: string
}

interface Matrix {
  versions: string[]
  tests: Row[]
  shadows?: ShadowMeta[]
}

interface Props {
  open: boolean
  /** language whose tests fill the rows */
  language: string
  /** formatter whose installed versions are the columns */
  formatter: string
  onClose: () => void
  /** jump to a test in the Tests view */
  onPickTest?: (id: string) => void
}

function cellContent(cell: Cell | null, muted: boolean) {
  if (!cell) return <span className="matrix-na">·</span>
  if (cell.error) return <span className="matrix-ic fail" title={cell.error}>!</span>
  if (muted) {
    return cell.passed ? (
      <span className="matrix-ic surprise" title="muted — but passes on this version">
        <Icon data={Check} size={13} />
      </span>
    ) : (
      <span className="matrix-ic muted" title="muted">
        <Icon data={Minus} size={13} />
      </span>
    )
  }
  return cell.passed ? (
    <span className="matrix-ic pass" title="pass">
      <Icon data={Check} size={13} />
    </span>
  ) : (
    <span className="matrix-ic fail" title="fail">
      <Icon data={Xmark} size={13} />
    </span>
  )
}

interface CellView {
  name: string
  col: string
  desired: string
  actual: string
  error: string | null
}

export default function MatrixDrawer({ open, language, formatter, onClose, onPickTest }: Props) {
  const [data, setData] = useState<Matrix | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cell, setCell] = useState<CellView | null>(null)
  const request = useRequest()
  const drafts = useDraft()
  const run = useCallback(async () => {
    const signal = request.start()
    setLoading(true)
    setError(null)
    setCell(null)
    setData(null)
    try {
      const cases = await fetchCases(language, signal)
      const shadows = draftCreatedShadows(formatter)
      const prefix = `${formatter}@`
      const overrides = Object.fromEntries(Object.entries(drafts.configs)
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, text]) => [key.slice(prefix.length), text]))
      const res = await fetch('/api/tests/matrix', {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language, formatter, shadows, cases, overrides, hidden_shadows: drafts.shadowsDeleted }),
      })
      const d = await res.json()
      if (signal.aborted) return
      if (!res.ok) throw new Error(d.error ?? 'Failed to build the matrix')
      setData(d)
    } catch (e) {
      if (!signal.aborted) setError(String(e))
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [language, formatter, request, drafts])

  useEffect(() => {
    if (open) run()
    return request.cancel
  }, [open, run, request])

  // Never recompute on click: the live configuration may since have changed.
  const openCell = (row: Row, col: string) => {
    const result = row.cells[col]
    if (result) setCell({ name: row.name, col, desired: row.expected,
      actual: result.actual, error: result.error })
  }

  // Escape closes the cell-diff popup
  useEffect(() => {
    if (!cell) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCell(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cell])

  const surprises = data ? data.tests.filter((t) => t.muted_passes_somewhere) : []
  // a column id → its display label + tooltip (shadow configs show a ghost icon)
  const shadowById = new Map((data?.shadows ?? []).map((s) => [s.id, s]))
  const colLabel = (v: string) => {
    const sh = shadowById.get(v)
    return sh ? <ShadowLabel>{`${sh.name} (${sh.base})`}</ShadowLabel> : v
  }
  const fmtLabel = formatterById(formatter)?.label ?? formatter
  const colTitle = (v: string) => {
    const sh = shadowById.get(v)
    return sh ? `shadow config "${sh.name}" · ${fmtLabel} ${sh.base}` : v
  }

  return (
    <>
      {open && <div className="drawer-overlay" onClick={onClose} />}
      <div className={`matrix-drawer${open ? ' open' : ''}`}>
        <div className="matrix-drawer-header">
          <span className="matrix-drawer-title">Version matrix</span>
          <span className="config-drawer-spacer" />
          <Button view="flat" size="s" onClick={run} disabled={loading} title="Re-run on all versions">
            <Icon data={ArrowRotateLeft} size={16} />
          </Button>
          <Button view="flat" size="s" onClick={onClose} title="Close">
            ✕
          </Button>
        </div>

        {error && (
          <Text color="danger" className="matrix-error">
            {error}
          </Text>
        )}

        <div className="matrix-body">
          {loading ? (
            <div className="matrix-loading">
              <Spin size="m" />
              <Text color="secondary" variant="caption-2">
                Running every test on every installed {fmtLabel} version…
              </Text>
            </div>
          ) : data ? (
            data.versions.length === 0 ? (
              <Text color="secondary">No {fmtLabel} versions installed.</Text>
            ) : (
              <>
                {surprises.length > 0 && (
                  <div className="matrix-surprise-banner">
                    <Icon data={StarFill} size={14} />
                    <Text variant="caption-2">
                      {surprises.length} muted test{surprises.length > 1 ? 's' : ''}{' '}
                      pass{surprises.length === 1 ? 'es' : ''} on some version —{' '}
                      candidate{surprises.length > 1 ? 's' : ''} to un-mute
                    </Text>
                  </div>
                )}
                <div className="matrix-scroll">
                  <table className="matrix-table">
                    <thead>
                      <tr>
                        <th className="matrix-th-name">Test</th>
                        {data.versions.map((v) => (
                          <th key={v} className="matrix-th-ver" title={colTitle(v)}>
                            <span>{colLabel(v)}</span>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.tests.map((t) => (
                        <tr
                          key={t.id}
                          className={t.muted_passes_somewhere ? 'matrix-row surprise' : 'matrix-row'}
                        >
                          <td className="matrix-td-name" title={t.name}>
                            {t.muted_passes_somewhere && (
                              <Icon data={StarFill} size={11} className="matrix-row-star" />
                            )}
                            <button
                              type="button"
                              className="matrix-name-text matrix-name-link"
                              onClick={() => onPickTest?.(t.id)}
                              title="Go to this test"
                            >
                              {t.name}
                            </button>
                          </td>
                          {data.versions.map((v) => (
                            <td
                              key={v}
                              className={`matrix-cell${t.cells[v] ? ' clickable' : ''}`}
                              onClick={() => t.cells[v] && openCell(t, v)}
                              title={t.cells[v] ? 'Show Desired vs Actual' : undefined}
                            >
                              {cellContent(t.cells[v], t.muted)}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="matrix-legend">
                  <span>
                    <Icon data={Check} size={12} className="ic-pass" /> pass
                  </span>
                  <span>
                    <Icon data={Xmark} size={12} className="ic-fail" /> fail
                  </span>
                  <span>
                    <Icon data={Minus} size={12} className="ic-muted" /> muted
                  </span>
                  <span>
                    <Icon data={Check} size={12} className="ic-surprise" /> muted but passes
                  </span>
                </div>
              </>
            )
          ) : null}
        </div>
      </div>

      {cell && (
        <div className="zoom-overlay shown cell-overlay" onClick={() => setCell(null)}>
          <div className="cell-diff" onClick={(e) => e.stopPropagation()}>
            <div className="cell-diff-title">
              <span className="cell-diff-name">{cell.name}</span>
              <span className="cell-diff-col">{colLabel(cell.col)}</span>
            </div>
            {cell.error ? (
              <Text color="danger">{cell.error}</Text>
            ) : (
              <div className="cell-diff-panes">
                <div className="cell-diff-pane">
                  <Text color="secondary" variant="caption-2">
                    Desired
                  </Text>
                  <div className="cell-diff-editor">
                    <CodeMirrorEditor value={cell.desired} language={language as Language} readOnly />
                  </div>
                </div>
                <div className="cell-diff-pane">
                  <Text color="secondary" variant="caption-2">
                    Actual
                  </Text>
                  <div className="cell-diff-editor">
                    <CodeMirrorEditor
                      value={cell.actual}
                      language={language as Language}
                      readOnly
                      diffRanges={computeDiff(cell.desired, cell.actual)}
                      showDiff
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
