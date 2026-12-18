// Pure aggregation math for the History page's value matrix. No React/DOM
// dependency, so this is unit-tested directly from test-history.js at the
// repo root (see that file for why: it's the only client-side logic with
// real edge cases — Jan-wraps to prior Dec, missing months, div-by-zero,
// current-year YTD walk-back).

// Per-portfolio pivot: {year: {month: {value, date, source}}} — each cell is
// the LATEST snapshot dated within that year-month (not carried forward from
// a prior month), so a month with no data renders blank. This single rule
// gives end-of-month values for closed months and "latest so far" for the
// current month, with no special-casing.
export function buildPivot(rows) {
  const pivot = {}
  for (const r of rows) {
    const [y, m] = r.date.split('-').map(Number)
    if (!pivot[y]) pivot[y] = {}
    const existing = pivot[y][m]
    if (!existing || r.date > existing.date) {
      pivot[y][m] = { value: r.total_value, date: r.date, source: r.source }
    }
  }
  return pivot
}

// Sum per-portfolio pivots cell-wise for the "All" view. A portfolio with no
// data for a given month simply contributes 0 to that month's total.
export function sumPivots(pivots) {
  const all = {}
  pivots.forEach(pivot => {
    Object.entries(pivot).forEach(([y, months]) => {
      if (!all[y]) all[y] = {}
      Object.entries(months).forEach(([m, cell]) => {
        if (!all[y][m]) all[y][m] = { value: 0, date: null, source: 'mixed' }
        all[y][m].value += cell.value
        if (!all[y][m].date || cell.date > all[y][m].date) all[y][m].date = cell.date
      })
    })
  })
  return all
}

export function pivotValue(pivot, year, month) {
  return pivot?.[year]?.[month]?.value ?? null
}

// Month-over-month % change for `year`/`month`, looking back to December of
// the prior year when `month` is January.
export function momChange(pivot, year, month) {
  const cur = pivotValue(pivot, year, month)
  const prevYear  = month === 1 ? year - 1 : year
  const prevMonth = month === 1 ? 12 : month - 1
  const prev = pivotValue(pivot, prevYear, prevMonth)
  if (cur == null || prev == null || prev === 0) return null
  return ((cur - prev) / prev) * 100
}

// The snapshot that closes `year`: December's for a closed year, the latest so
// far (walking back from the current month) for `currentYear`. An account
// archived during `year` closed at 0 — archiving requires it to be empty, and
// the cron stops recording it, so its last snapshot can predate the final
// withdrawal. It has no closing value in any later year.
function closingCell(account, year, currentYear, currentMonth) {
  const { pivot, archivedYear } = account
  if (archivedYear && year > archivedYear) return null
  if (archivedYear === year) return { value: 0, date: `${year}-12-31` }
  if (year < currentYear) return pivot[year]?.[12] ?? null
  for (let m = currentMonth; m >= 1; m--) {
    if (pivot[year]?.[m]) return pivot[year][m]
  }
  return null
}

// What `year`'s growth is measured from: last December's balance or, when
// there isn't one, the first month of `year` with a balance (`firstMonth`).
function openingCell(account, year) {
  const prior = account.pivot[year - 1]?.[12]
  if (prior && prior.value > 0) return { ...prior, firstMonth: null }
  for (let m = 1; m <= 12; m++) {
    const cell = account.pivot[year]?.[m]
    if (cell && cell.value > 0) return { ...cell, firstMonth: m }
  }
  return null
}

// Annual figures for one account, or several combined (the "All" view).
//
//   account = { code, pivot, flows: [{ date, net, transfer_net }], archivedYear }
//
// Each account is worked out on its own and then added up, because accounts
// can start from different dates: a new account contributes only its growth
// since its first month, not its whole balance.
//
//   growth = total - opening - netFlow        pct = growth / opening
//
// netFlow is money in (contributions, transfers in) minus money out
// (withdrawals, transfers out), so a withdrawal is added back rather than
// counted as a loss. Only flows dated after the opening snapshot and up to the
// closing one count: anything earlier is already in the opening balance, and
// anything later isn't in the total yet.
export function yearSummary(accounts, year, currentYear, currentMonth) {
  const out = { total: null, opening: null, netFlow: null, growth: null, pct: null, lateStarts: [] }
  let measurable = false

  for (const account of accounts) {
    const end = closingCell(account, year, currentYear, currentMonth)
    if (!end) continue
    out.total = (out.total ?? 0) + end.value

    const start = openingCell(account, year)
    if (!start) continue
    let opening = start.value
    let netFlow = 0
    let seeded  = 0
    for (const f of account.flows) {
      if (f.date > start.date) {
        if (f.date <= end.date) netFlow += f.net
      } else if (start.firstMonth && f.date >= `${year}-01-01`) {
        seeded += f.transfer_net
      }
    }
    // A new account funded from another of these accounts holds money that is
    // already in the other one's opening balance. Count it as a transfer in,
    // which cancels the other leg, or the combined opening balance would
    // include it twice and halve the percentage.
    if (start.firstMonth && accounts.length > 1) {
      opening -= seeded
      netFlow += seeded
    }
    if (start.firstMonth) out.lateStarts.push({ code: account.code, month: start.firstMonth })
    if (start.date !== end.date) measurable = true
    out.opening = (out.opening ?? 0) + opening
    out.netFlow = (out.netFlow ?? 0) + netFlow
  }

  // With only a single snapshot to go on there is nothing to compare yet.
  if (measurable) {
    out.growth = out.total - out.opening - out.netFlow
    if (out.opening > 0) out.pct = (out.growth / out.opening) * 100
  }
  return out
}
