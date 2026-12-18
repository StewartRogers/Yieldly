'use strict';

/**
 * Yieldly Authentication Test Suite
 *
 * Drives the REAL Express app (app.js / createApp) against an in-memory libSQL
 * database (database.js / createDb ':memory:'). This is the suite that exercises
 * the real async stack: the libSQL schema/migrations, the route handlers, the
 * auth guard, and stateless JWT cookies. No hand-copied schema or routes.
 *
 * Usage:  node test-auth.js
 */

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createApp } = require('./app');
const { createDb } = require('./database');

const SESSION_SECRET = crypto.randomBytes(16).toString('hex');

// libSQL ':memory:' is per-connection — an interactive transaction can open a
// fresh empty in-memory DB. Back each test app with a unique temp file so all
// connections share one database (mirrors local `file:` / remote Turso, where
// this is a non-issue). Tracked for cleanup on exit.
const tempDbFiles = [];
function tempDbUrl() {
  const file = path.join(os.tmpdir(), `yieldly-test-${crypto.randomBytes(6).toString('hex')}.db`);
  tempDbFiles.push(file);
  return `file:${file}`;
}
function cleanupTempDbs() {
  for (const f of tempDbFiles) {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(f + suffix); } catch { /* ignore */ }
    }
  }
}

// ─── HTTP helpers ────────────────────────────────────────────────────────────

let BASE;

function req(method, path, body, cookie, base = BASE, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, base);
    const opts = { method, hostname: url.hostname, port: url.port, path: url.pathname, headers: { ...extraHeaders } };
    if (body) {
      const payload = JSON.stringify(body);
      opts.headers['Content-Type'] = 'application/json';
      opts.headers['Content-Length'] = Buffer.byteLength(payload);
      opts._body = payload;
    }
    if (cookie) opts.headers['Cookie'] = cookie;

    const r = http.request(opts, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        const setCookie = res.headers['set-cookie'];
        let parsed;
        try { parsed = JSON.parse(data); } catch { parsed = data; }
        resolve({ status: res.statusCode, body: parsed, cookie: setCookie });
      });
    });
    r.on('error', reject);
    if (opts._body) r.write(opts._body);
    r.end();
  });
}

// Extract the JWT auth cookie (token=...) from a Set-Cookie header list.
function extractToken(setCookieHeaders) {
  if (!setCookieHeaders) return null;
  for (const h of setCookieHeaders) {
    const m = h.match(/(?:^|\s)token=([^;]+)/);
    if (m && m[1] && m[1] !== '') return `token=${m[1]}`;
  }
  return null;
}

// ─── Assertion helpers (same style as test.js) ───────────────────────────────

let passed = 0, failed = 0;

function check(label, actual, expected, tolerance = 0.005) {
  const ok = Math.abs(actual - expected) <= tolerance;
  if (ok) { console.log(`  ✓  ${label}`); passed++; }
  else { console.error(`  ✗  ${label}\n       expected ${expected}, got ${actual}`); failed++; }
}

function checkEq(label, actual, expected) {
  const ok = actual === expected;
  if (ok) { console.log(`  ✓  ${label}`); passed++; }
  else { console.error(`  ✗  ${label}\n       expected "${expected}", got "${actual}"`); failed++; }
}

function checkTruthy(label, actual) {
  if (actual) { console.log(`  ✓  ${label}`); passed++; }
  else { console.error(`  ✗  ${label}\n       expected truthy, got "${actual}"`); failed++; }
}

function section(title) { const pad = Math.max(2, 50 - title.length); console.log(`\n── ${title} ${'─'.repeat(pad)}`); }

// Boot an app+server over a fresh in-memory libSQL DB. Returns { base, close }.
async function bootApp(options = {}) {
  const db = await createDb(tempDbUrl());
  const app = createApp(db, { sessionSecret: SESSION_SECRET, ...options });
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, () => {
      const { port } = server.address();
      resolve({ base: `http://127.0.0.1:${port}`, close: () => server.close(), db });
    });
  });
}

// ─── Test runner ─────────────────────────────────────────────────────────────

