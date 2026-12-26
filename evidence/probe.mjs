#!/usr/bin/env node
// DSH-6 composite probe — real data server + Vite dev proxy + real factory
// data (read-only) and a scratch FACTORY_ROOT for corrupt/empty cases.
// Never writes factory state: factory files are hashed before/after.
// Writes evidence/composite-probe.json; exits 1 on any failed check.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const EVIDENCE_DIR = path.join(ROOT, 'evidence');
// FND-01 (DSH-6 review): re-verification must never rewrite the artifact it
// verifies. Default output goes to a temp path; regenerating the committed
// evidence is deliberate: `node evidence/probe.mjs --out evidence/composite-probe.json`.
const outArgIdx = process.argv.indexOf('--out');
const OUT_PATH = outArgIdx !== -1 && process.argv[outArgIdx + 1]
  ? path.resolve(process.argv[outArgIdx + 1])
  : path.join(os.tmpdir(), `dsh6-probe-${process.pid}.json`);
const SERVER_PORT = 8765; // vite.config.ts proxies /api -> 127.0.0.1:8765
const VITE_PORT = 5183;
const FACTORY_ROOT = process.env.FACTORY_ROOT || path.join(os.homedir(), 'Work', 'software-factory');
const REAL_BASE = `http://127.0.0.1:${SERVER_PORT}`;
const VITE_BASE = `http://127.0.0.1:${VITE_PORT}`;

