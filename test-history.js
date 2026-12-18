'use strict';

/**
 * Yieldly History-Matrix Test Suite
 *
 * Covers the pure aggregation math behind the History page's value matrix
 * (client/src/utils/historyMatrix.js): pivot building, cross-portfolio
 * summing, month-over-month %, and the annual summary (total, opening balance,
 * net cash flow, growth). No DB, no server — plain function calls.
 *
 * historyMatrix.js is an ES module (client/ is "type": "module"), so it's
 * loaded here via dynamic import() from this CommonJS script.
 *
 * Usage:  node test-history.js
 */

let passed = 0, failed = 0;

function check(label, actual, expected, tolerance = 0.005) {
  const ok = Math.abs(actual - expected) <= tolerance;
  if (ok) {
    console.log(`  ✓  ${label}`);
    passed++;
  } else {
    console.error(`  ✗  ${label}`);
    console.error(`       expected ${expected}, got ${actual}`);
    failed++;
  }
}

function checkEq(label, actual, expected) {
  const ok = actual === expected;
  if (ok) {
    console.log(`  ✓  ${label}`);
    passed++;
  } else {
    console.error(`  ✗  ${label}`);
    console.error(`       expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    failed++;
  }
}

function section(title) { const pad = Math.max(2, 50 - title.length); console.log(`\n── ${title} ${'─'.repeat(pad)}`); }

async function main() {
  const { buildPivot, sumPivots, pivotValue, momChange, yearSummary } =
    await import('./client/src/utils/historyMatrix.js');

  // ─── buildPivot ─────────────────────────────────────────────────────────
  section('1. buildPivot — keeps the latest snapshot per year-month');
  {
    const pivot = buildPivot([
      { date: '2025-03-10', total_value: 100, source: 'cron' },
      { date: '2025-03-31', total_value: 110, source: 'cron' },
      { date: '2025-03-15', total_value: 999, source: 'manual' }, // earlier date, must lose
    ]);
    check('keeps latest-dated value for the month', pivot[2025][3].value, 110);
    checkEq('keeps the date of the winning row', pivot[2025][3].date, '2025-03-31');
    checkEq('keeps the source of the winning row', pivot[2025][3].source, 'cron');
  }

  section('2. buildPivot — separates years and months');
  {
    const pivot = buildPivot([
      { date: '2024-12-31', total_value: 500, source: 'cron' },
      { date: '2025-01-31', total_value: 520, source: 'cron' },
    ]);
    check('2024-12 recorded', pivot[2024][12].value, 500);
    check('2025-01 recorded', pivot[2025][1].value, 520);
    checkEq('no cross-contamination into 2025-12', pivot[2025][12], undefined);
  }

  section('3. buildPivot — empty input');
  {
    checkEq('empty rows → empty pivot', JSON.stringify(buildPivot([])), '{}');
  }

  // ─── sumPivots ──────────────────────────────────────────────────────────
  section('4. sumPivots — cell-wise sum across portfolios');
  {
    const a = buildPivot([{ date: '2025-06-30', total_value: 100, source: 'cron' }]);
    const b = buildPivot([{ date: '2025-06-30', total_value: 250, source: 'cron' }]);
    const summed = sumPivots([a, b]);
    check('sums both portfolios for the same month', summed[2025][6].value, 350);
  }

  section('5. sumPivots — a portfolio missing data contributes 0, not null');
  {
    const a = buildPivot([{ date: '2025-06-30', total_value: 100, source: 'cron' }]);
    const b = buildPivot([{ date: '2025-07-31', total_value: 999, source: 'cron' }]); // no June row
    const summed = sumPivots([a, b]);
    check('June total is just portfolio a\'s value', summed[2025][6].value, 100);
    check('July total is just portfolio b\'s value', summed[2025][7].value, 999);
  }

  section('6. sumPivots — empty pivot list');
  {
    checkEq('no pivots → empty result', JSON.stringify(sumPivots([])), '{}');
  }

  // ─── pivotValue ─────────────────────────────────────────────────────────
  section('7. pivotValue — null-safe lookups');
  {
    const pivot = buildPivot([{ date: '2025-05-31', total_value: 42, source: 'cron' }]);
    check('existing cell', pivotValue(pivot, 2025, 5), 42);
    checkEq('missing month → null', pivotValue(pivot, 2025, 6), null);
    checkEq('missing year → null', pivotValue(pivot, 2020, 5), null);
    checkEq('undefined pivot → null (optional chaining)', pivotValue(undefined, 2025, 5), null);
  }

  // ─── momChange ──────────────────────────────────────────────────────────
  section('8. momChange — plain month-over-month');
  {
    const pivot = buildPivot([
      { date: '2025-04-30', total_value: 100, source: 'cron' },
      { date: '2025-05-31', total_value: 110, source: 'cron' },
    ]);
    check('May up 10% vs April', momChange(pivot, 2025, 5), 10);
  }

  section('9. momChange — January wraps to prior December');
  {
    const pivot = buildPivot([
      { date: '2024-12-31', total_value: 200, source: 'cron' },
      { date: '2025-01-31', total_value: 150, source: 'cron' },
    ]);
    check('Jan 2025 down 25% vs Dec 2024', momChange(pivot, 2025, 1), -25);
  }

  section('10. momChange — missing data and division by zero return null');
  {
    const pivot = buildPivot([
      { date: '2025-05-31', total_value: 0, source: 'cron' },
      { date: '2025-06-30', total_value: 50, source: 'cron' },
    ]);
    checkEq('no current-month value → null', momChange(pivot, 2025, 3), null);
    checkEq('no prior-month value → null', momChange(pivot, 2025, 1), null);
    checkEq('prior value of 0 → null (avoid Infinity)', momChange(pivot, 2025, 6), null);
  }

  // ─── yearSummary ────────────────────────────────────────────────────────
  // acct('A', { '2025-12-31': 100 }, [['2026-03-01', 5]]) — flows are
  // [date, net, transfer_net = 0].
  const acct = (code, values, flows = [], archivedYear = null) => ({
    code,
    archivedYear,
    pivot: buildPivot(Object.entries(values).map(([date, total_value]) => ({ date, total_value, source: 'cron' }))),
    flows: flows.map(([date, net, transfer_net = 0]) => ({ date, net, transfer_net })),
  });
  // "Now" is December 2026 unless a case says otherwise.
  const year = (accounts, y = 2026, cy = 2026, cm = 12) => yearSummary(accounts, y, cy, cm);

  section('11. yearSummary — contributions and transfers in are not growth');
  {
    // 100 -> 120 with 5 contributed and 5 transferred in is +10%.
    const s = year([acct('A', { '2025-12-31': 100, '2026-12-17': 120 }, [['2026-03-01', 5], ['2026-06-01', 5, 5]])]);
    check('total', s.total, 120);
    check('opening', s.opening, 100);
    check('net flow', s.netFlow, 10);
    check('growth $', s.growth, 10);
    check('growth %', s.pct, 10);
  }

  section('12. yearSummary — withdrawals and transfers out are not losses');
  {
    // 100 -> 80 after taking out 30: the investments made 10.
    const s = year([acct('A', { '2025-12-31': 100, '2026-12-17': 80 }, [['2026-03-01', -20], ['2026-06-01', -10, -10]])]);
    check('net flow', s.netFlow, -30);
    check('growth $', s.growth, 10);
    check('growth %', s.pct, 10);
  }

  section('13. yearSummary — no prior balance: counted from the first month');
  {
    const s = year([acct('A', { '2026-04-30': 100, '2026-12-17': 110 }, [['2026-04-10', 100]])]);
    check('opening is April', s.opening, 100);
    check('the deposit that opened the account is already in April', s.netFlow, 0);
    check('growth %', s.pct, 10);
    checkEq('start month reported', JSON.stringify(s.lateStarts), '[{"code":"A","month":4}]');

    const topUp = year([acct('A', { '2026-04-30': 100, '2026-12-17': 135 }, [['2026-04-10', 100], ['2026-07-02', 25]])]);
    check('a later deposit is still subtracted', topUp.growth, 10);

    const zeroDec = year([acct('A', { '2025-12-31': 0, '2026-01-31': 0, '2026-04-30': 100, '2026-12-17': 110 })]);
    check('$0 December/January count as no balance', zeroDec.opening, 100);
  }

  section('14. yearSummary — All: a new account adds its growth, not its balance');
  {
    const a = acct('A', { '2025-12-31': 100, '2026-04-30': 104, '2026-12-17': 110 });
    const b = acct('B', { '2026-04-30': 100, '2026-12-17': 110 }, [['2026-04-10', 100]]);
    const s = year([a, b]);
    check('total', s.total, 220);
    check('growth is +20, not +120', s.growth, 20);
    check('opening = 100 + 100', s.opening, 200);
    check('growth %', s.pct, 10);
    check('rows reconcile', s.total - s.opening - s.netFlow, s.growth);
  }

  section('15. yearSummary — All: new account funded from an existing one');
  {
    // 60 of A's 100 moves to B in April. Only 100 was ever invested, so +20 is +20%.
    const a = acct('A', { '2025-12-31': 100, '2026-12-17': 50 }, [['2026-04-10', -60, -60]]);
    const b = acct('B', { '2026-04-30': 60, '2026-12-17': 70 }, [['2026-04-10', 60, 60]]);
    const s = year([a, b]);
    check('moved money is not counted twice in the opening', s.opening, 100);
    check('transfer legs cancel', s.netFlow, 0);
    check('growth $', s.growth, 20);
    check('growth %', s.pct, 20);
    check('A alone', year([a]).growth, 10);
    check('B alone: opening keeps the transferred money', year([b]).opening, 60);
    check('B alone', year([b]).growth, 10);
  }

  section('16. yearSummary — flows are matched to snapshot dates');
  {
    const s = year([acct('A', { '2025-12-31': 100, '2026-11-30': 110 },
      [['2025-12-31', 40], ['2026-12-02', 50]])]);
    check('on the opening date → already in it; after the latest snapshot → not in it yet', s.netFlow, 0);
    check('growth %', s.pct, 10);
    check('a flow on the closing date counts',
      year([acct('A', { '2025-12-31': 100, '2026-11-30': 110 }, [['2026-11-30', 10]])]).growth, 0);
  }

  section('17. yearSummary — closing value');
  {
    const a = acct('A', { '2024-12-31': 400, '2025-06-30': 999, '2025-12-31': 500, '2026-05-31': 640 });
    check('closed year uses December', year([a], 2025, 2026, 7).total, 500);
    check('closed year %', year([a], 2025, 2026, 7).pct, 25);
    check('current year walks back to the latest month', year([a], 2026, 2026, 7).total, 640);
    check('current year is YTD vs December', year([a], 2026, 2026, 7).pct, 28);
    const noDec = acct('B', { '2024-12-31': 100, '2025-06-30': 999 });
    checkEq('closed year with no December → null total', year([noDec], 2025).total, null);
    checkEq('closed year with no December → null growth', year([noDec], 2025).growth, null);
    check('All: an account missing this month uses its latest value',
      year([acct('A', { '2025-12-31': 100, '2026-12-17': 110 }), acct('B', { '2025-12-31': 100, '2026-11-30': 105 })]).growth, 15);
  }

  section('18. yearSummary — archived account');
  {
    // Emptied in May; its last snapshot predates the withdrawal.
    const gone = acct('OLD', { '2025-12-31': 100, '2026-04-30': 108 }, [['2026-05-01', -108]], 2026);
    const s = year([gone]);
    check('closes at 0', s.total, 0);
    check('growth before it was emptied is kept', s.growth, 8);
    check('All includes it', year([gone, acct('A', { '2025-12-31': 100, '2026-12-17': 110 })]).growth, 18);
    checkEq('nothing after the year it was archived', year([gone], 2027, 2027, 3).total, null);
  }

  section('19. yearSummary — nothing to compare');
  {
    checkEq('no data → null total', year([acct('A', {})]).total, null);
    checkEq('no accounts → null growth', year([]).growth, null);
    const single = year([acct('A', { '2026-12-17': 100 })]);
    check('one snapshot: opening known', single.opening, 100);
    checkEq('one snapshot: no growth yet', single.growth, null);
    checkEq('one snapshot: no % yet', single.pct, null);
  }

  // ─── Summary ────────────────────────────────────────────────────────────
  const total = passed + failed;
  console.log(`\n${'═'.repeat(58)}`);
  console.log(`  ${total} tests   ${passed} passed   ${failed} failed`);
  console.log(`${'═'.repeat(58)}\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