async function run() {

  // ── 1. Session check on fresh DB (needsSetup) ──────────────────────────────
  section('1. Session – fresh DB returns needsSetup');
  {
    const r = await req('GET', '/api/auth/session');
    checkEq('status = 200', r.status, 200);
    checkEq('authenticated = false', r.body.authenticated, false);
    checkEq('needsSetup = true', r.body.needsSetup, true);
  }

  // ── 2. Protected route rejects unauthenticated request ─────────────────────
  section('2. Auth guard – 401 without token');
  {
    const r = await req('GET', '/api/portfolios');
    checkEq('status = 401', r.status, 401);
    checkEq('error message', r.body.error, 'Authentication required');
  }

  // ── 3. Setup validation ────────────────────────────────────────────────────
  section('3. Setup – input validation');
  {
    const r1 = await req('POST', '/api/auth/setup', { username: 'a', password: 'longpassword' });
    checkEq('short username → 400', r1.status, 400);

    const r2 = await req('POST', '/api/auth/setup', { username: 'admin', password: 'short' });
    checkEq('short password → 400', r2.status, 400);

    const r3 = await req('POST', '/api/auth/setup', { password: 'longpassword' });
    checkEq('missing username → 400', r3.status, 400);

    const r4 = await req('POST', '/api/auth/setup', { username: 'admin' });
    checkEq('missing password → 400', r4.status, 400);
  }

  // ── 4. Successful setup ────────────────────────────────────────────────────
  section('4. Setup – create superuser');
  {
    const r = await req('POST', '/api/auth/setup', { username: 'admin', password: 'testpass123' });
    checkEq('status = 200', r.status, 200);
    checkEq('success = true', r.body.success, true);
    checkEq('username returned', r.body.user.username, 'admin');
    checkTruthy('user id returned', r.body.user.id);
    checkTruthy('auth cookie set', extractToken(r.cookie));
  }

  // ── 5. Setup rejects when user already exists ──────────────────────────────
  section('5. Setup – blocked after user exists');
  {
    const r = await req('POST', '/api/auth/setup', { username: 'hacker', password: 'longpassword' });
    checkEq('status = 403', r.status, 403);
    checkEq('error message', r.body.error, 'Setup already completed');
  }

  // ── 6. Session check after setup (needsSetup = false) ──────────────────────
  section('6. Session – needsSetup false after user exists');
  {
    const r = await req('GET', '/api/auth/session');
    checkEq('needsSetup = false', r.body.needsSetup, false);
    checkEq('authenticated = false (no cookie sent)', r.body.authenticated, false);
  }

  // ── 7. Login validation ────────────────────────────────────────────────────
  section('7. Login – input validation');
  {
    const r1 = await req('POST', '/api/auth/login', { username: 'admin' });
    checkEq('missing password → 400', r1.status, 400);

    const r2 = await req('POST', '/api/auth/login', { password: 'testpass123' });
    checkEq('missing username → 400', r2.status, 400);
  }

  // ── 8. Login with wrong credentials ────────────────────────────────────────
  section('8. Login – wrong credentials');
  {
    const r1 = await req('POST', '/api/auth/login', { username: 'admin', password: 'wrongpassword' });
    checkEq('wrong password → 401', r1.status, 401);
    checkEq('error message', r1.body.error, 'Invalid username or password');

    const r2 = await req('POST', '/api/auth/login', { username: 'nobody', password: 'testpass123' });
    checkEq('wrong username → 401', r2.status, 401);
  }

  // ── 9. Successful login ────────────────────────────────────────────────────
  section('9. Login – correct credentials');
  let authCookie;
  {
    const r = await req('POST', '/api/auth/login', { username: 'admin', password: 'testpass123' });
    checkEq('status = 200', r.status, 200);
    checkEq('success = true', r.body.success, true);
    checkEq('username = admin', r.body.user.username, 'admin');
    authCookie = extractToken(r.cookie);
    checkTruthy('auth cookie set', authCookie);
  }

  // ── 10. Session check with valid cookie ────────────────────────────────────
  section('10. Session – authenticated with cookie');
  {
    const r = await req('GET', '/api/auth/session', null, authCookie);
    checkEq('status = 200', r.status, 200);
    checkEq('authenticated = true', r.body.authenticated, true);
    checkEq('username = admin', r.body.user.username, 'admin');
  }

  // ── 11. Protected route accessible with token ──────────────────────────────
  section('11. Auth guard – allows authenticated request');
  {
    const r = await req('GET', '/api/portfolios', null, authCookie);
    checkEq('status = 200', r.status, 200);
    checkTruthy('returns array', Array.isArray(r.body));
  }

  // ── 12. Protected POST route with token ────────────────────────────────────
  section('12. Auth guard – POST with token');
  {
    const r = await req('POST', '/api/portfolios', { name: 'Test', code: 'TST' }, authCookie);
    checkEq('status = 200', r.status, 200);
    checkEq('portfolio created', r.body.code, 'TST');
  }

  // ── 13. Change password validation ─────────────────────────────────────────
  section('13. Change password – validation');
  {
    const r1 = await req('POST', '/api/change-password', {}, authCookie);
    checkEq('missing fields → 400', r1.status, 400);

    const r2 = await req('POST', '/api/change-password',
      { currentPassword: 'testpass123', newPassword: 'short' }, authCookie);
    checkEq('short new password → 400', r2.status, 400);

    const r3 = await req('POST', '/api/change-password',
      { currentPassword: 'wrongcurrent', newPassword: 'newpass12345' }, authCookie);
    checkEq('wrong current password → 401', r3.status, 401);
  }

  // ── 14. Change password without token ──────────────────────────────────────
  section('14. Change password – requires auth');
  {
    const r = await req('POST', '/api/change-password',
      { currentPassword: 'testpass123', newPassword: 'newpass12345' });
    checkEq('no cookie → 401', r.status, 401);
  }

  // ── 15. Successful password change ─────────────────────────────────────────
  section('15. Change password – success');
  {
    const r = await req('POST', '/api/change-password',
      { currentPassword: 'testpass123', newPassword: 'newpass12345' }, authCookie);
    checkEq('status = 200', r.status, 200);
    checkEq('success = true', r.body.success, true);
    authCookie = extractToken(r.cookie) || authCookie; // token re-issued on change
  }

  // ── 16. Login with new password ────────────────────────────────────────────
  section('16. Login – with changed password');
  {
    const r1 = await req('POST', '/api/auth/login', { username: 'admin', password: 'testpass123' });
    checkEq('old password rejected → 401', r1.status, 401);

    const r2 = await req('POST', '/api/auth/login', { username: 'admin', password: 'newpass12345' });
    checkEq('new password accepted → 200', r2.status, 200);
    authCookie = extractToken(r2.cookie);
  }

  // ── 17. Logout ─────────────────────────────────────────────────────────────
  section('17. Logout');
  {
    const r = await req('POST', '/api/auth/logout', null, authCookie);
    checkEq('status = 200', r.status, 200);
    checkEq('success = true', r.body.success, true);
  }

  // ── 18. Token tampering rejected ───────────────────────────────────────────
  section('18. Auth guard – tampered token rejected');
  {
    const tampered = (authCookie || 'token=x') + 'tampered';
    const r = await req('GET', '/api/auth/session', null, tampered);
    checkEq('authenticated = false', r.body.authenticated, false);
  }

  // ── 19. Protected route rejected with tampered token ───────────────────────
  section('19. Auth guard – 401 with tampered token');
  {
    const r = await req('GET', '/api/portfolios', null, 'token=not-a-valid-jwt');
    checkEq('status = 401', r.status, 401);
  }

  // ── 20. Username trimming ──────────────────────────────────────────────────
  section('20. Login – username trimmed');
  {
    const r = await req('POST', '/api/auth/login', { username: '  admin  ', password: 'newpass12345' });
    checkEq('trimmed username accepted → 200', r.status, 200);
    checkEq('returned username trimmed', r.body.user.username, 'admin');
  }

  // ── 21. No portfolio delete — archive is the only way to retire one ────────
  section('21. Portfolio delete – endpoint removed, ledger kept');
  {
    const login = await req('POST', '/api/auth/login', { username: 'admin', password: 'newpass12345' });
    const cookie = extractToken(login.cookie);
    const created = await req('POST', '/api/portfolios', { name: 'Keep', code: 'KEEP' }, cookie);
    const pid = created.body.id;
    await req('PUT', `/api/portfolios/${pid}/cash-balance`, { cash_balance: 1000 }, cookie);
    await req('POST', '/api/transactions',
      { portfolio_id: pid, ticker: 'RY.TO', type: 'BUY', quantity: 1, price: 100, date: '2024-01-01' }, cookie);
    const del = await req('DELETE', `/api/portfolios/${pid}`, null, cookie);
    checkEq('DELETE /api/portfolios/:id → 404', del.status, 404);
    const list = await req('GET', '/api/portfolios', null, cookie);
    checkEq('portfolio still exists', list.body.some(p => p.id === pid), true);
    const txns = await req('GET', `/api/portfolios/${pid}/transactions`, null, cookie);
    checkEq('transactions untouched', Array.isArray(txns.body) ? txns.body.length : -1, 1);
  }

  // ── 22. Rate limiting on login ─────────────────────────────────────────────
  section('22. Login – rate limited after too many attempts');
  {
    const limited = await bootApp({ rateLimit: { windowMs: 60000, max: 3 } });
    try {
      let last;
      for (let i = 0; i < 4; i++) {
        last = await req('POST', '/api/auth/login', { username: 'nobody', password: 'x' }, null, limited.base);
      }
      checkEq('4th attempt → 429', last.status, 429);
      checkEq('rate-limit error message', last.body.error, 'Too many attempts. Please try again later.');
    } finally {
      limited.close();
    }
  }

  // ── 23-26. Full backup (complete export / import) ──────────────────────────
  // Runs against a dedicated app so the destructive replace-all import can't
  // disturb the shared main-suite DB. Sets up a user + portfolio + transactions
  // + stock_info, then exercises export, the auth guard, replace-all import,
  // round-trip fidelity, and payload validation.
  const backup = await bootApp();
  try {
    // 23. Export shape + auth guard
    section('23. Full backup – export shape & auth guard');
    const noauth = await req('GET', '/api/export', null, null, backup.base);
    checkEq('export without token → 401', noauth.status, 401);

    const setup = await req('POST', '/api/auth/setup', { username: 'owner', password: 'backuppass123' }, null, backup.base);
    const cookie = extractToken(setup.cookie);

    const p = await req('POST', '/api/portfolios', { name: 'Registered', code: 'REG' }, cookie, backup.base);
    const pid = p.body.id;
    // Fund cash directly (not via a CONTRIBUTION transaction) so the BUY below
    // can afford its $1000 cost without adding a row to the counts this
    // section asserts against.
    await req('PUT', `/api/portfolios/${pid}/cash-balance`, { cash_balance: 1000 }, cookie, backup.base);
    await req('POST', '/api/transactions',
      { portfolio_id: pid, ticker: 'RY.TO', type: 'BUY', quantity: 10, price: 100, total: 1000, date: '2024-01-02' }, cookie, backup.base);
    await req('POST', '/api/transactions',
      { portfolio_id: pid, ticker: 'RY.TO', type: 'DIVIDEND', quantity: 0, price: 0, total: 12, date: '2024-03-15' }, cookie, backup.base);
    await req('PUT', `/api/portfolios/${pid}/stocks/RY.TO`,
      { sector: 'Financials', investment_type: 'Stock', dividend_per_share: 1.2 }, cookie, backup.base);

    const exp = await req('GET', '/api/export', null, cookie, backup.base);
    checkEq('export → 200', exp.status, 200);
    checkEq('version = 2', exp.body.version, 2);
    checkTruthy('exportedAt present', exp.body.exportedAt);
    checkEq('1 portfolio exported', exp.body.portfolios.length, 1);
    checkEq('2 transactions exported', exp.body.transactions.length, 2);
    checkEq('1 stock_info exported', exp.body.stock_info.length, 1);
    checkEq('stock_info sector carried', exp.body.stock_info[0].sector, 'Financials');
    checkEq('portfolio code carried', exp.body.portfolios[0].code, 'REG');
    // v2 carries point-in-time snapshots; without them a restore silently wipes
    // the entire History chart (the delete-cascade takes them either way).
    checkTruthy('portfolio_value_snapshots array present', Array.isArray(exp.body.portfolio_value_snapshots));

    // 24. Import auth guard + validation
    section('24. Full backup – import auth guard & validation');
    const impNoAuth = await req('POST', '/api/import', { version: 1, portfolios: [], transactions: [], stock_info: [] }, null, backup.base);
    checkEq('import without token → 401', impNoAuth.status, 401);

    const badVersion = await req('POST', '/api/import', { version: 99, portfolios: [], transactions: [], stock_info: [] }, cookie, backup.base);
    checkEq('wrong version → 400', badVersion.status, 400);

    const missingArrays = await req('POST', '/api/import', { version: 1 }, cookie, backup.base);
    checkEq('missing arrays → 400', missingArrays.status, 400);

    const badType = await req('POST', '/api/import', {
      version: 1,
      portfolios: [{ id: 1, name: 'X', code: 'X' }],
      transactions: [{ id: 1, portfolio_id: 1, ticker: 'X', type: 'FROB', quantity: 1, price: 1, total: 1, date: '2024-01-01' }],
      stock_info: [],
    }, cookie, backup.base);
    checkEq('invalid tx type → 400', badType.status, 400);

    const orphan = await req('POST', '/api/import', {
      version: 1,
      portfolios: [{ id: 1, name: 'X', code: 'X' }],
      transactions: [{ id: 1, portfolio_id: 999, ticker: 'X', type: 'BUY', quantity: 1, price: 1, total: 1, date: '2024-01-01' }],
      stock_info: [],
    }, cookie, backup.base);
    checkEq('orphan portfolio_id → 400', orphan.status, 400);

    const missingTicker = await req('POST', '/api/import', {
      version: 1,
      portfolios: [{ id: 1, name: 'X', code: 'X' }],
      transactions: [{ id: 1, portfolio_id: 1, type: 'BUY', quantity: 1, price: 1, total: 1, date: '2024-01-01' }],
      stock_info: [],
    }, cookie, backup.base);
    checkEq('missing ticker → 400 (not 500)', missingTicker.status, 400);

    const nullTotal = await req('POST', '/api/import', {
      version: 1,
      portfolios: [{ id: 1, name: 'X', code: 'X' }],
      transactions: [{ id: 1, portfolio_id: 1, ticker: 'X', type: 'BUY', quantity: 1, price: 1, total: null, date: '2024-01-01' }],
      stock_info: [],
    }, cookie, backup.base);
    checkEq('null numeric field → 400 (not 500)', nullTotal.status, 400);

    const dupId = await req('POST', '/api/import', {
      version: 1,
      portfolios: [{ id: 1, name: 'A', code: 'A' }, { id: 1, name: 'B', code: 'B' }],
      transactions: [],
      stock_info: [],
    }, cookie, backup.base);
    checkEq('duplicate portfolio id → 400 (not 500)', dupId.status, 400);

    // Failed imports must not have touched the existing data.
    const afterBad = await req('GET', '/api/export', null, cookie, backup.base);
    checkEq('data intact after rejected imports', afterBad.body.portfolios.length, 1);

    // Count endpoint mirrors the export, cheaply.
    const countsNoAuth = await req('GET', '/api/export/counts', null, null, backup.base);
    checkEq('counts without token → 401', countsNoAuth.status, 401);
    const cnt = await req('GET', '/api/export/counts', null, cookie, backup.base);
    checkEq('counts portfolios = 1', cnt.body.portfolios, 1);
    checkEq('counts transactions = 2', cnt.body.transactions, 2);
    checkEq('counts stock_info = 1', cnt.body.stock_info, 1);

    // 25. Round-trip fidelity: export → import same → unchanged
    section('25. Full backup – round-trip preserves data');
    const roundtrip = await req('POST', '/api/import', exp.body, cookie, backup.base);
    checkEq('round-trip import → 200', roundtrip.status, 200);
    checkEq('imported portfolios count', roundtrip.body.imported.portfolios, 1);
    checkEq('imported transactions count', roundtrip.body.imported.transactions, 2);
    const reExp = await req('GET', '/api/export', null, cookie, backup.base);
    checkEq('still 1 portfolio', reExp.body.portfolios.length, 1);
    checkEq('still 2 transactions', reExp.body.transactions.length, 2);
    checkEq('still 1 stock_info', reExp.body.stock_info.length, 1);
    checkEq('portfolio id preserved', reExp.body.portfolios[0].id, exp.body.portfolios[0].id);
    checkEq('stock_info sector preserved', reExp.body.stock_info[0].sector, 'Financials');

    // 26. Replace-all semantics: a different backup wipes prior data
    section('26. Full backup – import replaces all data');
    const replacement = {
      version: 1,
      portfolios: [{ id: 50, name: 'TFSA', code: 'TFSA', display_order: 0, cash_balance: 250 }],
      transactions: [{ id: 70, portfolio_id: 50, ticker: 'ENB.TO', type: 'BUY', quantity: 5, price: 50, total: 250, commission: 0, date: '2025-02-02', market: 'TMX' }],
      stock_info: [{ id: 90, portfolio_id: 50, ticker: 'ENB.TO', sector: 'Energy', investment_type: 'Stock' }],
    };
    const repRes = await req('POST', '/api/import', replacement, cookie, backup.base);
    checkEq('replace import → 200', repRes.status, 200);
    const afterReplace = await req('GET', '/api/export', null, cookie, backup.base);
    checkEq('old REG portfolio gone', afterReplace.body.portfolios.filter(p => p.code === 'REG').length, 0);
    checkEq('new TFSA portfolio present', afterReplace.body.portfolios.filter(p => p.code === 'TFSA').length, 1);
    checkEq('cash_balance carried', afterReplace.body.portfolios[0].cash_balance, 250);
    checkEq('only replacement transactions', afterReplace.body.transactions.length, 1);
    checkEq('user still logged in after import', (await req('GET', '/api/auth/session', null, cookie, backup.base)).body.authenticated, true);
  } finally {
    backup.close();
  }

  // 27. Import keeps the portfolios.json backup hook in step (like other mutations)
  section('27. Full backup – import fires backupPortfolios hook');
  {
    let hookCalls = 0;
    const hooked = await bootApp({ backupPortfolios: async () => { hookCalls += 1; } });
    try {
      const s = await req('POST', '/api/auth/setup', { username: 'owner', password: 'backuppass123' }, null, hooked.base);
      const c = extractToken(s.cookie);
      const before = hookCalls;
      const r = await req('POST', '/api/import', {
        version: 1,
        portfolios: [{ id: 1, name: 'Main', code: 'MAIN', cash_balance: 0 }],
        transactions: [],
        stock_info: [],
      }, c, hooked.base);
      checkEq('import → 200', r.status, 200);
      checkTruthy('backupPortfolios called after import', hookCalls > before);
    } finally {
      hooked.close();
    }
  }

  // ── 28-33. Portfolio value snapshots (cron + manual backfill) ──────────────
  // Runs against a dedicated app with a CRON_SECRET configured so the cron
  // route's bearer-token guard can be exercised without touching the shared
  // main-suite DB. The seeded portfolio has cash only (no transactions), so
  // performRefreshAllPrices() short-circuits with zero holdings and the cron
  // handler never makes a real network call to TMX/Yahoo.
  const CRON_SECRET = 'test-cron-secret';
  const snap = await bootApp({ cronSecret: CRON_SECRET });
  try {
    const setup = await req('POST', '/api/auth/setup', { username: 'owner', password: 'snappass123' }, null, snap.base);
    const cookie = extractToken(setup.cookie);
    const p = await req('POST', '/api/portfolios', { name: 'Snapshot', code: 'SNAP' }, cookie, snap.base);
    const pid = p.body.id;
    await req('PUT', `/api/portfolios/${pid}/cash-balance`, { cash_balance: 500 }, cookie, snap.base);

    section('28. Cron snapshot – bearer token guard');
    const noHeader = await req('GET', '/api/cron/snapshot-values', null, null, snap.base);
    checkEq('no Authorization header → 401', noHeader.status, 401);

    const wrongHeader = await req('GET', '/api/cron/snapshot-values', null, null, snap.base,
      { Authorization: 'Bearer wrong-secret' });
    checkEq('wrong bearer token → 401', wrongHeader.status, 401);

    section('29. Cron snapshot – records a row per portfolio');
    const run1 = await req('GET', '/api/cron/snapshot-values', null, null, snap.base,
      { Authorization: `Bearer ${CRON_SECRET}` });
    checkEq('status = 200', run1.status, 200);
    checkEq('1 portfolio written', run1.body.written, 1);

    // The cron runs at 05:00 UTC — before market open — so the quote it just
    // fetched is necessarily the PRIOR trading day's close. The snapshot must
    // be labeled with that prior day, not the day the cron happens to run on
    // (see app.js's comment on this route for why: buildPivot on the client
    // buckets snapshots by the calendar month of this date, so a same-day
    // label would silently shift every month's true final trading day into
    // the next month).
    const nowNY = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const expectedSnapshotDate = new Date(`${nowNY}T00:00:00Z`);
    expectedSnapshotDate.setUTCDate(expectedSnapshotDate.getUTCDate() - 1);
    checkEq('snapshotDate = prior calendar day, not today', run1.body.snapshotDate, expectedSnapshotDate.toISOString().slice(0, 10));

    const rows1 = await req('GET', '/api/summary/value-snapshots', null, cookie, snap.base);
    checkEq('1 snapshot row', rows1.body.length, 1);
    checkEq('portfolio code', rows1.body[0].portfolio_code, 'SNAP');
    check('total_value = cash balance (no holdings)', rows1.body[0].total_value, 500);
    checkEq('source = cron', rows1.body[0].source, 'cron');
    checkEq('row dated the prior day, not the cron run day', rows1.body[0].date, expectedSnapshotDate.toISOString().slice(0, 10));

    section('30. Cron snapshot – idempotent same-day re-run');
    await req('PUT', `/api/portfolios/${pid}/cash-balance`, { cash_balance: 750 }, cookie, snap.base);
    const run2 = await req('GET', '/api/cron/snapshot-values', null, null, snap.base,
      { Authorization: `Bearer ${CRON_SECRET}` });
    checkEq('re-run status = 200', run2.status, 200);
    const rows2 = await req('GET', '/api/summary/value-snapshots', null, cookie, snap.base);
    checkEq('still 1 snapshot row (upsert, not duplicate)', rows2.body.length, 1);
    check('total_value updated to new cash balance', rows2.body[0].total_value, 750);

    section('31. Manual value-snapshot – auth guard & validation');
    const noAuth = await req('PUT', `/api/portfolios/${pid}/value-snapshots/2020-01-31`, { total_value: 100 }, null, snap.base);
    checkEq('no cookie → 401', noAuth.status, 401);

    const badDate = await req('PUT', `/api/portfolios/${pid}/value-snapshots/not-a-date`, { total_value: 100 }, cookie, snap.base);
    checkEq('malformed date → 400', badDate.status, 400);

    const badValue = await req('PUT', `/api/portfolios/${pid}/value-snapshots/2020-01-31`, { total_value: 'abc' }, cookie, snap.base);
    checkEq('non-numeric total_value → 400', badValue.status, 400);

    const negValue = await req('PUT', `/api/portfolios/${pid}/value-snapshots/2020-01-31`, { total_value: -5 }, cookie, snap.base);
    checkEq('negative total_value → 400', negValue.status, 400);

    section('32. Manual value-snapshot – backfill a historical value');
    const backfill = await req('PUT', `/api/portfolios/${pid}/value-snapshots/2020-01-31`, { total_value: 12345 }, cookie, snap.base);
    checkEq('backfill → 200', backfill.status, 200);

    const rows3 = await req('GET', '/api/summary/value-snapshots', null, cookie, snap.base);
    const backfilled = rows3.body.find(r => r.date === '2020-01-31');
    checkTruthy('backfilled row present', backfilled);
    check('backfilled total_value', backfilled.total_value, 12345);
    checkEq('backfilled source = manual', backfilled.source, 'manual');
    checkEq('cron row untouched by backfill', rows3.body.length, 2);

    section('33. Manual value-snapshot – delete');
    const del = await req('DELETE', `/api/portfolios/${pid}/value-snapshots/2020-01-31`, null, cookie, snap.base);
    checkEq('delete → 200', del.status, 200);
    const rows4 = await req('GET', '/api/summary/value-snapshots', null, cookie, snap.base);
    checkEq('backfilled row gone', rows4.body.some(r => r.date === '2020-01-31'), false);

    section('33b. Cron snapshot – skips a portfolio with an unpriced holding instead of writing a deflated total');
    // Cash was last set to 750 (section 30) — not enough to afford this $1000
    // BUY now that a BUY spends cash. Fund it well past that first; the
    // snapshot row asserted below (line ~605) was already written before this
    // point and is untouched by it.
    await req('PUT', `/api/portfolios/${pid}/cash-balance`, { cash_balance: 2000 }, cookie, snap.base);
    // No stock_info row for this ticker at all, so its market_price is unknown
    // (not $0) — writing a total anyway would silently zero out $1,000 of real
    // cost basis and permanently bake that into the History chart.
    await req('POST', '/api/transactions',
      { portfolio_id: pid, ticker: 'NOPX', type: 'BUY', quantity: 10, price: 100, total: 1000, date: '2024-01-10' }, cookie, snap.base);
    const run3 = await req('GET', '/api/cron/snapshot-values', null, null, snap.base,
      { Authorization: `Bearer ${CRON_SECRET}` });
    checkEq('status = 200', run3.status, 200);
    checkEq('0 portfolios written (the only one has an unpriced holding)', run3.body.written, 0);
    checkEq('SNAP reported as skipped', run3.body.skipped.join(','), 'SNAP');

    const rows5 = await req('GET', '/api/summary/value-snapshots', null, cookie, snap.base);
    const todaysRow = rows5.body.find(r => r.date === run1.body.snapshotDate);
    check('existing snapshot for today left untouched, not overwritten with a deflated total',
      todaysRow.total_value, 750);
  } finally {
    snap.close();
  }

  // ── 34-38. Cash transactions: auto cash_balance + transfers ────────────────
  // Runs against a dedicated app so cash_balance assertions can't be thrown off
  // by transactions the shared main-suite DB accumulates elsewhere.
  const cash = await bootApp();
  try {
    const setup = await req('POST', '/api/auth/setup', { username: 'owner', password: 'cashpass123' }, null, cash.base);
    const cookie = extractToken(setup.cookie);
    const getBalance = async (pid) => {
      const list = await req('GET', '/api/portfolios', null, cookie, cash.base);
      return list.body.find(p => p.id === pid).cash_balance;
    };

    section('34. CONTRIBUTION/WITHDRAWAL auto-adjust cash_balance');
    const p1 = await req('POST', '/api/portfolios', { name: 'Cash A', code: 'CASHA' }, cookie, cash.base);
    const p1id = p1.body.id;
    checkEq('starts untracked (null)', await getBalance(p1id), null);

    const contrib = await req('POST', '/api/transactions',
      { portfolio_id: p1id, type: 'CONTRIBUTION', total: 500, date: '2024-01-01' }, cookie, cash.base);
    checkEq('contribution → 200', contrib.status, 200);
    check('cash_balance starts tracking from 0 (+500)', await getBalance(p1id), 500);

    const withdraw = await req('POST', '/api/transactions',
      { portfolio_id: p1id, type: 'WITHDRAWAL', total: 200, date: '2024-01-05' }, cookie, cash.base);
    checkEq('withdrawal → 200', withdraw.status, 200);
    check('cash_balance = 500 - 200', await getBalance(p1id), 300);

    const delWithdraw = await req('DELETE', `/api/transactions/${withdraw.body.id}`, null, cookie, cash.base);
    checkEq('delete withdrawal → 200', delWithdraw.status, 200);
    check('cash_balance reverts to 500', await getBalance(p1id), 500);

    const delContrib = await req('DELETE', `/api/transactions/${contrib.body.id}`, null, cookie, cash.base);
    checkEq('delete contribution → 200', delContrib.status, 200);
    check('cash_balance reverts to 0', await getBalance(p1id), 0);

    section('35. POST /api/transactions rejects TRANSFER_IN/TRANSFER_OUT directly');
    const directTransfer = await req('POST', '/api/transactions',
      { portfolio_id: p1id, type: 'TRANSFER_IN', total: 100, date: '2024-01-01' }, cookie, cash.base);
    checkEq('direct TRANSFER_IN → 400', directTransfer.status, 400);

    section('36. POST /api/transfers – happy path + validation');
    const p2 = await req('POST', '/api/portfolios', { name: 'Cash B', code: 'CASHB' }, cookie, cash.base);
    const p2id = p2.body.id;

    const badSame = await req('POST', '/api/transfers',
      { from_portfolio_id: p1id, to_portfolio_id: p1id, amount: 100, date: '2024-02-01' }, cookie, cash.base);
    checkEq('same portfolio on both sides → 400', badSame.status, 400);

    const badAmount = await req('POST', '/api/transfers',
      { from_portfolio_id: p1id, to_portfolio_id: p2id, amount: -50, date: '2024-02-01' }, cookie, cash.base);
    checkEq('negative amount → 400', badAmount.status, 400);

    const badPortfolio = await req('POST', '/api/transfers',
      { from_portfolio_id: p1id, to_portfolio_id: 999999, amount: 50, date: '2024-02-01' }, cookie, cash.base);
    checkEq('nonexistent portfolio → 404', badPortfolio.status, 404);

    const xfer = await req('POST', '/api/transfers',
      { from_portfolio_id: p1id, to_portfolio_id: p2id, amount: 300, date: '2024-02-01' }, cookie, cash.base);
    checkEq('transfer → 200', xfer.status, 200);
    checkEq('from leg type', xfer.body.from.type, 'TRANSFER_OUT');
    checkEq('to leg type', xfer.body.to.type, 'TRANSFER_IN');
    check('from cash_balance -= 300', await getBalance(p1id), -300);
    check('to cash_balance += 300', await getBalance(p2id), 300);

    const fromTxns = await req('GET', `/api/portfolios/${p1id}/transactions`, null, cookie, cash.base);
    const outRow = fromTxns.body.find(t => t.id === xfer.body.from.id);
    checkEq('from leg links to CASHB', outRow.transfer_peer_code, 'CASHB');
    const toTxns = await req('GET', `/api/portfolios/${p2id}/transactions`, null, cookie, cash.base);
    const inRow = toTxns.body.find(t => t.id === xfer.body.to.id);
    checkEq('to leg links to CASHA', inRow.transfer_peer_code, 'CASHA');

    section('37. DELETE either leg of a transfer removes both legs and reverses both balances');
    const delLeg = await req('DELETE', `/api/transactions/${xfer.body.from.id}`, null, cookie, cash.base);
    checkEq('delete leg → 200', delLeg.status, 200);
    check('from cash_balance reverts to 0', await getBalance(p1id), 0);
    check('to cash_balance reverts to 0', await getBalance(p2id), 0);
    const toTxnsAfter = await req('GET', `/api/portfolios/${p2id}/transactions`, null, cookie, cash.base);
    checkEq('peer leg also deleted', toTxnsAfter.body.some(t => t.id === xfer.body.to.id), false);

    section('38. GET /api/cashflow/daily nets contributions/withdrawals/transfers');
    await req('POST', '/api/transactions',
      { portfolio_id: p1id, type: 'CONTRIBUTION', total: 1000, date: '2024-03-10' }, cookie, cash.base);
    await req('POST', '/api/transactions',
      { portfolio_id: p1id, type: 'WITHDRAWAL', total: 200, date: '2024-03-15' }, cookie, cash.base);
    await req('POST', '/api/transfers',
      { from_portfolio_id: p1id, to_portfolio_id: p2id, amount: 300, date: '2024-03-20' }, cookie, cash.base);

    const flow = await req('GET', '/api/cashflow/daily', null, cookie, cash.base);
    const march = (code) => flow.body.filter(r => r.portfolio_code === code && r.date.startsWith('2024-03'));
    const sum = (rows, key) => rows.reduce((t, r) => t + r[key], 0);
    checkEq('one row per portfolio per day', march('CASHA').map(r => r.date).join(), '2024-03-10,2024-03-15,2024-03-20');
    check('CASHA net = 1000 - 200 - 300', sum(march('CASHA'), 'net'), 500);
    check('CASHB net = +300 (transfer in)', sum(march('CASHB'), 'net'), 300);
    check('CASHA transfer_net = -300 (contributions excluded)', sum(march('CASHA'), 'transfer_net'), -300);
    check('CASHB transfer_net = +300', sum(march('CASHB'), 'transfer_net'), 300);

    section('39. POST /api/transactions – share-ownership/quantity and duplicate guards');
    const sellNeverOwned = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'XYZ', type: 'SELL', quantity: 10, price: 5, date: '2024-04-01' }, cookie, cash.base);
    checkEq('SELL a ticker never bought → 400', sellNeverOwned.status, 400);

    const divNeverOwned = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'XYZ', type: 'DIVIDEND', total: 5, date: '2024-04-01' }, cookie, cash.base);
    checkEq('DIVIDEND on a ticker never bought → 400', divNeverOwned.status, 400);

    const buy = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'XYZ', type: 'BUY', quantity: 10, price: 5, total: 50, date: '2024-04-01' }, cookie, cash.base);
    checkEq('BUY 10 shares → 200', buy.status, 200);

    const sellTooMany = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'XYZ', type: 'SELL', quantity: 11, price: 6, total: 66, date: '2024-04-02' }, cookie, cash.base);
    checkEq('SELL more than held → 400', sellTooMany.status, 400);

    const sellAll = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'XYZ', type: 'SELL', quantity: 10, price: 6, total: 60, date: '2024-04-03' }, cookie, cash.base);
    checkEq('SELL exactly what is held → 200', sellAll.status, 200);

    const sellAfterSoldOut = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'XYZ', type: 'SELL', quantity: 1, price: 6, date: '2024-04-04' }, cookie, cash.base);
    checkEq('SELL after fully sold out (history shows a past BUY, but 0 held now) → 400', sellAfterSoldOut.status, 400);

    // A dividend can legitimately be paid after the position was fully sold
    // (payment date lands after a sale that itself came after the ex-dividend
    // date), so DIVIDEND gets a confirm-to-override instead of a hard 400.
    const divAfterSoldOut = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'XYZ', type: 'DIVIDEND', total: 5, date: '2024-04-05' }, cookie, cash.base);
    checkEq('DIVIDEND after fully sold out, no confirm → 400', divAfterSoldOut.status, 400);
    checkEq('...body has code NO_CURRENT_HOLDING', divAfterSoldOut.body.code, 'NO_CURRENT_HOLDING');

    // Cleaned up immediately after asserting — section 42 checks CASHA's exact
    // cash total and can't absorb an extra $5 dividend that isn't part of it.
    const divAfterSoldOutConfirmed = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'XYZ', type: 'DIVIDEND', total: 5, date: '2024-04-05', confirm_no_holding: true }, cookie, cash.base);
    checkEq('same DIVIDEND resubmitted with confirm_no_holding:true → 200', divAfterSoldOutConfirmed.status, 200);
    await req('DELETE', `/api/transactions/${divAfterSoldOutConfirmed.body.id}`, null, cookie, cash.base);

    const dupBuy1 = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'ABC', type: 'BUY', quantity: 5, price: 10, total: 50, date: '2024-04-05' }, cookie, cash.base);
    checkEq('first BUY → 200', dupBuy1.status, 200);

    const dupBuy2 = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'ABC', type: 'BUY', quantity: 5, price: 10, total: 50, date: '2024-04-05' }, cookie, cash.base);
    checkEq('identical BUY same day → 409 (duplicate)', dupBuy2.status, 409);

    const notDupBuy = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'ABC', type: 'BUY', quantity: 5, price: 10, total: 50, date: '2024-04-06' }, cookie, cash.base);
    checkEq('same shape but different date → 200 (not a duplicate)', notDupBuy.status, 200);

    checkEq('duplicate 409 body has code DUPLICATE_TRANSACTION', dupBuy2.body.code, 'DUPLICATE_TRANSACTION');

    // Confirmed-duplicate insert is deleted immediately after asserting — later
    // sections (42) assert CASHA's exact buy_total against ABC+GHI+JKL and can't
    // absorb an extra $50 ABC lot.
    const dupBuyConfirmed = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'ABC', type: 'BUY', quantity: 5, price: 10, total: 50, date: '2024-04-05', confirm_duplicate: true }, cookie, cash.base);
    checkEq('same duplicate resubmitted with confirm_duplicate:true → 200', dupBuyConfirmed.status, 200);
    await req('DELETE', `/api/transactions/${dupBuyConfirmed.body.id}`, null, cookie, cash.base);

    const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30).toISOString().slice(0, 10);
    const futureBuy = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'ABC', type: 'BUY', quantity: 1, price: 1, total: 1, date: futureDate }, cookie, cash.base);
    checkEq('date 30 days in the future → 400', futureBuy.status, 400);

    section('40. Logging a DIVIDEND re-derives next_dividend_date from payment date + frequency');
    await req('PUT', `/api/portfolios/${p1id}/stocks/ABC`,
      { dividend_frequency: 'Quarterly' }, cookie, cash.base);

    const div1 = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'ABC', type: 'DIVIDEND', total: 5, date: '2024-04-10' }, cookie, cash.base);
    checkEq('DIVIDEND logged → 200', div1.status, 200);

    const getAbcNextDate = async () => {
      const summary = await req('GET', `/api/portfolios/${p1id}/summary`, null, cookie, cash.base);
      return summary.body.find(h => h.ticker === 'ABC')?.next_dividend_date;
    };
    checkEq('next_dividend_date = payment date + 3 months (Quarterly)', await getAbcNextDate(), '2024-07-10');

    // A later, earlier-dated dividend re-derives (overwrites) the guess again.
    const div2 = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'ABC', type: 'DIVIDEND', total: 5, date: '2024-04-15' }, cookie, cash.base);
    checkEq('second DIVIDEND logged → 200', div2.status, 200);
    checkEq('next_dividend_date overwritten by the latest logged payment', await getAbcNextDate(), '2024-07-15');

    section('41. POST /api/stocks/backfill-frequency — only fills blanks where a yield is already known');
    await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'GHI', type: 'BUY', quantity: 10, price: 10, total: 100, date: '2024-05-01' }, cookie, cash.base);
    await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'JKL', type: 'BUY', quantity: 10, price: 10, total: 100, date: '2024-05-01' }, cookie, cash.base);
    // Simulate a prior TMX refresh: GHI has a known yield, JKL doesn't. Neither
    // has dividend_frequency set yet (no HTTP route exposes dividend_yield directly,
    // and a bare BUY doesn't create a stock_info row, so create it via the edit
    // route first, same as a manual sector/market_price edit would).
    await req('PUT', `/api/portfolios/${p1id}/stocks/GHI`, { sector: 'Financials' }, cookie, cash.base);
    await cash.db.run('UPDATE stock_info SET dividend_yield = 3.5 WHERE portfolio_id = ? AND ticker = ?', p1id, 'GHI');

    const backfill = await req('POST', '/api/stocks/backfill-frequency', { frequency: 'Quarterly' }, cookie, cash.base);
    checkEq('backfill → 200', backfill.status, 200);

    const summaryAfterBackfill = await req('GET', `/api/portfolios/${p1id}/summary`, null, cookie, cash.base);
    const ghi = summaryAfterBackfill.body.find(h => h.ticker === 'GHI');
    const jkl = summaryAfterBackfill.body.find(h => h.ticker === 'JKL');
    checkEq('GHI (has yield, no frequency) → backfilled to Quarterly', ghi?.dividend_frequency, 'Quarterly');
    checkEq('JKL (no yield at all) → left blank', jkl?.dividend_frequency, '');
    checkEq('only GHI counted (ABC already had a frequency from section 40)', backfill.body.updated, 1);

    section('42. GET /api/overview — auth guard & cross-portfolio aggregation');
    const overviewNoAuth = await req('GET', '/api/overview', null, null, cash.base);
    checkEq('no cookie → 401', overviewNoAuth.status, 401);

    const overview = await req('GET', '/api/overview', null, cookie, cash.base);
    checkEq('200 with cookie', overview.status, 200);
    checkTruthy('response is an array', Array.isArray(overview.body));

    const oviewA = overview.body.find(p => p.code === 'CASHA');
    const oviewB = overview.body.find(p => p.code === 'CASHB');
    checkTruthy('CASHA present', !!oviewA);
    checkTruthy('CASHB present', !!oviewB);
    // 500 from section 38 (1000 contrib - 200 withdraw - 300 transfer out),
    // then BUY/SELL now spend/receive cash too: section 39's XYZ/ABC trades
    // net -90 (-50 XYZ buy +60 XYZ sell -50 ABC buy -50 ABC buy; the
    // confirm_duplicate ABC lot is bought then immediately deleted, net 0),
    // section 40's two DIVIDEND payments on ABC add +5 +5, and section 41's
    // GHI+JKL buys are -100 each. 500 - 90 + 10 - 200 = 220.
    check('CASHA cash = 220 (500 from contrib/withdraw/transfer, plus DIVIDEND cash from section 40, less net BUY/SELL cash spent in sections 39 & 41)', oviewA.cash, 220);
    check('CASHB cash = 300 (transfer in)', oviewB.cash, 300);
    // ABC (10 shares @10) + GHI (10 shares @10) + JKL (10 shares @10); XYZ nets
    // to 0 shares (fully sold in section 39) so it's excluded from holdings.
    check('CASHA buy_total = 300 (ABC+GHI+JKL, XYZ fully sold and excluded)', oviewA.buy_total, 300);
    check('CASHA cash_invested (ACB) = 300 (no commission, nothing sold)', oviewA.cash_invested, 300);
    check('CASHB buy_total = 0 (no holdings, cash-only portfolio)', oviewB.buy_total, 0);
    check('CASHA market_value = 0 (no market_price ever set in this suite)', oviewA.market_value, 0);

    section('43. GET /api/dividends/upcoming — filters to holdings with a guessed next date');
    const upcomingNoAuth = await req('GET', '/api/dividends/upcoming', null, null, cash.base);
    checkEq('no cookie → 401', upcomingNoAuth.status, 401);

    const upcoming = await req('GET', '/api/dividends/upcoming', null, cookie, cash.base);
    checkEq('200 with cookie', upcoming.status, 200);
    // Only ABC has ever received a DIVIDEND (section 40), so only ABC has a
    // next_dividend_date; GHI/JKL have a frequency but no logged payment yet.
    checkEq('only ABC has a next_dividend_date (GHI/JKL never received a dividend)', upcoming.body.length, 1);
    checkEq('ABC next_dividend_date = 2024-07-15 (from section 40)', upcoming.body[0]?.ticker, 'ABC');
    checkEq('next_dividend_date value', upcoming.body[0]?.next_dividend_date, '2024-07-15');

    section('44. GET /api/summary/monthly-acb — auth guard & shape');
    const acbNoAuth = await req('GET', '/api/summary/monthly-acb', null, null, cash.base);
    checkEq('no cookie → 401', acbNoAuth.status, 401);

    const acbRes = await req('GET', '/api/summary/monthly-acb', null, cookie, cash.base);
    checkEq('200 with cookie', acbRes.status, 200);
    checkTruthy('response is an array', Array.isArray(acbRes.body));
    const may2024 = acbRes.body.find(r => r.year === 2024 && r.month === 5);
    checkTruthy('has an entry for May 2024 (GHI/JKL bought 2024-05-01)', !!may2024);
    checkTruthy('entry exposes total_acb', typeof may2024?.total_acb === 'number');

    section('45. GET /api/portfolios/:portfolioId/transactions/ticker/:ticker');
    const tickerNoAuth = await req('GET', `/api/portfolios/${p1id}/transactions/ticker/GHI`, null, null, cash.base);
    checkEq('no cookie → 401', tickerNoAuth.status, 401);

    const ghiTxns = await req('GET', `/api/portfolios/${p1id}/transactions/ticker/GHI`, null, cookie, cash.base);
    checkEq('200 with cookie', ghiTxns.status, 200);
    checkEq('only GHI\'s single BUY returned', ghiTxns.body.length, 1);
    checkEq('quantity', ghiTxns.body[0]?.quantity, 10);

    const ghiTxnsLower = await req('GET', `/api/portfolios/${p1id}/transactions/ticker/ghi`, null, cookie, cash.base);
    checkEq('lowercase ticker in URL still matches (route uppercases it)', ghiTxnsLower.body.length, 1);

    const otherPortfolioTxns = await req('GET', `/api/portfolios/${p2id}/transactions/ticker/GHI`, null, cookie, cash.base);
    checkEq('scoped to portfolio — CASHB has no GHI', otherPortfolioTxns.body.length, 0);

    // Isolated on its own ticker (EDT) so nothing here can perturb the fixed
    // totals section 42 already asserted against ABC/GHI/JKL.
    section('46. PUT /api/transactions/:id — edit re-runs POST\'s guards, self-excluded');
    const editNoAuth = await req('PUT', '/api/transactions/1', { portfolio_id: p1id, ticker: 'EDT', type: 'BUY', quantity: 1, price: 1, total: 1, date: '2024-04-20' }, null, cash.base);
    checkEq('no cookie → 401', editNoAuth.status, 401);

    const editMissing = await req('PUT', '/api/transactions/999999', { portfolio_id: p1id, ticker: 'EDT', type: 'BUY', quantity: 1, price: 1, total: 1, date: '2024-04-20' }, cookie, cash.base);
    checkEq('nonexistent id → 404', editMissing.status, 404);

    const edtBuy = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'EDT', type: 'BUY', quantity: 10, price: 5, total: 50, date: '2024-04-20' }, cookie, cash.base);
    checkEq('seed BUY 10 EDT → 200', edtBuy.status, 200);

    const editQty = await req('PUT', `/api/transactions/${edtBuy.body.id}`,
      { portfolio_id: p1id, ticker: 'EDT', type: 'BUY', quantity: 20, price: 5, total: 100, date: '2024-04-20' }, cookie, cash.base);
    checkEq('edit quantity/total → 200', editQty.status, 200);
    checkEq('response reflects new quantity', editQty.body.quantity, 20);
    checkEq('response reflects new total', editQty.body.total, 100);

    const edtAfterEdit = await req('GET', `/api/portfolios/${p1id}/transactions/ticker/EDT`, null, cookie, cash.base);
    checkEq('edit persisted — ticker history shows updated quantity', edtAfterEdit.body[0]?.quantity, 20);

    const noopEdit = await req('PUT', `/api/transactions/${edtBuy.body.id}`,
      { portfolio_id: p1id, ticker: 'EDT', type: 'BUY', quantity: 20, price: 5, total: 100, date: '2024-04-20' }, cookie, cash.base);
    checkEq('no-op re-save of the same row → 200, not 409 (self-excluded from duplicate check)', noopEdit.status, 200);

    const edtBuy2 = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'EDT', type: 'BUY', quantity: 1, price: 9, total: 9, date: '2024-04-21' }, cookie, cash.base);
    checkEq('second EDT lot → 200', edtBuy2.status, 200);

    const editIntoDuplicate = await req('PUT', `/api/transactions/${edtBuy2.body.id}`,
      { portfolio_id: p1id, ticker: 'EDT', type: 'BUY', quantity: 20, price: 5, total: 100, date: '2024-04-20' }, cookie, cash.base);
    checkEq('editing a row to match a DIFFERENT existing row → 409 (duplicate check still fires)', editIntoDuplicate.status, 409);
    checkEq('carries DUPLICATE_TRANSACTION code', editIntoDuplicate.body.code, 'DUPLICATE_TRANSACTION');

    const editIntoDuplicateConfirmed = await req('PUT', `/api/transactions/${edtBuy2.body.id}`,
      { portfolio_id: p1id, ticker: 'EDT', type: 'BUY', quantity: 20, price: 5, total: 100, date: '2024-04-20', confirm_duplicate: true }, cookie, cash.base);
    checkEq('same edit with confirm_duplicate:true → 200', editIntoDuplicateConfirmed.status, 200);

    // 40 EDT shares open now (edtBuy at 20 + edtBuy2 edited to also be a 20-share row).
    const edtSell = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'EDT', type: 'SELL', quantity: 5, price: 6, total: 30, date: '2024-04-22' }, cookie, cash.base);
    checkEq('seed SELL 5 EDT → 200', edtSell.status, 200);

    const noopSellEdit = await req('PUT', `/api/transactions/${edtSell.body.id}`,
      { portfolio_id: p1id, ticker: 'EDT', type: 'SELL', quantity: 5, price: 6, total: 30, date: '2024-04-22' }, cookie, cash.base);
    checkEq('editing a SELL to its own unchanged quantity → 200 (oversell guard excludes self)', noopSellEdit.status, 200);

    const oversellEdit = await req('PUT', `/api/transactions/${edtSell.body.id}`,
      { portfolio_id: p1id, ticker: 'EDT', type: 'SELL', quantity: 999, price: 6, total: 5994, date: '2024-04-22' }, cookie, cash.base);
    checkEq('editing a SELL to exceed current holdings → 400', oversellEdit.status, 400);

    const futureEdit = await req('PUT', `/api/transactions/${edtBuy.body.id}`,
      { portfolio_id: p1id, ticker: 'EDT', type: 'BUY', quantity: 20, price: 5, total: 100, date: futureDate }, cookie, cash.base);
    checkEq('editing a date into the future → 400', futureEdit.status, 400);

    const cashEditPortfolio = await req('POST', '/api/portfolios', { name: 'Edit Test', code: 'EDITX' }, cookie, cash.base);
    const editPid = cashEditPortfolio.body.id;
    const editContribSeed = await req('POST', '/api/transactions',
      { portfolio_id: editPid, type: 'CONTRIBUTION', total: 100, date: '2024-04-20' }, cookie, cash.base);
    checkEq('seed CONTRIBUTION 100 → 200', editContribSeed.status, 200);
    const overviewBefore = await req('GET', '/api/overview', null, cookie, cash.base);
    check('cash after $100 contribution', overviewBefore.body.find(p => p.code === 'EDITX')?.cash, 100);

    const editContrib = await req('PUT', `/api/transactions/${editContribSeed.body.id}`,
      { portfolio_id: editPid, type: 'CONTRIBUTION', total: 40, date: '2024-04-20' }, cookie, cash.base);
    checkEq('edit CONTRIBUTION amount 100 → 40 → 200', editContrib.status, 200);
    const overviewAfter = await req('GET', '/api/overview', null, cookie, cash.base);
    check('cash reflects only the NEW amount (old delta reversed, not stacked)', overviewAfter.body.find(p => p.code === 'EDITX')?.cash, 40);

    const xfer2 = await req('POST', '/api/transfers',
      { from_portfolio_id: p1id, to_portfolio_id: p2id, amount: 15, date: '2024-04-23' }, cookie, cash.base);
    checkEq('seed transfer for edit-rejection test → 200', xfer2.status, 200);
    const editTransferLeg = await req('PUT', `/api/transactions/${xfer2.body.from.id}`,
      { portfolio_id: p1id, ticker: 'CASH', type: 'CONTRIBUTION', total: 1, date: '2024-04-20' }, cookie, cash.base);
    checkEq('editing a transfer leg → 400 (rejected outright)', editTransferLeg.status, 400);

    section('47. POST/PUT /api/transactions — market is whitelisted (TMX/NYSE/NASDAQ only)');
    // performRefreshPrices() treats anything that isn't exactly 'NYSE'/'NASDAQ'
    // as TMX — an unvalidated typo would silently route a US ticker to the
    // wrong quote source and it would just never update again.
    const badMarket = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'MKT', type: 'BUY', quantity: 1, price: 1, total: 1, date: '2024-04-20', market: 'NYSE ' }, cookie, cash.base);
    checkEq('trailing-space market → 400', badMarket.status, 400);

    const goodMarket = await req('POST', '/api/transactions',
      { portfolio_id: p1id, ticker: 'MKT', type: 'BUY', quantity: 1, price: 1, total: 1, date: '2024-04-20', market: 'NASDAQ' }, cookie, cash.base);
    checkEq('valid market → 200', goodMarket.status, 200);

    const badMarketEdit = await req('PUT', `/api/transactions/${goodMarket.body.id}`,
      { portfolio_id: p1id, ticker: 'MKT', type: 'BUY', quantity: 1, price: 1, total: 1, date: '2024-04-20', market: 'nasdaq' }, cookie, cash.base);
    checkEq('lowercase market on edit → 400 (not auto-normalized)', badMarketEdit.status, 400);
  } finally {
    cash.close();
  }

  // ── 48-50. Portfolio archive ────────────────────────────────────────────────
  const arch = await bootApp();
  try {
    const setup = await req('POST', '/api/auth/setup', { username: 'owner', password: 'archpass123' }, null, arch.base);
    const cookie = extractToken(setup.cookie);
    const call = (method, path, body) => req(method, path, body, cookie, arch.base);

    const a = (await call('POST', '/api/portfolios', { name: 'Closing', code: 'ARCH' })).body.id;
    const b = (await call('POST', '/api/portfolios', { name: 'Keeper', code: 'LIVE' })).body.id;

    section('48. Archive – refused until the portfolio is empty');
    const contrib = await call('POST', '/api/transactions', { portfolio_id: a, type: 'CONTRIBUTION', total: 1000, date: '2024-01-02' });
    const buy = await call('POST', '/api/transactions', { portfolio_id: a, ticker: 'XYZ', type: 'BUY', quantity: 10, price: 50, total: 500, date: '2024-01-03' });
    checkEq('seed BUY → 200', buy.status, 200);

    const holding = await call('POST', `/api/portfolios/${a}/archive`);
    checkEq('open position + cash → 409', holding.status, 409);
    checkTruthy('error names the open ticker', /XYZ/.test(holding.body.error));
    checkTruthy('error names the cash balance', /\$500\.00/.test(holding.body.error));
    checkEq('open_positions lists XYZ', holding.body.open_positions?.[0]?.ticker, 'XYZ');

    await call('POST', '/api/transactions', { portfolio_id: a, ticker: 'XYZ', type: 'SELL', quantity: 10, price: 60, total: 600, date: '2024-02-01' });
    const cashOnly = await call('POST', `/api/portfolios/${a}/archive`);
    checkEq('positions closed but $1,100 cash → 409', cashOnly.status, 409);
    checkEq('no open positions reported', cashOnly.body.open_positions?.length, 0);
    check('cash_balance reported', cashOnly.body.cash_balance, 1100);

    const xfer = await call('POST', '/api/transfers', { from_portfolio_id: a, to_portfolio_id: b, amount: 1100, date: '2024-02-02' });
    checkEq('transfer cash out → 200', xfer.status, 200);
    const ok = await call('POST', `/api/portfolios/${a}/archive`);
    checkEq('empty portfolio → 200', ok.status, 200);
    checkEq('already archived → 409', (await call('POST', `/api/portfolios/${a}/archive`)).status, 409);
    checkEq('unknown portfolio → 404', (await call('POST', '/api/portfolios/99999/archive')).status, 404);

    const residue = (await call('POST', '/api/portfolios', { name: 'Residue', code: 'RES' })).body.id;
    await call('PUT', `/api/portfolios/${residue}/cash-balance`, { cash_balance: 0.01 });
    checkEq('$0.01 cash → 409', (await call('POST', `/api/portfolios/${residue}/archive`)).status, 409);
    await call('PUT', `/api/portfolios/${residue}/cash-balance`, { cash_balance: 0.004 });
    checkEq('sub-cent residue that displays as $0.00 → 200', (await call('POST', `/api/portfolios/${residue}/archive`)).status, 200);

    section('49. Archive – ledger kept, portfolio read-only');
    const list = (await call('GET', '/api/portfolios')).body;
    checkTruthy('archived_at set', list.find(p => p.id === a)?.archived_at);
    checkEq('active portfolio not archived', list.find(p => p.id === b)?.archived_at, null);
    const overview = (await call('GET', '/api/overview')).body;
    checkEq('archived portfolio left out of /overview', overview.some(p => p.id === a), false);
    checkEq('active portfolio still in /overview', overview.some(p => p.id === b), true);
    const txns = (await call('GET', `/api/portfolios/${a}/transactions`)).body;
    checkEq('all 4 transactions kept', txns.length, 4);

    checkEq('new transaction → 409',
      (await call('POST', '/api/transactions', { portfolio_id: a, type: 'CONTRIBUTION', total: 5, date: '2024-03-01' })).status, 409);
    checkEq('transfer into it → 409',
      (await call('POST', '/api/transfers', { from_portfolio_id: b, to_portfolio_id: a, amount: 5, date: '2024-03-01' })).status, 409);
    checkEq('cash-balance edit → 409',
      (await call('PUT', `/api/portfolios/${a}/cash-balance`, { cash_balance: 5 })).status, 409);
    checkEq('delete one of its transactions → 409',
      (await call('DELETE', `/api/transactions/${buy.body.id}`)).status, 409);
    checkEq('edit one of its transactions → 409',
      (await call('PUT', `/api/transactions/${contrib.body.id}`, { portfolio_id: a, type: 'CONTRIBUTION', total: 900, date: '2024-01-02' })).status, 409);
    checkEq('delete the active side of a transfer with it → 409',
      (await call('DELETE', `/api/transactions/${xfer.body.to.id}`)).status, 409);
    const bContrib = await call('POST', '/api/transactions', { portfolio_id: b, type: 'CONTRIBUTION', total: 50, date: '2024-03-01' });
    checkEq('active portfolio still writable → 200', bContrib.status, 200);
    checkEq('moving a transaction into it → 409',
      (await call('PUT', `/api/transactions/${bContrib.body.id}`, { portfolio_id: a, type: 'CONTRIBUTION', total: 50, date: '2024-03-01' })).status, 409);
    const csv = await call('POST', '/api/import/csv', {
      csvData: 'Date,Symbol,Portfolio,Type,Quantity,Price,Total\n2024-03-01,XYZ,ARCH,B,1,10,10',
    });
    checkEq('CSV row into it not imported', csv.body.imported, 0);
    checkTruthy('CSV error says archived', /archived/.test(csv.body.details?.errors?.[0]?.error));
    check('ledger untouched: cash still 0', list.find(p => p.id === a)?.cash_balance, 0);

    section('50. Restore – portfolio writable again');
    checkEq('restore → 200', (await call('POST', `/api/portfolios/${a}/restore`)).status, 200);
    checkEq('restore unknown → 404', (await call('POST', '/api/portfolios/99999/restore')).status, 404);
    checkEq('archived_at cleared',
      (await call('GET', '/api/portfolios')).body.find(p => p.id === a)?.archived_at, null);
    checkEq('back in /overview', (await call('GET', '/api/overview')).body.some(p => p.id === a), true);
    checkEq('new transaction after restore → 200',
      (await call('POST', '/api/transactions', { portfolio_id: a, type: 'CONTRIBUTION', total: 5, date: '2024-03-01' })).status, 200);
  } finally {
    arch.close();
  }

  // ── 51-53. Date-aware SELL coverage (POST / PUT / DELETE) ──────────────────
  const led = await bootApp();
  try {
    const setup = await req('POST', '/api/auth/setup', { username: 'owner', password: 'ledgerpass1' }, null, led.base);
    const cookie = extractToken(setup.cookie);
    const call = (method, path, body) => req(method, path, body, cookie, led.base);
    const p = (await call('POST', '/api/portfolios', { name: 'Ledger', code: 'LED' })).body.id;
    await call('POST', '/api/transactions', { portfolio_id: p, type: 'CONTRIBUTION', total: 10000, date: '2024-01-01' });
    const buy = await call('POST', '/api/transactions', { portfolio_id: p, ticker: 'ABC', type: 'BUY', quantity: 100, price: 10, total: 1000, date: '2025-06-01' });
    checkEq('seed BUY 100 on 2025-06-01 → 200', buy.status, 200);

    section('51. POST – a SELL dated before its shares were bought is rejected');
    const early = await call('POST', '/api/transactions', { portfolio_id: p, ticker: 'ABC', type: 'SELL', quantity: 50, price: 12, total: 600, date: '2025-01-01' });
    checkEq('SELL dated before the BUY → 400', early.status, 400);
    checkTruthy('error names the date and what was held', /2025-01-01/.test(early.body.error) && /only 0 shares/.test(early.body.error));
    const sameDay = await call('POST', '/api/transactions', { portfolio_id: p, ticker: 'ABC', type: 'SELL', quantity: 40, price: 12, total: 480, date: '2025-06-01' });
    checkEq('SELL on the BUY\'s own date (sorts after it) → 200', sameDay.status, 200);
    const later = await call('POST', '/api/transactions', { portfolio_id: p, ticker: 'ABC', type: 'SELL', quantity: 10, price: 12, total: 120, date: '2025-07-01' });
    checkEq('later SELL within holdings → 200', later.status, 200);
    const acb = (await call('GET', `/api/portfolios/${p}/summary`)).body.find(h => h.ticker === 'ABC');
    check('ACB = 50 of 100 shares at $10 → $500', acb?.acb, 500);

    section('52. DELETE / PUT – a BUY a later SELL relies on can\'t be removed');
    const del = await call('DELETE', `/api/transactions/${buy.body.id}`);
    checkEq('delete the BUY behind two SELLs → 400', del.status, 400);
    checkTruthy('error names the stranded SELL', /SELL of 40 ABC on 2025-06-01/.test(del.body.error));
    const edit = (body) => call('PUT', `/api/transactions/${buy.body.id}`,
      { portfolio_id: p, ticker: 'ABC', type: 'BUY', quantity: 100, price: 10, total: 1000, date: '2025-06-01', ...body });
    checkEq('shrink the BUY below what was sold → 400', (await edit({ quantity: 30, total: 300 })).status, 400);
    checkEq('re-date the BUY after the SELLs → 400', (await edit({ date: '2025-08-01' })).status, 400);
    checkEq('retype the BUY to a DIVIDEND → 400', (await edit({ type: 'DIVIDEND', quantity: 0 })).status, 400);
    checkEq('move the BUY to another ticker → 400', (await edit({ ticker: 'XYZ' })).status, 400);
    checkEq('shrink the BUY to exactly what was sold → 200', (await edit({ quantity: 50, total: 500 })).status, 200);
    checkEq('restore it → 200', (await edit({})).status, 200);
    checkEq('no-op edit with portfolio_id as a string → 200', (await edit({ portfolio_id: String(p) })).status, 200);
    const sell = await call('PUT', `/api/transactions/${later.body.id}`,
      { portfolio_id: p, ticker: 'ABC', type: 'SELL', quantity: 10, price: 12, total: 120, date: '2025-02-01' });
    checkEq('re-date a SELL to before the BUY → 400', sell.status, 400);
    checkEq('delete a SELL (frees shares) → 200', (await call('DELETE', `/api/transactions/${later.body.id}`)).status, 200);
    const cash = (await call('GET', '/api/portfolios')).body.find(x => x.id === p)?.cash_balance;
    check('rejected changes left cash untouched (10000 − 1000 + 480)', cash, 9480);

    section('53. Legacy uncovered SELL – unrelated changes still allowed');
    // A ledger written before this guard existed can already hold a short
    // SELL. Rejecting every later write to that position would freeze it.
    await led.db.run(
      "INSERT INTO transactions (portfolio_id, ticker, type, quantity, price, total, date) VALUES (?, 'ABC', 'SELL', 5, 10, 50, '2020-01-01')", p);
    checkEq('new covered SELL on that position → 200',
      (await call('POST', '/api/transactions', { portfolio_id: p, ticker: 'ABC', type: 'SELL', quantity: 5, price: 12, total: 60, date: '2025-09-01' })).status, 200);
    checkEq('new BUY on that position → 200',
      (await call('POST', '/api/transactions', { portfolio_id: p, ticker: 'ABC', type: 'BUY', quantity: 1, price: 10, total: 10, date: '2025-09-02' })).status, 200);

    section('54. CSV import – date-aware SELL check and atomic write');
    const csvHead = 'Date,Symbol,Portfolio,Type,Quantity,Price,Total\n';
    const backdated = await call('POST', '/api/import/csv', { csvData: `${csvHead}2025-01-15,ABC,LED,S,10,12,120` });
    checkEq('backdated CSV SELL not imported', backdated.body.imported, 0);
    checkTruthy('CSV error explains the date', /only 0 shares were held/.test(backdated.body.details?.errors?.[0]?.error));
    const inFile = await call('POST', '/api/import/csv', {
      csvData: `${csvHead}2025-10-01,NEW,LED,B,10,10,100\n2025-10-02,NEW,LED,S,5,11,55\n2025-09-30,NEW,LED,S,1,11,11`,
    });
    checkEq('BUY then SELL in one file → both imported', inFile.body.imported, 2);
    checkTruthy('SELL dated before the file\'s own BUY rejected', /2025-09-30/.test(inFile.body.details?.errors?.[0]?.error));

    const cashBefore = (await call('GET', '/api/portfolios')).body.find(x => x.id === p)?.cash_balance;
    const countBefore = (await call('GET', `/api/portfolios/${p}/transactions`)).body.length;
    // Force the batch to fail on its last statement: libSQL must roll back the
    // inserts that ran before it, so nothing is half-written.
    const realBatch = led.db.batch;
    led.db.batch = (stmts, mode) => realBatch([...stmts, { sql: 'INSERT INTO no_such_table VALUES (1)', args: [] }], mode);
    let failedImport;
    try {
      failedImport = await call('POST', '/api/import/csv', {
        csvData: `${csvHead}2025-11-01,QQQ,LED,B,1,50,50\n2025-11-01,RRR,LED,B,1,50,50`,
      });
    } finally {
      led.db.batch = realBatch;
    }
    checkEq('failing batch → 500', failedImport.status, 500);
    checkEq('no rows written', (await call('GET', `/api/portfolios/${p}/transactions`)).body.length, countBefore);
    check('cash_balance unchanged', (await call('GET', '/api/portfolios')).body.find(x => x.id === p)?.cash_balance, cashBefore);
  } finally {
    led.close();
  }

  // ── 55. Persistent login lockout ──────────────────────────────────────────
  section('55. Login lockout – parallel guesses capped, expiry resets the count');
  {
    const lock = await bootApp({ rateLimit: false });
    try {
      await req('POST', '/api/auth/setup', { username: 'owner', password: 'rightpass1' }, null, lock.base);
      const burst = await Promise.all(Array.from({ length: 25 }, () =>
        req('POST', '/api/auth/login', { username: 'owner', password: 'wrongpass' }, null, lock.base)));
      const tested = burst.filter(r => r.status === 401).length;
      checkTruthy(`at most 10 of 25 parallel guesses reach bcrypt (got ${tested})`, tested <= 10);
      checkEq('the rest → 429', burst.filter(r => r.status === 429).length, 25 - tested);
      checkEq('right password while locked → 429',
        (await req('POST', '/api/auth/login', { username: 'owner', password: 'rightpass1' }, null, lock.base)).status, 429);

      await lock.db.run("UPDATE users SET locked_until = '2000-01-01T00:00:00.000Z'");
      const afterExpiry = await req('POST', '/api/auth/login', { username: 'owner', password: 'wrongpass' }, null, lock.base);
      checkEq('one wrong guess after the lock expires → 401, not re-locked', afterExpiry.status, 401);
      const row = await lock.db.get('SELECT failed_login_attempts, locked_until FROM users');
      checkEq('count restarted at 1', Number(row.failed_login_attempts), 1);
      checkEq('lock cleared', row.locked_until, null);
      checkEq('right password → 200',
        (await req('POST', '/api/auth/login', { username: 'owner', password: 'rightpass1' }, null, lock.base)).status, 200);
      checkEq('count reset on success',
        Number((await lock.db.get('SELECT failed_login_attempts FROM users')).failed_login_attempts), 0);
      checkEq('non-string username → 400',
        (await req('POST', '/api/auth/login', { username: ['owner'], password: 'x' }, null, lock.base)).status, 400);
    } finally {
      lock.close();
    }
  }

  // ── 56. Setup closed on a public deployment without SETUP_TOKEN ───────────
  section('56. Setup – closed when allowOpenSetup is false and no token is set');
  {
    const closed = await bootApp({ allowOpenSetup: false });
    try {
      const session = await req('GET', '/api/auth/session', null, null, closed.base);
      checkEq('session asks for a token', session.body.setupTokenRequired, true);
      const attempt = await req('POST', '/api/auth/setup', { username: 'stranger', password: 'claimit123' }, null, closed.base);
      checkEq('setup → 403', attempt.status, 403);
      checkTruthy('error points at SETUP_TOKEN / user:create', /SETUP_TOKEN/.test(attempt.body.error));
      checkEq('no user created', Number((await closed.db.get('SELECT COUNT(*) AS n FROM users')).n), 0);
    } finally {
      closed.close();
    }
    const tokened = await bootApp({ allowOpenSetup: false, setupToken: 'let-me-in-123' });
    try {
      checkEq('wrong token → 403',
        (await req('POST', '/api/auth/setup', { username: 'owner', password: 'ownerpass1', setupToken: 'nope' }, null, tokened.base)).status, 403);
      checkEq('right token → 200',
        (await req('POST', '/api/auth/setup', { username: 'owner', password: 'ownerpass1', setupToken: 'let-me-in-123' }, null, tokened.base)).status, 200);
    } finally {
      tokened.close();
    }
  }

  // ── 57. Market-data fetches carry a timeout ───────────────────────────────
  section('57. fetchTMXQuote / fetchYahooQuote pass an abort signal');
  {
    const { fetchTMXQuote, fetchYahooQuote } = require('./app');
    const realFetch = global.fetch;
    const seen = [];
    global.fetch = async (url, opts = {}) => {
      seen.push({ url: String(url), signal: opts.signal });
      const body = String(url).includes('getcrumb') ? 'crumb123'
        : String(url).includes('tmx') ? { data: { getQuoteBySymbol: { price: 1 } } }
        : { chart: { result: [{ meta: { regularMarketPrice: 1 } }] } };
      return {
        ok: true, status: 200,
        headers: { getSetCookie: () => ['A=1; path=/'], get: () => null },
        json: async () => body, text: async () => body,
      };
    };
    try {
      await fetchTMXQuote('ABC');
      await fetchYahooQuote('AAPL');
    } finally {
      global.fetch = realFetch;
    }
    checkTruthy(`${seen.length} outbound requests made`, seen.length >= 4);
    checkTruthy('every request has an AbortSignal', seen.every(s => s.signal instanceof AbortSignal));
  }

  // ── 58-64. Stock splits ────────────────────────────────────────────────────
  const sp = await bootApp();
  try {
    const setup = await req('POST', '/api/auth/setup', { username: 'owner', password: 'splitpass1' }, null, sp.base);
    const cookie = extractToken(setup.cookie);
    const call = (method, path, body) => req(method, path, body, cookie, sp.base);
    const a = (await call('POST', '/api/portfolios', { name: 'TFSA', code: 'TFSA' })).body.id;
    const b = (await call('POST', '/api/portfolios', { name: 'RRSP', code: 'RRSP' })).body.id;
    const c = (await call('POST', '/api/portfolios', { name: 'Cash', code: 'CSH' })).body.id;
    for (const id of [a, b, c]) {
      await call('POST', '/api/transactions', { portfolio_id: id, type: 'CONTRIBUTION', total: 50000, date: '2025-01-01' });
    }
    const buyA = await call('POST', '/api/transactions', { portfolio_id: a, ticker: 'GRT.UN', type: 'BUY', quantity: 100, price: 90, total: 9000, commission: 10, date: '2025-03-01' });
    await call('POST', '/api/transactions', { portfolio_id: b, ticker: 'GRT.UN', type: 'BUY', quantity: 40, price: 80, total: 3200, date: '2025-04-01' });
    await call('POST', '/api/transactions', { portfolio_id: b, ticker: 'GRT.UN', type: 'SELL', quantity: 10, price: 85, total: 850, date: '2025-05-01' });
    // C buys on the effective date itself, at a post-split price: not split again.
    await call('POST', '/api/transactions', { portfolio_id: c, ticker: 'GRT.UN', type: 'BUY', quantity: 30, price: 30, total: 900, date: '2026-11-24' });
    await call('PUT', `/api/portfolios/${a}/stocks/GRT.UN`, { dividend_per_share: 0.3, dividend_frequency: 'Monthly' });
    const holding = async (pid) => (await call('GET', `/api/portfolios/${pid}/summary`)).body.find(h => h.ticker === 'GRT.UN');
    const cashOf = async (pid) => (await call('GET', '/api/portfolios')).body.find(p => p.id === pid)?.cash_balance;
    const cashA = await cashOf(a);

    section('58. POST /api/splits – validation');
    const split = (body) => call('POST', '/api/splits', { ticker: 'GRT.UN', date: '2026-11-24', new_units: 3, old_units: 1, ...body });
    checkEq('bad ticker → 400', (await split({ ticker: 'bad ticker!' })).status, 400);
    checkEq('bad date → 400', (await split({ date: '2026-02-30' })).status, 400);
    checkEq('future date → 400', (await split({ date: '2099-01-01' })).status, 400);
    checkEq('zero units → 400', (await split({ new_units: 0 })).status, 400);
    checkEq('1-for-1 → 400', (await split({ new_units: 2, old_units: 2 })).status, 400);
    const nobody = await split({ ticker: 'ZZZ' });
    checkEq('ticker nobody held → 400', nobody.status, 400);
    checkTruthy('error says nobody held it', /No portfolio held ZZZ/.test(nobody.body.error));
    checkEq('SPLIT via POST /api/transactions → 400',
      (await call('POST', '/api/transactions', { portfolio_id: a, ticker: 'GRT.UN', type: 'SPLIT', quantity: 200, date: '2026-11-24' })).status, 400);

    section('59. POST /api/splits – GRT.UN 3-for-1 across portfolios');
    const rec = await split({});
    checkEq('record split → 200', rec.status, 200);
    checkEq('applied to the two portfolios that held it going in', rec.body.portfolios?.length, 2);
    const recA = rec.body.portfolios?.find(p => p.portfolio_id === a);
    const recB = rec.body.portfolios?.find(p => p.portfolio_id === b);
    check('TFSA: 100 → +200 units', recA?.units_added, 200);
    check('RRSP: 30 held (40 − 10) → +60 units', recB?.units_added, 60);
    const hA = await holding(a);
    check('TFSA now holds 300 units', hA?.shares, 300);
    check('TFSA ACB unchanged at $9,010', hA?.acb, 9010);
    check('TFSA ACB per unit falls to $30', hA?.buy_price, 30);
    check('RRSP now holds 90 units', (await holding(b))?.shares, 90);
    check('same-day post-split BUY in CSH not multiplied (30 units)', (await holding(c))?.shares, 30);
    check('cash untouched by the split', await cashOf(a), cashA);
    check('per-unit dividend rescaled $0.30 → $0.10', hA?.dividend_per_share, 0.1);
    const splitRow = (await call('GET', `/api/portfolios/${a}/transactions`)).body.find(t => t.type === 'SPLIT');
    check('SPLIT row stores the ratio', splitRow?.split_ratio, 3);
    checkEq('SPLIT row carries the position\'s market forward', splitRow?.market, 'TMX');
    checkEq('same split again → 409', (await split({})).status, 409);
    checkEq('editing a SPLIT → 400',
      (await call('PUT', `/api/transactions/${splitRow.id}`, { portfolio_id: a, ticker: 'GRT.UN', type: 'SPLIT', quantity: 1, date: '2026-11-24' })).status, 400);
    checkEq('turning a BUY into a SPLIT → 400',
      (await call('PUT', `/api/transactions/${buyA.body.id}`, { portfolio_id: a, ticker: 'GRT.UN', type: 'SPLIT', quantity: 1, date: '2025-03-01' })).status, 400);

    section('60. Splits stay right when earlier rows change');
    const forgot = await call('POST', '/api/transactions', { portfolio_id: a, ticker: 'GRT.UN', type: 'BUY', quantity: 10, price: 90, total: 900, date: '2025-06-01' });
    checkEq('backdated pre-split BUY → 200', forgot.status, 200);
    const splitQty = async () => (await call('GET', `/api/portfolios/${a}/transactions`)).body.find(t => t.type === 'SPLIT')?.quantity;
    check('split re-derived: 110 × 2 = 220 added', await splitQty(), 220);
    check('TFSA holds 330 units', (await holding(a))?.shares, 330);
    const moved = await call('PUT', `/api/transactions/${forgot.body.id}`, { portfolio_id: a, ticker: 'GRT.UN', type: 'BUY', quantity: 10, price: 30, total: 300, date: '2026-11-24' });
    checkEq('re-date that BUY to the split day → 200', moved.status, 200);
    check('split back to 200 added', await splitQty(), 200);
    check('TFSA holds 310 units', (await holding(a))?.shares, 310);
    checkEq('delete it → 200', (await call('DELETE', `/api/transactions/${forgot.body.id}`)).status, 200);
    check('TFSA back to 300 units', (await holding(a))?.shares, 300);

    const postSell = await call('POST', '/api/transactions', { portfolio_id: a, ticker: 'GRT.UN', type: 'SELL', quantity: 300, price: 31, total: 9300, date: '2026-11-24' });
    checkEq('sell all 300 post-split units → 200', postSell.status, 200);
    checkEq('deleting the original BUY now strands that SELL → 400',
      (await call('DELETE', `/api/transactions/${buyA.body.id}`)).status, 400);

    section('61. Deleting a SPLIT');
    checkEq('delete the split while a post-split SELL needs its units → 400',
      (await call('DELETE', `/api/transactions/${splitRow.id}`)).status, 400);
    await call('DELETE', `/api/transactions/${postSell.body.id}`);
    checkEq('after removing that SELL → 200', (await call('DELETE', `/api/transactions/${splitRow.id}`)).status, 200);
    const undone = await holding(a);
    check('units back to 100', undone?.shares, 100);
    check('per-unit dividend restored to $0.30', undone?.dividend_per_share, 0.3);
    const again = await split({});
    checkEq('record it again → 200, filling in only TFSA', again.status, 200);
    checkEq('applied to TFSA only', again.body.portfolios?.map(p => p.code).join(), 'TFSA');
    checkEq('RRSP reported as already recorded', again.body.already_recorded?.join(), 'RRSP');

    section('62. CSV import and splits');
    const csvHead = 'Date,Symbol,Portfolio,Type,Quantity,Price,Total\n';
    const csvSplit = await call('POST', '/api/import/csv', { csvData: `${csvHead}2026-11-24,GRT.UN,TFSA,SPLIT,3,0,0` });
    checkEq('SPLIT row in CSV not imported', csvSplit.body.imported, 0);
    checkTruthy('CSV says use the split form', /split form/.test(csvSplit.body.details?.errors?.[0]?.error));
    const csv = await call('POST', '/api/import/csv', {
      csvData: `${csvHead}2025-07-01,GRT.UN,TFSA,B,5,90,450\n2026-11-24,GRT.UN,TFSA,S,315,31,9765`,
    });
    checkEq('pre-split BUY + sell of all post-split units → both imported', csv.body.imported, 2);
    check('split re-derived from the CSV row: 105 × 2 = 210', await splitQty(), 210);
    checkEq('position closed', await holding(a), undefined);

    section('63. Consolidation and backup round-trip');
    await call('POST', '/api/transactions', { portfolio_id: b, ticker: 'PENNY', type: 'BUY', quantity: 1000, price: 0.5, total: 500, date: '2025-02-01' });
    const consol = await call('POST', '/api/splits', { ticker: 'PENNY', date: '2026-01-15', new_units: 1, old_units: 10 });
    checkEq('1-for-10 consolidation → 200', consol.status, 200);
    check('−900 units', consol.body.portfolios?.[0]?.units_added, -900);
    const penny = (await call('GET', `/api/portfolios/${b}/summary`)).body.find(h => h.ticker === 'PENNY');
    check('100 units left', penny?.shares, 100);
    check('ACB per unit $5', penny?.buy_price, 5);
    checkEq('selling 101 post-consolidation units → 400',
      (await call('POST', '/api/transactions', { portfolio_id: b, ticker: 'PENNY', type: 'SELL', quantity: 101, price: 6, total: 606, date: '2026-02-01' })).status, 400);
    const exported = (await call('GET', '/api/export')).body;
    const restore = await call('POST', '/api/import', exported);
    checkEq('backup with a negative-quantity SPLIT restores → 200', restore.status, 200);
    check('PENNY still 100 units after restore',
      (await call('GET', `/api/portfolios/${b}/summary`)).body.find(h => h.ticker === 'PENNY')?.shares, 100);

    section('64. Monthly ACB walks the split');
    const months = (await call('GET', '/api/summary/monthly-acb')).body;
    const nov = months.find(m => m.year === 2026 && m.month === 11)?.total_acb;
    checkTruthy('monthly ACB has a Nov 2026 row', nov != null);
  } finally {
    sp.close();
  }

  // ── 65. Migration: an older table gains SPLIT + split_ratio, data kept ─────
  section('65. Migration – old transactions table widened atomically');
  {
    const { createClient } = require('@libsql/client');
    const url = tempDbUrl();
    const raw = createClient({ url });
    await raw.executeMultiple(`
      CREATE TABLE portfolios (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE);
      CREATE TABLE transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, portfolio_id INTEGER NOT NULL, ticker TEXT NOT NULL DEFAULT 'CASH',
        type TEXT NOT NULL CHECK(type IN ('BUY','SELL','DIVIDEND','DIVIDEND_REINVEST','CONTRIBUTION','WITHDRAWAL','TRANSFER_IN','TRANSFER_OUT')),
        quantity REAL NOT NULL DEFAULT 0, price REAL NOT NULL DEFAULT 0, total REAL NOT NULL DEFAULT 0,
        commission REAL DEFAULT 0, date TEXT NOT NULL, market TEXT DEFAULT 'TMX', transfer_peer_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (portfolio_id) REFERENCES portfolios (id) ON DELETE CASCADE);
      INSERT INTO portfolios (id, name, code) VALUES (1, 'Old', 'OLD');
      INSERT INTO transactions (id, portfolio_id, ticker, type, quantity, price, total, date, created_at)
        VALUES (7, 1, 'ABC', 'BUY', 10, 5, 50, '2024-01-02', '2024-01-02 15:00:00');
      CREATE TABLE transactions_new (id INTEGER);
    `);
    raw.close();
    const migrated = await createDb(url);
    const ddl = (await migrated.get(`SELECT sql FROM sqlite_master WHERE name = 'transactions'`)).sql;
    checkTruthy('CHECK now allows SPLIT', ddl.includes("'SPLIT'"));
    checkTruthy('split_ratio column added', ddl.includes('split_ratio'));
    const row = await migrated.get('SELECT * FROM transactions WHERE id = 7');
    checkEq('row kept with its id', Number(row?.id), 7);
    checkEq('created_at kept', row?.created_at, '2024-01-02 15:00:00');
    checkEq('leftover transactions_new from a failed run cleared',
      (await migrated.get(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'transactions_new'`)).n, 0);
    await migrated.run(
      "INSERT INTO transactions (portfolio_id, ticker, type, quantity, date, split_ratio) VALUES (1, 'ABC', 'SPLIT', 10, '2024-06-01', 2)");
    checkEq('a SPLIT row now inserts', Number((await migrated.get("SELECT COUNT(*) AS n FROM transactions WHERE type = 'SPLIT'")).n), 1);
    const again = await createDb(url);
    checkEq('re-running migrations is a no-op', Number((await again.get('SELECT COUNT(*) AS n FROM transactions')).n), 2);
    await migrated.close();
    await again.close();
  }
}

// ─── Boot and run ────────────────────────────────────────────────────────────

(async () => {
  const main = await bootApp({ rateLimit: false }); // disabled so the many login attempts below aren't throttled
  BASE = main.base;
  console.log(`Auth test server on ${BASE}\n`);

  try {
    await run();
  } catch (e) {
    console.error('\nFATAL:', e);
    failed++;
  }

  main.close();
  cleanupTempDbs();

  const total = passed + failed;
  console.log(`\n${'═'.repeat(58)}`);
  console.log(`  ${total} tests   ${passed} passed   ${failed} failed`);
  console.log(`${'═'.repeat(58)}\n`);
  process.exit(failed > 0 ? 1 : 0);
})();