const checks = [];
function check(name, pass, detail) {
  checks.push({ name, pass: Boolean(pass), detail });
  if (!pass) process.stderr.write(`FAIL ${name}: ${JSON.stringify(detail)}\n`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(url, tries = 160) {
  let last = '';
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return res;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`not ready: ${url} (${last})`);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function factoryStateDigest(root) {
  const files = [];
  const runsDir = path.join(root, 'runs');
  if (fs.existsSync(runsDir)) {
    for (const run of fs.readdirSync(runsDir).sort()) {
      const ledger = path.join(runsDir, run, 'ledger.jsonl');
      if (fs.existsSync(ledger)) files.push(ledger);
    }
  }
  const findings = path.join(root, 'state', 'findings.jsonl');
  if (fs.existsSync(findings)) files.push(findings);
  const entries = files.map((f) => ({ file: path.relative(root, f), sha256: sha256File(f) }));
  const combined = crypto.createHash('sha256')
    .update(entries.map((e) => `${e.file}:${e.sha256}`).join('\n'))
    .digest('hex');
  return { files: entries.length, combined_sha256: combined, entries };
}

async function getJson(base, pathname) {
  const res = await fetch(base + pathname);
  const body = await res.json();
  return { status: res.status, body, headers: { allow: res.headers.get('allow') } };
}

const children = [];
function startServer(root, port) {
  const proc = spawn('python3', [path.join(ROOT, 'server.py'), '--port', String(port)], {
    env: { ...process.env, FACTORY_ROOT: root },
    stdio: 'ignore',
  });
  children.push(proc);
  return proc;
}

function startVite(port) {
  const proc = spawn(process.execPath, [
    path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'),
    '--port', String(port),
    '--strictPort',
    '--host', '127.0.0.1',
  ], { cwd: ROOT, stdio: 'ignore' });
  children.push(proc);
  return proc;
}

const scratchDirs = [];

async function main() {
  const evidence = {
    story: 'DSH-6',
    probe: 'composite end-to-end: real server.py + Vite dev proxy + scratch corrupt/empty root',
    factory_root: '$HOME/Work/software-factory',
    real_server: { port: SERVER_PORT, base: REAL_BASE },
    dev_proxy: { port: VITE_PORT, base: VITE_BASE },
  };

  const before = factoryStateDigest(FACTORY_ROOT);
  check('real factory data present (runs + findings)', before.files >= 3, { files: before.files });

  // --- 1. Real factory data through the real server (direct) ----------------
  startServer(FACTORY_ROOT, SERVER_PORT);
  await waitFor(REAL_BASE + '/api/runs');

  const runsRes = await getJson(REAL_BASE, '/api/runs');
  const runs = runsRes.body;
  check('GET /api/runs returns discovered real runs', runsRes.status === 200 && Array.isArray(runs) && runs.includes('prod-1'),
    { status: runsRes.status, runs });

  const ledgerCounts = {};
  let ledgersOk = true;
  for (const run of Array.isArray(runs) ? runs : []) {
    const res = await getJson(REAL_BASE, '/api/ledger?run=' + encodeURIComponent(run));
    ledgerCounts[run] = Array.isArray(res.body) ? res.body.length : res.body;
    if (res.status !== 200 || !Array.isArray(res.body)) ledgersOk = false;
  }
  check('GET /api/ledger?run=<id> returns row arrays for every real run', ledgersOk, ledgerCounts);

  const findingsRes = await getJson(REAL_BASE, '/api/findings');
  const findingsRows = Array.isArray(findingsRes.body) ? findingsRes.body : [];
  check('GET /api/findings returns findings rows (includes escaped defects)', findingsRes.status === 200 && findingsRows.length > 0,
    { status: findingsRes.status, rows: findingsRows.length });

  const postRes = await fetch(REAL_BASE + '/api/runs', { method: 'POST' });
  check('non-GET is refused 405 with Allow: GET', postRes.status === 405 && postRes.headers.get('allow') === 'GET',
    { status: postRes.status, allow: postRes.headers.get('allow') });

  // --- 2. Vite dev proxy in front of the real server ------------------------
  startVite(VITE_PORT);
  const indexRes = await waitFor(VITE_BASE + '/');
  const indexHtml = await indexRes.text();
  check('dev server serves the built-app entry HTML', indexRes.status === 200 && indexHtml.includes('<div id="root">'),
    { status: indexRes.status, bytes: indexHtml.length });

  const proxiedRuns = await getJson(VITE_BASE, '/api/runs');
  check('dev proxy /api/runs matches direct real server', JSON.stringify(proxiedRuns.body) === JSON.stringify(runs),
    { runs: proxiedRuns.body });

  const proxiedProd = await getJson(VITE_BASE, '/api/ledger?run=prod-1');
  const directProd = await getJson(REAL_BASE, '/api/ledger?run=prod-1');
  check('dev proxy /api/ledger?run=prod-1 matches direct real server',
    JSON.stringify(proxiedProd.body) === JSON.stringify(directProd.body),
    { rows: Array.isArray(proxiedProd.body) ? proxiedProd.body.length : proxiedProd.body });

  const proxiedFindings = await getJson(VITE_BASE, '/api/findings');
  check('dev proxy /api/findings matches direct real server',
    JSON.stringify(proxiedFindings.body) === JSON.stringify(findingsRes.body),
    { rows: Array.isArray(proxiedFindings.body) ? proxiedFindings.body.length : proxiedFindings.body });

  // --- 3. Real-render composite probe through the proxy (jsdom App) ---------
  const renderRun = spawnSync(process.execPath, [
    path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'),
    'run', 'src/composite.e2e.test.tsx', '-t', 'REAL_PROBE',
  ], {
    cwd: ROOT,
    env: { ...process.env, PROBE_BASE: VITE_BASE },
    encoding: 'utf8',
  });
  const renderOut = (renderRun.stdout || '') + (renderRun.stderr || '');
  const ansi = /\x1b\[[0-9;]*m/g;
  const cleanOut = renderOut.replace(ansi, '');
  const testLine = cleanOut.split('\n').find((l) => /Tests\s+\d+ passed/.test(l))?.trim() ?? null;
  check('REAL_PROBE: composite renders real runs and recomputes on scope change (via dev proxy)',
    renderRun.status === 0 && testLine != null,
    { exit: renderRun.status, summary: testLine,
      tail: cleanOut.trim().split('\n').slice(-4).join('\n') });
  evidence.real_render_probe = { exit: renderRun.status, summary: testLine };

  // --- 4. Scratch FACTORY_ROOT: corrupt + empty copies (never real state) ---
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh6-probe-'));
  scratchDirs.push(scratch);
  const prodLedger = path.join(FACTORY_ROOT, 'runs', 'prod-1', 'ledger.jsonl');
  const prodRows = fs.readFileSync(prodLedger, 'utf8');
  fs.mkdirSync(path.join(scratch, 'runs', 'good-run'), { recursive: true });
  fs.writeFileSync(path.join(scratch, 'runs', 'good-run', 'ledger.jsonl'), prodRows);
  fs.mkdirSync(path.join(scratch, 'runs', 'corrupt-run'), { recursive: true });
  fs.writeFileSync(path.join(scratch, 'runs', 'corrupt-run', 'ledger.jsonl'), prodRows + '{"event": "broken"\n');
  fs.mkdirSync(path.join(scratch, 'runs', 'empty-run'), { recursive: true });
  fs.writeFileSync(path.join(scratch, 'runs', 'empty-run', 'ledger.jsonl'), '');
  fs.mkdirSync(path.join(scratch, 'state'), { recursive: true });
  fs.copyFileSync(path.join(FACTORY_ROOT, 'state', 'findings.jsonl'), path.join(scratch, 'state', 'findings.jsonl'));

  const scratchPort = await freePort();
  startServer(scratch, scratchPort);
  const scratchBase = `http://127.0.0.1:${scratchPort}`;
  await waitFor(scratchBase + '/api/runs');

  const scratchRuns = await getJson(scratchBase, '/api/runs');
  check('scratch root discovers good/corrupt/empty runs', JSON.stringify(scratchRuns.body) === JSON.stringify(['corrupt-run', 'empty-run', 'good-run']),
    { runs: scratchRuns.body });

  const corruptRes = await getJson(scratchBase, '/api/ledger?run=corrupt-run');
  const corruptErr = corruptRes.body && typeof corruptRes.body === 'object' ? corruptRes.body.error : null;
  check('corrupt ledger yields 200 {error: "<file>: <reason>"} naming file + reason',
    corruptRes.status === 200 && typeof corruptErr === 'string'
      && /^runs\/corrupt-run\/ledger\.jsonl: .+/.test(corruptErr),
    { status: corruptRes.status, error: corruptErr });

  const goodRes = await getJson(scratchBase, '/api/ledger?run=good-run');
  const emptyRes = await getJson(scratchBase, '/api/ledger?run=empty-run');
  const scratchFindings = await getJson(scratchBase, '/api/findings');
  check('other scratch sources still return rows (good ledger + findings) while empty run returns []',
    Array.isArray(goodRes.body) && goodRes.body.length === (Array.isArray(directProd.body) ? directProd.body.length : -1)
      && Array.isArray(emptyRes.body) && emptyRes.body.length === 0
      && Array.isArray(scratchFindings.body) && scratchFindings.body.length === findingsRows.length,
    { good_rows: Array.isArray(goodRes.body) ? goodRes.body.length : goodRes.body,
      empty_rows: Array.isArray(emptyRes.body) ? emptyRes.body.length : emptyRes.body,
      findings_rows: Array.isArray(scratchFindings.body) ? scratchFindings.body.length : scratchFindings.body });

  evidence.scratch_probes = {
    runs: scratchRuns.body,
    corrupt: { status: corruptRes.status, error: corruptErr },
    good_rows: Array.isArray(goodRes.body) ? goodRes.body.length : goodRes.body,
    empty_rows: Array.isArray(emptyRes.body) ? emptyRes.body.length : emptyRes.body,
    findings_rows: Array.isArray(scratchFindings.body) ? scratchFindings.body.length : scratchFindings.body,
  };

  // --- 5. Read-only invariant: factory files unchanged ----------------------
  const after = factoryStateDigest(FACTORY_ROOT);
  check('real factory state byte-identical before/after probes (read-only)',
    before.combined_sha256 === after.combined_sha256 && before.files === after.files,
    { before: before.combined_sha256, after: after.combined_sha256, files: before.files });

  evidence.real_data = {
    runs,
    ledger_rows: ledgerCounts,
    findings_rows: findingsRows.length,
    read_only: { before_sha256: before.combined_sha256, after_sha256: after.combined_sha256, unchanged: before.combined_sha256 === after.combined_sha256 },
  };
  evidence.checks = checks;
  evidence.success = checks.every((c) => c.pass);
  evidence.summary = { total: checks.length, passed: checks.filter((c) => c.pass).length, failed: checks.filter((c) => !c.pass).length };

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(evidence, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ success: evidence.success, summary: evidence.summary, checks }, null, 2) + '\n');
  if (!evidence.success) process.exitCode = 1;
}

try {
  await main();
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  for (const child of children) {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
}
