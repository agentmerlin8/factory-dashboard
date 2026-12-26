// DSH-6 composite end-to-end — real data server (python3 server.py) over real
// HTTP, real JSONL files on disk under a scratch FACTORY_ROOT (never the real
// factory state), plus the computed contrast audit. No mocked fetch routes for
// these probes: the React app talks to the read-only server process.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
// Node builtins are loaded only by this probe test; the project tsconfig
// deliberately ships browser types only (no @types/node), so suppress the
// missing-declaration diagnostics for these five harness imports.
// @ts-ignore
import { execFileSync, spawn } from 'node:child_process';
// @ts-ignore
import fs from 'node:fs';
// @ts-ignore
import net from 'node:net';
// @ts-ignore
import os from 'node:os';
// @ts-ignore
import path from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from './App';
import { controlRun, factoryRun, findings } from './data/fixtures';

interface ChildProcess { kill(signal?: string): boolean }
declare const process: {
  cwd(): string;
  env: Record<string, string | undefined>;
  execPath: string;
};

// vitest runs with the project root as cwd; the server script lives there.
const REPO_ROOT = process.cwd();
const rawFetch = globalThis.fetch.bind(globalThis);
const PROBE_BASE = process.env.PROBE_BASE;

interface ServerProc {
  base: string;
  root: string;
  proc: ChildProcess;
}

