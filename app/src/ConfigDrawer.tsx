import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActionTooltip, Button, Icon, Select, Spin, Text, TextInput } from '@gravity-ui/uikit'
import { Ghost } from '@gravity-ui/icons'
import CodeMirrorEditor, { type Language } from './CodeMirrorEditor'
import { ShadowLabel } from './ShadowLabel'
import { useFormatters, formatterById, resolveFormatter } from './formatters'
import { languageLabel } from './languages'
import {
  draftConfig,
  fetchCases,
  getDraft,
  setConfigDraft,
  configKey,
  addDraftShadow,
  newShadowId,
  draftShadow,
  useShadows,
  type ShadowMeta,
} from './draftStore'
import { useRequest } from './useRequest'

interface Props {
  open: boolean
  /** which formatter's config to show first (a formatter id or legacy language) */
  initialFormatter: string
  /** which version to show first (versioned formatters only) */
  initialVersion?: string
  onClose: () => void
  /** called after a successful save (config files changed) */
  onSaved?: () => void
}

// per-formatter-id helpers from the registry
const filenameFor = (fid: string) => formatterById(fid)?.config?.filename ?? ''
const isVersioned = (fid: string) => !!formatterById(fid)?.versioned
const langOf = (fid: string): Language => formatterById(fid)?.language ?? 'cpp'
const configSyntaxOf = (fid: string): Language =>
  formatterById(fid)?.config?.syntax ?? 'text'

interface Impact {
  total: number
  errors: string[]
  nowPass: string[] // were failing on the live config, pass on this draft
  nowFail: string[] // were passing on the live config, fail on this draft
  mutedWouldPass: string[] // muted tests that would pass on this draft (could un-mute)
}

interface HistoryEntry {
  seq: number
  ts: string | null
  author: string
  message: string
  patch: string
}

// colorize a unified diff for the history panel
function PatchView({ patch }: { patch: string }) {
  return (
    <pre className="config-patch">
      {patch.split('\n').map((line, i) => {
        const cls =
          line.startsWith('+') && !line.startsWith('+++')
            ? 'add'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'del'
              : line.startsWith('@@')
                ? 'hunk'
                : ''
        return (
          <div key={i} className={`patch-line ${cls}`}>
            {line || ' '}
          </div>
        )
      })}
    </pre>
  )
}

