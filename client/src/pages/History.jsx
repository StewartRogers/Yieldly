import { useState, useEffect } from 'react'
import { PenLine, Check, Pencil, X } from 'lucide-react'
import { fmtCurrencyTrim } from '../utils/format'
import { buildPivot, sumPivots, pivotValue, momChange, yearSummary } from '../utils/historyMatrix'
import { Input } from '@/components/ui/input'
import { getValueSnapshots, getCashflowDaily, setValueSnapshot } from '../api/client'
import { sqliteUtcToZoneDate, todayInZone, zonedDateParts } from '../utils/time'

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
const YEAR_SPAN = 6

// "Today" and the current month are B.C. Pacific Time (APP_TIMEZONE), whatever
// timezone the device is in. See utils/time.js.
const todayISO = () => todayInZone()

// Last calendar day of `month` (1-indexed) in `year`, as YYYY-MM-DD.
function monthEndISO(year, month) {
  const d = new Date(year, month, 0)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function fmtPctChange(v) {
  if (v == null) return <span className="dim">—</span>
  const sign = v >= 0 ? '▲' : '▼'
  return <span className={v >= 0 ? 'up' : 'down'}>{sign} {Math.abs(v).toFixed(1)}%</span>
}

function SnapshotCell({ year, month, cell, editable, disabled, onSave }) {
  const [editing, setEditing] = useState(false)
  const [input, setInput]     = useState('')
  const [error, setError]     = useState('')
  const [saving, setSaving]   = useState(false)

  const startEdit = () => {
    if (!editable || disabled) return
    setEditing(true)
    setInput(cell ? String(Math.round(cell.value)) : '')
    setError('')
  }
  const cancel = () => { setEditing(false); setError('') }

  const save = async (e) => {
    e.preventDefault()
    const raw   = input.trim()
    const value = parseFloat(raw.replace(/[$,\s]/g, ''))
    if (raw === '' || isNaN(value) || value < 0) { setError('Invalid number'); return }
    setSaving(true)
    try {
      await onSave(year, month, value)
      setEditing(false)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  // This guard MUST come before the `editing` branch. `editing` is local state,
  // so when the parent turns editing off — clicking "Done", or switching
  // portfolio (which sets editMode false) — an already-open cell used to stay
  // open. handleSave resolves the target from the *current* selection, so
  // typing into that stale input wrote the value into the wrong portfolio.
  if (!editable || disabled) {
    return <td className="num">{cell ? fmtCurrencyTrim(cell.value) : '—'}</td>
  }

  if (editing) {
    return (
      <td style={{ textAlign: 'right' }}>
        <form className="cash-inline-form" onSubmit={save}>
          <Input className="h-7 w-24 text-right tabular-nums" type="text" inputMode="decimal"
            aria-label={`Portfolio value for ${MONTHS[month - 1]} ${year}`}
            value={input} onChange={e => setInput(e.target.value)} placeholder="Value" autoFocus disabled={saving} />
          <button type="submit" className="tc-btn sm ghost" title="Save" style={{ padding: '0 6px' }}><Check size={13} /></button>
          <button type="button" className="tc-btn sm ghost" onClick={cancel} title="Cancel" style={{ padding: '0 6px' }}>✕</button>
          {error && <span className="text-destructive text-xs">{error}</span>}
        </form>
      </td>
    )
  }

  return (
    <td
      className="num cursor-pointer select-none"
      onClick={startEdit}
      title={cell ? 'Click to correct this value' : 'Click to add a value'}
    >
      <span className="editable num">
        {cell ? fmtCurrencyTrim(cell.value) : '—'}
        {cell?.source === 'manual' && <sup title="Manually entered" style={{ marginLeft: 2, color: 'var(--tc-muted)' }}>*</sup>}
        <span className="pen"><PenLine size={10} /></span>
      </span>
    </td>
  )
}

// Signed whole dollars, for amounts that can go either way: "+$1,200", "−$300".
function fmtSignedTrim(v) {
  if (v == null) return '—'
  const n = Math.trunc(v)
  return n === 0 ? '$0' : `${n < 0 ? '−' : '+'}${fmtCurrencyTrim(Math.abs(n))}`
}

// Widest formatted cell text across the whole matrix (values + headers),
// used to size every data column identically to the narrowest fit.
function measureColCh(pivot, years, summaries) {
  let maxLen = 'MoM %'.length
  years.forEach((y, i) => {
    maxLen = Math.max(maxLen, String(y).length)
    for (let m = 1; m <= 12; m++) {
      const v = pivotValue(pivot, y, m)
      if (v != null) maxLen = Math.max(maxLen, fmtCurrencyTrim(v).length)
      const pct = momChange(pivot, y, m)
      if (pct != null) maxLen = Math.max(maxLen, (Math.abs(pct).toFixed(1) + '%').length + 2)
    }
    const s = summaries[i]
    maxLen = Math.max(maxLen,
      fmtCurrencyTrim(s.total).length,
      fmtCurrencyTrim(s.opening).length + (s.lateStarts.length ? 1 : 0),
      fmtSignedTrim(s.netFlow).length,
      fmtSignedTrim(s.growth).length)
    if (s.pct != null) maxLen = Math.max(maxLen, (Math.abs(s.pct).toFixed(1) + '%').length + 2)
  })
  return maxLen + 8
}

function OpeningCell({ summary }) {
  const { opening, lateStarts } = summary
  const title = lateStarts.map(l => `${l.code}: counted from ${MONTHS[l.month - 1]}`).join(', ')
  return (
    <td className="num" title={title || undefined}>
      {fmtCurrencyTrim(opening)}
      {lateStarts.length > 0 && <sup style={{ marginLeft: 2, color: 'var(--tc-muted)' }}>†</sup>}
    </td>
  )
}

function ValueMatrix({ pivot, accounts, editable, onSave }) {
  const { year: currentYear, month: currentMonth } = zonedDateParts()

  const years = Array.from({ length: YEAR_SPAN }, (_, i) => currentYear - YEAR_SPAN + 1 + i)
  const lastYear = years[years.length - 1]

  const summaries = years.map(y => yearSummary(accounts, y, currentYear, currentMonth))
  const colCh = measureColCh(pivot, years, summaries)
  const colStyle = { width: `${colCh}ch`, minWidth: `${colCh}ch`, maxWidth: `${colCh}ch` }
  const labelCh = 'Opening balance'.length + 6
  const labelStyle = { width: `${labelCh}ch`, minWidth: `${labelCh}ch` }

  return (
    <div className="tbl-wrap no-inner-scroll">
      <table className="tbl matrix">
        <colgroup>
          <col style={labelStyle} />
          {years.map(y => <col key={y} style={colStyle} />)}
          <col style={colStyle} />
        </colgroup>
        <thead>
          <tr>
            <th>Month</th>
            {years.map(y => <th key={y}>{y}</th>)}
            <th>MoM %</th>
          </tr>
        </thead>
        <tbody>
          {MONTHS.map((label, i) => {
            const m = i + 1
            return (
              <tr key={label}>
                <td>{label}</td>
                {years.map(y => {
                  const isFuture = y > currentYear || (y === currentYear && m > currentMonth)
                  return (
                    <SnapshotCell
                      key={y}
                      year={y}
                      month={m}
                      cell={pivot[y]?.[m] || null}
                      editable={editable}
                      disabled={isFuture}
                      onSave={onSave}
                    />
                  )
                })}
                <td className="num">{fmtPctChange(momChange(pivot, lastYear, m))}</td>
              </tr>
            )
          })}
          <tr className="total">
            <td>Total</td>
            {summaries.map((s, i) => <td key={years[i]} className="num">{fmtCurrencyTrim(s.total)}</td>)}
            <td className="num dim">—</td>
          </tr>
          <tr className="total">
            <td>Opening balance</td>
            {summaries.map((s, i) => <OpeningCell key={years[i]} summary={s} />)}
            <td className="num dim">—</td>
          </tr>
          <tr className="total">
            <td>Net cash flow</td>
            {summaries.map((s, i) => <td key={years[i]} className="num">{fmtSignedTrim(s.netFlow)}</td>)}
            <td className="num dim">—</td>
          </tr>
          <tr className="total">
            <td>Growth</td>
            {summaries.map((s, i) => <td key={years[i]} className="num">{fmtSignedTrim(s.growth)}</td>)}
            <td className="num dim">—</td>
          </tr>
          <tr className="total">
            <td>YoY %</td>
            {summaries.map((s, i) => <td key={years[i]} className="num">{fmtPctChange(s.pct)}</td>)}
            <td className="num dim">—</td>
          </tr>
        </tbody>
      </table>
    </div>
  )
}

export default function History({ portfolios = [] }) {
  const [snapshots, setSnapshots]       = useState(null)
  const [cashflow, setCashflow]         = useState([])
  const [selected, setSelected]         = useState('ALL')
  const [editMode, setEditMode]         = useState(false)

  const [error, setError] = useState('')

  const load = () => {
    // Without an error state a failed fetch left `snapshots` null forever and
    // the card showed "Loading…" indefinitely, with the only clue in devtools.
    getValueSnapshots().then(setSnapshots).catch(e => setError(e.message || 'Could not load value history'))
    getCashflowDaily().then(setCashflow).catch(e => setError(e.message || 'Could not load cash flow'))
  }

  useEffect(() => { load() }, [])

  const codes = portfolios.map(p => ({ code: p.code, label: p.name || p.code }))
  const portfolioIdByCode = {}
  portfolios.forEach(p => { portfolioIdByCode[p.code] = p.id })
  const pills = [{ code: 'ALL', label: 'All' }, ...codes]

  const rowsByCode = {}
  ;(snapshots || []).forEach(s => {
    if (!rowsByCode[s.portfolio_code]) rowsByCode[s.portfolio_code] = []
    rowsByCode[s.portfolio_code].push(s)
  })

  const pivotByCode = {}
  Object.entries(rowsByCode).forEach(([code, rows]) => { pivotByCode[code] = buildPivot(rows) })

  const selectedCodes = selected === 'ALL' ? codes.map(c => c.code) : [selected]
  const pivot = selected === 'ALL'
    ? sumPivots(selectedCodes.map(c => pivotByCode[c] || {}))
    : (pivotByCode[selected] || {})

  const accounts = portfolios
    .filter(p => selectedCodes.includes(p.code))
    .map(p => ({
      code: p.code,
      pivot: pivotByCode[p.code] || {},
      flows: cashflow.filter(c => c.portfolio_code === p.code),
      archivedYear: p.archived_at ? Number(sqliteUtcToZoneDate(p.archived_at).slice(0, 4)) : null,
    }))

  const handleSave = async (year, month, value) => {
    const portfolioId = portfolioIdByCode[selected]
    if (!portfolioId) return
    const now = zonedDateParts()
    const cell = pivot[year]?.[month]
    const isCurrentMonth = year === now.year && month === now.month
    const targetDate = cell?.date || (isCurrentMonth ? todayISO() : monthEndISO(year, month))
    await setValueSnapshot(portfolioId, targetDate, value)
    setError('')
    load()
  }

  return (
    <div>
      {/* ── Page head ── */}
      <div className="page-head">
        <div>
          <div className="eyebrow">Portfolio value</div>
          <div className="page-title mt2">End-of-month value by year</div>
          <div className="page-sub">Daily snapshot · end-of-month for closed months, latest for the current month</div>
        </div>
        <div className="pills">
          {pills.map(p => (
            <button
              key={p.code}
              className={`pill${selected === p.code ? ' active' : ''}`}
              onClick={() => { setSelected(p.code); setEditMode(false) }}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {/* ── Value matrix ── */}
      <div className="tc-card">
        <div className="tc-card-head">
          <div className="t">Value by month</div>
          <div className="row" style={{ gap: 12 }}>
            <div className="a">CAD</div>
            {selected !== 'ALL' && (
              <button
                type="button"
                className={`tc-btn sm${editMode ? '' : ' ghost'}`}
                onClick={() => setEditMode(v => !v)}
              >
                {editMode ? <><X size={13} /> Done</> : <><Pencil size={13} /> Edit</>}
              </button>
            )}
          </div>
        </div>
        {error && (
          <div style={{ padding: '16px 20px' }}>
            <p className="text-destructive text-sm">{error}</p>
            <button type="button" className="tc-btn sm ghost mt2" onClick={() => { setError(''); load() }}>Try again</button>
          </div>
        )}
        {!error && snapshots === null && (
          <p className="muted-txt text-sm" style={{ padding: '16px 20px' }}>Loading…</p>
        )}
        {!error && snapshots !== null && (
          // Keyed on the selected portfolio so switching remounts the matrix and
          // discards any half-finished cell edit rather than carrying it over.
          <ValueMatrix key={selected} pivot={pivot} accounts={accounts} editable={selected !== 'ALL' && editMode} onSave={handleSave} />
        )}
      </div>

      <div className="row between" style={{ flexWrap: 'wrap', gap: 18, marginTop: 12 }}>
        <span className="note">
          <PenLine size={11} />
          {selected === 'ALL'
            ? ' Switch to a single portfolio to edit values'
            : editMode ? ' Click a cell to backfill or correct a value' : ' Click Edit to backfill or correct values'}
        </span>
        <span className="note">* manually entered</span>
        <span className="note" style={{ flexBasis: '100%' }}>
          Growth = total − opening balance − net cash flow. YoY % = growth ÷ opening balance. Contributions and transfers in are not counted as growth; withdrawals and transfers out are not counted as losses.
        </span>
        <span className="note" style={{ flexBasis: '100%' }}>
          † No balance the previous December, so growth is counted from the first month on record. Net cash flow covers the same period.
        </span>
      </div>
    </div>
  )
}