const servers: ServerProc[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close();
        reject(new Error('no port assigned'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(base: string): Promise<void> {
  let last = '';
  for (let i = 0; i < 120; i++) {
    try {
      const res = await rawFetch(base + '/api/runs');
      if (res.ok) return;
      last = 'HTTP ' + res.status;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`server at ${base} did not become ready: ${last}`);
}

function writeJsonl(file: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = rows.map((r) => JSON.stringify(r)).join('\n');
  fs.writeFileSync(file, rows.length > 0 ? body + '\n' : '');
}

/** Scratch FACTORY_ROOT with fixture LEDGERS + findings copied to disk.
 * `ledgers` maps run id -> rows, or a raw string for the corrupt case. */
function makeFactoryRoot(ledgers: Record<string, unknown[] | string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh6-e2e-'));
  for (const [run, content] of Object.entries(ledgers)) {
    const file = path.join(root, 'runs', run, 'ledger.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (typeof content === 'string') {
      fs.writeFileSync(file, content);
    } else {
      writeJsonl(file, content);
    }
  }
  writeJsonl(path.join(root, 'state', 'findings.jsonl'), findings);
  return root;
}

async function startServer(ledgers: Record<string, unknown[] | string>): Promise<ServerProc> {
  const root = makeFactoryRoot(ledgers);
  const port = await freePort();
  const proc = spawn('python3', [path.join(REPO_ROOT, 'server.py'), '--port', String(port)], {
    env: { ...process.env, FACTORY_ROOT: root },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  await waitForServer(base);
  const s = { base, root, proc };
  servers.push(s);
  return s;
}

/** Rewrite the app's relative /api URLs to the real server's origin. */
function stubServerFetch(base: string): void {
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' && input.startsWith('/') ? base + input : input;
    return rawFetch(url as string, init);
  });
}

function cardValue(label: string): string {
  return screen.getByText(label).nextElementSibling?.textContent ?? '';
}

function rowStoryIds(): string[] {
  const table = screen.getByRole('table');
  return within(table).getAllByRole('row').slice(1)
    .map((r) => within(r).getAllByRole('cell')[0].textContent ?? '');
}

function barTitles(label: string): string[] {
  const chart = screen.getByRole('img', { name: label });
  return Array.from(chart.querySelectorAll('.dash-bar-col')).map((b) => b.getAttribute('title') ?? '');
}

async function loadedRunButton(name: string): Promise<HTMLElement> {
  await waitFor(() => expect(screen.getByRole('button', { name })).toBeInTheDocument());
  return screen.getByRole('button', { name });
}

let clean: ServerProc;
let corrupt: ServerProc;

beforeAll(async () => {
  clean = await startServer({
    'demo-run': factoryRun.rows,
    'control-run': controlRun.rows,
    'empty-run': [],
  });
  corrupt = await startServer({
    'demo-run': factoryRun.rows,
    'control-run': controlRun.rows,
    'empty-run': [],
    'corrupt-run': '{"event":"dispatch_completed", not valid json\n',
  });
}, 30000);

afterAll(() => {
  for (const s of servers) {
    s.proc.kill('SIGTERM');
    fs.rmSync(s.root, { recursive: true, force: true });
  }
});

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('composite e2e against real data server', () => {
  it('scope change recomputes cards + table + trends together', async () => {
    stubServerFetch(clean.base);
    render(<App />);
    await loadedRunButton('demo-run');
    expect(cardValue('Total tokens')).toBe('1565');
    expect(cardValue('Escaped defects')).toBe('3');
    expect(rowStoryIds().sort()).toEqual(['CTL-1', 'STY-A', 'STY-B', 'STY-C']);
    expect(barTitles('Escaped defects per story')).toHaveLength(4);

    fireEvent.click(screen.getByRole('button', { name: 'demo-run' }));
    expect(cardValue('Total tokens')).toBe('565');
    expect(cardValue('Escaped defects')).toBe('2');
    expect(cardValue('Overhead ratio')).toBe('2.42');
    expect(rowStoryIds().sort()).toEqual(['STY-A', 'STY-B', 'STY-C']);
    expect(barTitles('Review rounds per story')).toHaveLength(3);
    expect(barTitles('Escaped defects per story')).toHaveLength(3);

    fireEvent.click(screen.getByRole('button', { name: 'control-run' }));
    expect(cardValue('Total tokens')).toBe('1000');
    expect(cardValue('Escaped defects')).toBe('1');
    expect(cardValue('Mean review rounds')).toBe('not recorded');
    expect(rowStoryIds()).toEqual(['CTL-1']);
    expect(screen.getByText(/no factory-arm stories/i)).toBeInTheDocument();
    expect(barTitles('Escaped defects per story')).toEqual(['control-run/CTL-1 (ctl): not recorded']);
    const mix = screen.getByRole('img', { name: 'Model mix (tokens)' });
    expect(within(mix).getByText('coder-model')).toBeInTheDocument();
    expect(within(mix).queryByText('review-model')).not.toBeInTheDocument();
  });

  it('persists prefs across reload and falls back to all for a stale saved scope', async () => {
    stubServerFetch(clean.base);
    const first = render(<App />);
    await loadedRunButton('demo-run');
    fireEvent.click(screen.getByRole('button', { name: 'control-run' }));
    expect(JSON.parse(localStorage.getItem('factory-dash:prefs') ?? '{}')).toEqual({ run: 'control-run' });
    first.unmount();

    const second = render(<App />);
    await loadedRunButton('demo-run');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'control-run' })).toHaveAttribute('aria-pressed', 'true'));
    expect(cardValue('Total tokens')).toBe('1000');
    second.unmount();

    localStorage.setItem('factory-dash:prefs', JSON.stringify({ run: 'deleted-run' }));
    render(<App />);
    await loadedRunButton('demo-run');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'all' })).toHaveAttribute('aria-pressed', 'true'));
    expect(cardValue('Total tokens')).toBe('1565');
  });

  it('keyboard: scope + sort operable in DOM order; aria-pressed and aria-sort track state', async () => {
    const user = userEvent.setup();
    stubServerFetch(clean.base);
    render(<App />);
    await loadedRunButton('demo-run');

    const scopeGroup = screen.getByRole('group', { name: /select run scope/i });
    const scopeButtons = within(scopeGroup).getAllByRole('button');
    expect(scopeButtons.map((b) => b.textContent)).toEqual(['all', 'control-run', 'demo-run', 'empty-run']);
    expect(scopeButtons[0]).toHaveAttribute('aria-pressed', 'true');
    for (const b of scopeButtons.slice(1)) expect(b).toHaveAttribute('aria-pressed', 'false');

    // Tab order matches DOM order: scope buttons, then the three sort headers.
    const expectedOrder = ['all', 'control-run', 'demo-run', 'empty-run', 'Rounds', 'Escaped', 'Wall s'];
    const seen: string[] = [];
    for (let i = 0; i < expectedOrder.length; i++) {
      await user.tab();
      seen.push(document.activeElement?.textContent ?? '');
    }
    expect(seen).toEqual(expectedOrder);
    // The active scope is identifiable without relying on color alone: it
    // carries aria-pressed (CSS audit separately checks the non-color cue).
    expect(screen.getByRole('button', { name: 'all' })).toHaveAttribute('aria-pressed', 'true');

    // Drive a scope change with the keyboard: focus 'all', tab to demo-run.
    screen.getByRole('button', { name: 'all' }).focus();
    await user.tab(); // control-run
    await user.tab(); // demo-run
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'demo-run' }));
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'demo-run' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'all' })).toHaveAttribute('aria-pressed', 'false');
    expect(cardValue('Total tokens')).toBe('565');
    expect(rowStoryIds().sort()).toEqual(['STY-A', 'STY-B', 'STY-C']);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'demo-run' }));

    // Keyboard sort: tab from demo-run through empty-run to the sort headers.
    await user.tab(); // empty-run
    await user.tab(); // Rounds
    expect(document.activeElement?.textContent).toBe('Rounds');
    await user.keyboard('{Enter}'); // rounds desc -> asc
    const roundsHeader = screen.getByRole('columnheader', { name: /rounds/i });
    expect(roundsHeader).toHaveAttribute('aria-sort', 'ascending');
    expect(rowStoryIds()).toEqual(['STY-A', 'STY-B', 'STY-C']);

    await user.tab(); // Escaped
    expect(document.activeElement?.textContent).toBe('Escaped');
    await user.keyboard(' '); // Space activates sort header too
    expect(screen.getByRole('columnheader', { name: /escaped/i })).toHaveAttribute('aria-sort', 'descending');
    expect(screen.getByRole('columnheader', { name: /rounds/i })).toHaveAttribute('aria-sort', 'none');
    expect(rowStoryIds()[0]).toBe('STY-A');

    await user.tab(); // Wall s
    expect(document.activeElement?.textContent).toBe('Wall s');
    await user.keyboard('{Enter}');
    expect(screen.getByRole('columnheader', { name: /wall/i })).toHaveAttribute('aria-sort', 'descending');
  });
});