export default function ConfigDrawer({
  open,
  initialFormatter,
  initialVersion,
  onClose,
  onSaved,
}: Props) {
  // the selected formatter id (initialFormatter may be a legacy language)
  const [formatterId, setFormatterId] = useState<string>(
    () => resolveFormatter(initialFormatter)?.id ?? initialFormatter,
  )
  // Version or shadow belonging to the currently selected formatter.
  const [versions, setVersions] = useState<string[]>([])
  const [serverShadows, setServerShadows] = useState<ShadowMeta[]>([])
  const shadows = useShadows(serverShadows, formatterId)
  // every formatter that has a config is selectable in the formatter dropdown,
  // grouped by language (a flat tab strip wouldn't fit dozens of languages)
  const configTabs = useFormatters().filter((f) => f.config)
  const formatterGroups = useMemo(() => {
    const by: Record<string, typeof configTabs> = {}
    for (const f of configTabs) (by[f.language] ??= []).push(f)
    return Object.entries(by)
  }, [configTabs])
  const [version, setVersion] = useState<string | undefined>(initialVersion)
  const editorKey = configKey(formatterId, version)
  const [loaded, setLoaded] = useState<{ key: string; head: number } | null>(null)
  const ready = !!loaded && loaded.key === editorKey
  const impactRequest = useRequest()
  const historyRequest = useRequest()
  const [content, setContent] = useState('')
  const [original, setOriginal] = useState('')
  const [serverContent, setServerContent] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [impact, setImpact] = useState<Impact | null>(null)
  const [checking, setChecking] = useState(false)
  // "Save as shadow config" name-entry popup
  const shadowBtnRef = useRef<HTMLDivElement>(null)
  const [shadowFormOpen, setShadowFormOpen] = useState(false)
  const [shadowName, setShadowName] = useState('')
  const [shadowSaved, setShadowSaved] = useState(false)
  // version history panel
  const [showHistory, setShowHistory] = useState(false)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [historyHead, setHistoryHead] = useState(0)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [expandedSeq, setExpandedSeq] = useState<number | null>(null)

  // the real clang-format version a selection runs on (a shadow → its base)
  const baseOf = useCallback(
    (ver: string | undefined) => shadows.find((s) => s.id === ver)?.base ?? ver,
    [shadows],
  )
  // a real version renders as its number; a shadow as the ghost icon + name
  const renderVersion = (v: string) => {
    const sh = shadows.find((s) => s.id === v)
    return sh ? <ShadowLabel>{`${sh.name} (${sh.base})`}</ShadowLabel> : v
  }

  // tracks the last formatter so a *manual* formatter switch can drop its version
  const prevFmtRef = useRef(formatterId)

  // each time the drawer opens, sync to the header: edit the config for the
  // formatter AND the version currently selected in the playground/tests header.
  // prevFmtRef is advanced in step so the formatter-change effect below doesn't
  // then clobber the version back to the formatter's default.
  useEffect(() => {
    if (open) {
      const fid = resolveFormatter(initialFormatter)?.id ?? initialFormatter
      setFormatterId(fid)
      prevFmtRef.current = fid
      setVersion(initialVersion)
      setShowHistory(false) // always reopen on the editor, not the history panel
    }
  }, [open, initialFormatter, initialVersion])

  // normalize the selected formatter to a real id (initialFormatter may be a
  // legacy language, and the registry may load after first render)
  useEffect(() => {
    if (!formatterById(formatterId)) {
      const r = resolveFormatter(formatterId) ?? resolveFormatter(initialFormatter)
      // registry-driven normalization, not a manual switch — advance prevFmtRef
      // in step so the version-reset effect below keeps the header-selected version
      if (r) {
        prevFmtRef.current = r.id
        setFormatterId(r.id)
      }
    }
  }, [configTabs, formatterId, initialFormatter])

  // switching the formatter tab drops the previous formatter's version, so the
  // fetch below re-selects the new formatter's own default (a clang-format
  // version must never linger when the ruff/black tab is opened)
  useEffect(() => {
    if (prevFmtRef.current !== formatterId) {
      prevFmtRef.current = formatterId
      setVersion(undefined)
    }
  }, [formatterId])

  // installed versions of the selected formatter for the picker; default-select one
  useEffect(() => {
    if (!open || !isVersioned(formatterId)) {
      setVersions([])
      setServerShadows([])
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    setVersions([])
    setServerShadows([])
    fetch(`/api/formatters/${formatterId}/versions`, { signal })
      .then((r) => r.json())
      .then((d) => {
        if (signal.aborted) return
        setVersions(d.versions ?? [])
        setServerShadows(d.shadows ?? [])
        setVersion((prev) => prev ?? d.default ?? (d.versions ?? [])[0])
      })
      .catch((e) => { if (!signal.aborted) setError(String(e)) })
    return () => controller.abort()
  }, [open, formatterId])

  // Loading depends on the selected version, including published shadows.
  const load = useCallback(
    async (which: string, ver: string | undefined, signal: AbortSignal) => {
      setLoaded(null)
      setContent('')
      setLoading(true)
      setError(null)
      setSaved(false)
      setImpact(null)
      try {
        // a *draft* (unpublished) shadow isn't on the server — show its base
        // version's config as the baseline, its draft text as the content
        const sh = isVersioned(which) ? draftShadow(ver) : undefined
        const fetchVer = sh?.formatter === which ? sh.base : ver
        const q = isVersioned(which) && fetchVer ? `?version=${encodeURIComponent(fetchVer)}` : ''
        const res = await fetch(`/api/config/${which}${q}`, { signal })
        const data = await res.json()
        if (signal.aborted) return
        if (!res.ok) {
          setError(data.error ?? 'Failed to load config')
          return
        }
        setServerContent(data.content)
        // show the local draft for this (lang, version) if there is one
        const key = configKey(which, ver)
        if (!key) return
        setLoaded({ key, head: data.head })
        const drafted = draftConfig(key)
        const previous = getDraft().heads[key]
        if (drafted !== undefined && previous !== undefined && previous !== data.head) {
          setError('Published version changed. Review History and save again to rebase your draft.')
        }
        setOriginal(drafted ?? data.content)
        setContent(drafted ?? data.content)
      } catch (e) {
        if (!signal.aborted) setError(String(e))
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    },
    [],
  )

  useEffect(() => {
    // wait for a concrete version before loading a versioned formatter's config
    const controller = new AbortController()
    setChecking(false)
    setShowHistory(false)
    setShadowFormOpen(false)
    if (open && !(isVersioned(formatterId) && version === undefined)) {
      load(formatterId, version, controller.signal)
    }
    return () => {
      controller.abort()
      impactRequest.cancel()
      historyRequest.cancel()
    }
  }, [open, formatterId, version, load, impactRequest, historyRequest])

  const onChange = useCallback((next: string) => {
    impactRequest.cancel()
    setChecking(false)
    setContent(next)
    setImpact(null) // any edit invalidates a previous impact check
  }, [impactRequest])

  const save = useCallback(() => {
    setError(null)
    // save to the local draft, not the server — Publish flushes it later
    const key = configKey(formatterId, version)
    if (key === undefined) {
      setError('Pick a version first')
      return
    }
    if (!ready) return false
    const local = draftConfig(key) ?? serverContent
    if (local !== original && local !== content &&
      !window.confirm('Another tab changed this draft. Replace its text with yours?')) return false
    const previous = getDraft().heads[key]
    if (previous !== undefined && previous !== loaded.head &&
      !window.confirm('The published version changed. Rebase this draft on the current version?')) return false
    setConfigDraft(key, content, loaded.head)
    setOriginal(content)
    setSaved(true)
    onSaved?.()
    window.setTimeout(() => setSaved(false), 2000)
    return true
  }, [formatterId, version, content, onSaved, ready, loaded, original, serverContent])

  // store the current edits as a new shadow config (local draft) and switch to it
  const saveShadow = useCallback(() => {
    const name = shadowName.trim()
    const base = baseOf(version)
    if (!ready || !name || !base) return
    const id = newShadowId()
    addDraftShadow({ id, base, name, formatter: formatterId }, content)
    setShadowFormOpen(false)
    setShadowName('')
    setVersion(id) // edit the new shadow from here on
    setShadowSaved(true)
    window.setTimeout(() => setShadowSaved(false), 2000)
    onSaved?.()
  }, [shadowName, version, content, baseOf, onSaved, ready, formatterId])

  const changed = ready && content !== serverContent
  const dirty = ready && content !== original
  const close = useCallback(() => {
    if (!dirty || save()) onClose()
  }, [dirty, save, onClose])

  // Escape closes the drawer, saving the current edits to the draft first (only
  // if there are any, so an unchanged close doesn't create a phantom draft). If
  // the "save as shadow" name popup is open, Escape just dismisses that.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (shadowFormOpen) {
        setShadowFormOpen(false)
        return
      }
      // run before CodeMirror's own Esc handler (which would otherwise eat the
      // first press to clear the cursor) so one Esc always acts
      e.preventDefault()
      e.stopPropagation()
      if (showHistory) {
        setShowHistory(false) // Esc out of the history panel back to the editor
        return
      }
      close()
    }
    // capture phase: handle Esc ahead of the focused editor
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, shadowFormOpen, showHistory, close])

  // ── version history ───────────────────────────────────────────────────────
  const cfgQuery =
    isVersioned(formatterId) && version ? `?version=${encodeURIComponent(version)}` : ''
  const isDraftShadow = !!draftShadow(version)

  const loadHistory = useCallback(async () => {
    const signal = historyRequest.start()
    setHistoryLoading(true)
    try {
      const res = await fetch(`/api/config/${formatterId}/history${cfgQuery}`, { signal })
      const data = await res.json()
      if (signal.aborted) return
      if (!res.ok) throw new Error(data.error ?? 'Cannot load history')
      // newest first
      setHistory([...(data.versions ?? [])].reverse())
      setHistoryHead(data.head ?? 0)
    } catch (e) {
      if (!signal.aborted) setError(String(e))
    } finally {
      if (!signal.aborted) setHistoryLoading(false)
    }
  }, [formatterId, cfgQuery, historyRequest])

  useEffect(() => {
    if (open && showHistory) loadHistory()
  }, [open, showHistory, loadHistory])

  // load an earlier version's content into the editor as a draft (publish to
  // actually roll back on the server — consistent with the draft model)
  const restoreVersion = useCallback(
    async (seq: number) => {
      if (!ready) return
      const signal = historyRequest.start()
      try {
        const res = await fetch(`/api/config/${formatterId}/history/${seq}${cfgQuery}`, { signal })
        const data = await res.json()
        if (signal.aborted) return
        if (!res.ok) throw new Error(data.error ?? 'Failed to load version')
        onChange(data.content)
        setConfigDraft(loaded.key, data.content, loaded.head)
        setOriginal(data.content)
        setShowHistory(false)
        setSaved(true)
        window.setTimeout(() => setSaved(false), 2000)
      } catch (e) {
        if (!signal.aborted) setError(String(e))
      }
    },
    [formatterId, cfgQuery, historyRequest, loaded, ready, onChange],
  )

  const checkImpact = async () => {
    const signal = impactRequest.start()
    setChecking(true)
    setImpact(null)
    setError(null)
    try {
      const cases = await fetchCases(langOf(formatterId), signal)
      const res = await fetch('/api/tests/whatif', {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ formatter: formatterId, cases, config: content,
          version: isDraftShadow ? baseOf(version) : version }),
      })
      const data = await res.json()
      if (signal.aborted) return
      if (!res.ok) throw new Error(data.error ?? 'Impact check failed')
      const errors: string[] = []
      for (const row of data.results) {
        if (row.baseline_error || row.patched_error) {
          errors.push(`${row.name} (${row.baseline_error ? 'live' : 'draft'}): ${row.baseline_error || row.patched_error}`)
        }
      }
      setImpact({ total: data.results.length, errors, nowPass: data.flips.now_pass,
        nowFail: data.flips.now_fail, mutedWouldPass: data.flips.muted_would_pass })
    } catch (e) {
      if (!signal.aborted) setError(String(e))
    } finally {
      if (!signal.aborted) setChecking(false)
    }
  }

  return (
    <>
      {open && <div className="drawer-overlay" onClick={close} />}
      <div className={`config-drawer${open ? ' open' : ''}`}>
        <div className="config-drawer-header">
          {/* pick which formatter's config to edit — one dropdown, grouped by
              language, so it scales to many languages/formatters */}
          <Select
            value={formatterById(formatterId) ? [formatterId] : []}
            onUpdate={([id]) => { if (!dirty || save()) setFormatterId(id) }}
            size="s"
            width={240}
            title="Which formatter's config to edit"
            disablePortal
          >
            {formatterGroups.map(([lang, fs]) => (
              <Select.OptionGroup key={lang} label={languageLabel(lang)}>
                {fs.map((f) => (
                  <Select.Option key={f.id} value={f.id}>
                    {`${f.label} · ${f.config!.filename}`}
                  </Select.Option>
                ))}
              </Select.OptionGroup>
            ))}
          </Select>
          {isVersioned(formatterId) && versions.length > 0 && (
            <Select
              value={version ? [version] : []}
              onUpdate={([v]) => { if (!dirty || save()) setVersion(v) }}
              size="s"
              width={110}
              title="Which version's config to edit"
              // render the menu inside the drawer so it isn't trapped beneath
              // the drawer's stacking layer (the portal layer sits below it)
              disablePortal
              renderSelectedOption={(opt) => <span>{renderVersion(String(opt.value))}</span>}
            >
              {[...versions, ...shadows.map((s) => s.id)].map((v) => (
                <Select.Option key={v} value={v}>
                  {renderVersion(v)}
                </Select.Option>
              ))}
            </Select>
          )}
          <span className="config-drawer-spacer" />
          {shadowSaved && <Text color="positive">shadow saved ✓</Text>}
          {saved && <Text color="positive">draft saved ✓</Text>}
          {isVersioned(formatterId) && (
            // a plain anchored panel (not a portal) so it sits in the drawer's
            // stacking context, above the editor
            <div className="shadow-anchor" ref={shadowBtnRef}>
              <ActionTooltip
                title="Save as shadow config"
                description={`Store these edits as a separate, named config that reuses this ${
                  formatterById(formatterId)?.label ?? formatterId
                } binary but its own ${filenameFor(formatterId)}. It shows up everywhere as a quasi-version — run it and compare it in the matrix next to the real versions. Saved to your local draft; Publish pushes it to the server.`}
              >
                <Button
                  view="action"
                  size="s"
                  onClick={() => setShadowFormOpen((o) => !o)}
                  disabled={!ready || loading || !version}
                  aria-label="Save as shadow config"
                >
                  <Icon data={Ghost} size={16} />
                </Button>
              </ActionTooltip>
              {shadowFormOpen && (
                <div className="shadow-form">
                  <Text variant="caption-2" color="secondary">
                    New shadow config from these edits
                  </Text>
                  <div className="shadow-form-row">
                    <TextInput
                      autoFocus
                      value={shadowName}
                      onUpdate={setShadowName}
                      placeholder="Name, e.g. no-align"
                      size="s"
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') saveShadow()
                        if (e.key === 'Escape') setShadowFormOpen(false)
                      }}
                    />
                    <Button
                      view="action"
                      size="s"
                      onClick={saveShadow}
                      disabled={!ready || !shadowName.trim()}
                    >
                      Save
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
          <Button
            view={showHistory ? 'action' : 'flat'}
            size="s"
            onClick={() => setShowHistory((s) => !s)}
            disabled={!ready || loading || isDraftShadow}
            title={
              isDraftShadow
                ? 'History is available once the shadow config is published'
                : 'Config version history & rollback'
            }
          >
            History
          </Button>
          <Button view="action" size="s" onClick={save} disabled={!ready || loading || showHistory}>
            Save draft
          </Button>
          <Button view="flat" size="s" onClick={close}>
            ✕
          </Button>
        </div>

        {error && (
          <Text color="danger" className="config-drawer-error">
            {error}
          </Text>
        )}

        <div className="config-drawer-body">
          {loading ? (
            <div className="config-drawer-loading">
              <Spin size="m" />
            </div>
          ) : !ready ? (
            <Text color="secondary">Select an available configuration.</Text>
          ) : showHistory ? (
            <div className="config-history">
              {historyLoading ? (
                <div className="config-drawer-loading">
                  <Spin size="m" />
                </div>
              ) : history.length === 0 ? (
                <Text color="secondary">No history yet — the base config is version 0.</Text>
              ) : (
                history.map((v) => (
                  <div key={v.seq} className="config-history-item">
                    <div className="config-history-head">
                      <Text variant="subheader-1">v{v.seq}</Text>
                      {v.seq === historyHead && (
                        <Text color="positive" variant="caption-2">
                          current
                        </Text>
                      )}
                      <Text color="secondary" variant="caption-2">
                        {v.ts ? new Date(v.ts).toLocaleString() : 'base config'}
                        {v.author ? ` · ${v.author}` : ''}
                      </Text>
                      <span className="config-drawer-spacer" />
                      {v.patch && (
                        <Button
                          view="flat"
                          size="xs"
                          onClick={() =>
                            setExpandedSeq((s) => (s === v.seq ? null : v.seq))
                          }
                        >
                          {expandedSeq === v.seq ? 'hide diff' : 'diff'}
                        </Button>
                      )}
                      {v.seq !== historyHead && (
                        <Button
                          view="outlined"
                          size="xs"
                          onClick={() => restoreVersion(v.seq)}
                          title="Load this version into the editor as a draft"
                        >
                          Load
                        </Button>
                      )}
                    </div>
                    {v.message && (
                      <Text color="secondary" variant="caption-2" className="config-history-msg">
                        {v.message}
                      </Text>
                    )}
                    {expandedSeq === v.seq && v.patch && <PatchView patch={v.patch} />}
                  </div>
                ))
              )}
            </div>
          ) : (
            <CodeMirrorEditor
              key={`${formatterId}@${version ?? ''}`}
              value={content}
              language={configSyntaxOf(formatterId)}
              onChange={onChange}
            />
          )}
        </div>

        <div className="config-drawer-foot">
          <div className="config-impact-row">
            <Button
              view="outlined"
              size="s"
              onClick={checkImpact}
              disabled={!ready || checking || !changed}
              title="Run all tests against the live config and this draft to see what flips"
            >
              {checking ? (
                <span className="btn-spin">
                  <Spin size="xs" />
                  Checking
                </span>
              ) : (
                'Check impact'
              )}
            </Button>
            {!changed ? (
              <Text color="secondary" variant="caption-2">
                No changes vs the live config.
              </Text>
            ) : (
              impact && impact.errors.length > 0 ? (
                <details className="impact-errors">
                  <summary>Incomplete: {impact.total - impact.errors.length}/{impact.total} compared · {impact.errors.length} errors</summary>
                  {impact.errors.map((message, index) => <pre key={index}>{message}</pre>)}
                </details>
              ) : impact && (
                <Text variant="caption-2">
                  {impact.total} compared · <span className="impact-pos">+{impact.nowPass.length} fixed</span>
                  {' · '}
                  <span className="impact-neg">−{impact.nowFail.length} broken</span>
                  {impact.mutedWouldPass.length > 0 && (
                    <span className="impact-muted">
                      {' · '}
                      {impact.mutedWouldPass.length} muted would pass
                    </span>
                  )}
                </Text>
              )
            )}
          </div>

          {impact &&
            (impact.nowFail.length > 0 ||
              impact.nowPass.length > 0 ||
              impact.mutedWouldPass.length > 0) && (
              <div className="config-impact-lists">
                {impact.nowFail.length > 0 && (
                  <Text color="secondary" variant="caption-2">
                    <span className="impact-neg">breaks:</span> {impact.nowFail.join(', ')}
                  </Text>
                )}
                {impact.nowPass.length > 0 && (
                  <Text color="secondary" variant="caption-2">
                    <span className="impact-pos">fixes:</span> {impact.nowPass.join(', ')}
                  </Text>
                )}
                {impact.mutedWouldPass.length > 0 && (
                  <Text color="secondary" variant="caption-2">
                    <span className="impact-muted">muted would pass:</span>{' '}
                    {impact.mutedWouldPass.join(', ')}
                  </Text>
                )}
              </div>
            )}

          <Text color="secondary" variant="caption-2">
            Editing {filenameFor(formatterId)}
            {isVersioned(formatterId) && version
              ? (() => {
                  const sh = shadows.find((s) => s.id === version)
                  return sh ? (
                    <>
                      {' '}for shadow config <ShadowLabel>{sh.name}</ShadowLabel> ({sh.base})
                    </>
                  ) : (
                    ` for version ${version}`
                  )
                })()
              : ''}{' '}
            — Save keeps it in your local draft and applies to the next format /
            test run. Publish pushes it to the server.
          </Text>
        </div>
      </div>
    </>
  )
}