describe('failure + empty states against real data server', () => {
  it('corrupt source yields a named per-source error while other sources render', async () => {
    stubServerFetch(corrupt.base);
    render(<App />);
    await loadedRunButton('demo-run');
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toMatch(/runs\/corrupt-run\/ledger\.jsonl: .+/);
    // Other sources still render real numbers and views.
    expect(cardValue('Total tokens')).toBe('1565');
    expect(cardValue('Escaped defects')).toBe('3');
    expect(rowStoryIds().sort()).toEqual(['CTL-1', 'STY-A', 'STY-B', 'STY-C']);
    expect(barTitles('Review rounds per story')).toHaveLength(3);
    expect(document.body.textContent).not.toContain('NaN');
  });

  it('no-data scope yields the friendly empty state, never stale numbers or NaN', async () => {
    stubServerFetch(clean.base);
    render(<App />);
    await loadedRunButton('empty-run');
    expect(cardValue('Total tokens')).toBe('1565');
    expect(screen.getByRole('table')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'empty-run' }));
    expect(screen.getByRole('button', { name: 'empty-run' })).toHaveAttribute('aria-pressed', 'true');
    const emptyNote = screen.getByText(/no story data in this scope/i);
    expect(emptyNote).toBeInTheDocument();
    // The scope-driven empty state is announced to assistive tech (status).
    expect(emptyNote).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.queryByText('Total tokens')).not.toBeInTheDocument();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('1565');
    expect(text).not.toContain('NaN');
    expect(text).not.toContain('undefined');
  });
});

describe('contrast audit', () => {
  it('computed AA audit passes both themes (script exit 0)', () => {
    const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'a11y-audit.mjs')], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    const report = JSON.parse(out);
    expect(report.success).toBe(true);
    expect(report.failures).toEqual([]);
    expect(Object.keys(report.themes).sort()).toEqual(['dark', 'light']);
    for (const theme of ['light', 'dark'] as const) {
      const pairs = report.themes[theme].pairs;
      expect(pairs.length).toBeGreaterThanOrEqual(8);
      for (const p of pairs) {
        expect(p.ratio).toBeGreaterThanOrEqual(p.threshold);
        expect(p.pass).toBe(true);
      }
    }
    expect(report.focusRings.bothThemesPass).toBe(true);
    expect(report.pressedScopeNonColorCue.pass).toBe(true);
  });
});

// Live probe: only runs when PROBE_BASE points at the Vite dev proxy in front
// of a real server.py on the real factory repo (evidence/probe.mjs starts it).
describe.skipIf(!PROBE_BASE)('REAL_PROBE composite against live dev proxy', () => {
  it('renders real factory runs and recomputes all views on scope change', async () => {
    const user = userEvent.setup();
    stubServerFetch(PROBE_BASE as string);
    render(<App />);
    await loadedRunButton('prod-1');
    expect(screen.getByRole('button', { name: 'all' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /factory dashboard/i })).toBeInTheDocument();
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Review rounds per story' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Escaped defects per story' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Model mix (tokens)' })).toBeInTheDocument();
    const tokensAll = cardValue('Total tokens');
    expect(tokensAll).toMatch(/^\d+$/);

    await user.click(screen.getByRole('button', { name: 'prod-1' }));
    expect(screen.getByRole('button', { name: 'prod-1' })).toHaveAttribute('aria-pressed', 'true');
    const tokensScoped = cardValue('Total tokens');
    expect(tokensScoped).toMatch(/^\d+$/);
    expect(tokensScoped).not.toBe(tokensAll);
    const table = screen.getByRole('table');
    for (const cell of within(table).getAllByRole('row').slice(1)) {
      expect(within(cell).getAllByRole('cell')[1].textContent).toContain('prod-1');
    }
    expect(document.body.textContent).not.toContain('NaN');
  });
});
