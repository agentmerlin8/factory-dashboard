#!/usr/bin/env node
// DSH-6 computed contrast audit. Parses src/index.css custom properties for
// BOTH themes, verifies the composite's rules reference the expected tokens,
// and computes WCAG 2.1 relative-luminance ratios for every text, chart-bar,
// error/empty and focus-ring foreground/background pair. Fails (exit 1) below
// 4.5:1 for text or 3:1 for graphics/UI boundaries, or when a proven
// non-color / focus-ring cue is missing. Writes evidence/a11y-audit.json.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CSS_PATH = path.join(ROOT, 'src', 'index.css');
const EVIDENCE_DIR = path.join(ROOT, 'evidence');
const OUT_PATH = path.join(EVIDENCE_DIR, 'a11y-audit.json');

const TEXT_MIN = 4.5;
const GRAPHICS_MIN = 3;

const cssRaw = fs.readFileSync(CSS_PATH, 'utf8');
const css = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');

function parseThemeVars(block) {
  const vars = {};
  const re = /(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g;
  for (const m of block.matchAll(re)) vars[m[1]] = m[2].toLowerCase();
  return vars;
}

const rootBlocks = [...css.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => m[1]);
const hasDarkMedia = /@media\s*\(prefers-color-scheme:\s*dark\)/.test(css);
const themes = {};
if (rootBlocks.length >= 2 && hasDarkMedia) {
  themes.light = parseThemeVars(rootBlocks[0]);
  themes.dark = parseThemeVars(rootBlocks[1]);
}

function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function luminance(hex) {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
const round = (n) => Math.round(n * 100) / 100;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
/** Exact selector rule block (selector followed directly by '{'). */
function ruleBlock(selector) {
  const re = new RegExp(`(?:^|[}\\n])\\s*${escapeRe(selector)}\\s*\\{([^}]*)\\}`);
  const m = css.match(re);
  return m ? m[1] : null;
}
function declaration(block, prop) {
  if (block == null) return null;
  const m = block.match(new RegExp(`(?:^|;)\\s*${escapeRe(prop)}\\s*:\\s*([^;]+);`));
  return m ? m[1].trim() : null;
}
function resolveToken(value, vars) {
  if (value == null) return null;
  const v = value.match(/var\((--[a-z0-9-]+)\)/);
  if (v) return vars[v[1]] ?? null;
  const hex = value.match(/#[0-9a-fA-F]{6}/);
  return hex ? hex[0].toLowerCase() : null;
}

const failures = [];

// 1. Rule-level checks: the composite's selectors declare the tokens we audit.
const ruleChecks = [
  { selector: 'body', prop: 'color', token: '--ink' },
  { selector: 'body', prop: 'background', token: '--paper' },
  { selector: '.dash-card', prop: 'background', token: '--surface' },
  { selector: '.dash-sub', prop: 'color', token: '--ink-soft' },
  { selector: '.dash-stat-label', prop: 'color', token: '--ink-soft' },
  { selector: '.dash-table th', prop: 'color', token: '--ink-soft' },
  { selector: '.dash-model', prop: 'color', token: '--ink-soft' },
  { selector: '.dash-bar-label', prop: 'color', token: '--ink-soft' },
  { selector: '.dash-note', prop: 'color', token: '--ink-soft' },
  { selector: '.dash-empty', prop: 'color', token: '--ink-soft' },
  { selector: '.dash-sort', prop: 'color', token: '--accent' },
  { selector: '.dash-error strong', prop: 'color', token: '--accent' },
  { selector: '.dash-error p', prop: 'color', token: '--ink' },
  { selector: '.dash-filter', prop: 'background', token: '--surface' },
  { selector: '.dash-filter', prop: 'color', token: '--ink' },
  { selector: '.dash-filter[aria-pressed="true"]', prop: 'background', token: '--accent' },
  { selector: '.dash-filter[aria-pressed="true"]', prop: 'color', token: '--accent-ink' },
  { selector: '.dash-bar', prop: 'background', token: '--bar' },
  { selector: '.dash-bar--defect', prop: 'background', token: '--bar-alt' },
  { selector: '.dash-mix-bar', prop: 'background', token: '--bar' },
  { selector: '.dash-mix-bar--alt', prop: 'background', token: '--bar-alt' },
];
const ruleResults = [];
for (const check of ruleChecks) {
  const block = ruleBlock(check.selector);
  const value = declaration(block, check.prop);
  const ok = value != null && value.includes(`var(${check.token})`);
  ruleResults.push({ ...check, declared: value, pass: ok });
  if (!ok) {
    failures.push(`rule ${check.selector} { ${check.prop} } does not use var(${check.token}) (got ${value ?? 'missing rule'})`);
  }
}

// 2. Computed contrast pairs used by the composite (both themes).
const pairs = [
  { usage: 'body text', fg: '--ink', bg: '--paper', threshold: TEXT_MIN },
  { usage: 'card / table text', fg: '--ink', bg: '--surface', threshold: TEXT_MIN },
  { usage: 'secondary labels, table headers, model + bar labels, note, empty state', fg: '--ink-soft', bg: '--surface', threshold: TEXT_MIN },
  { usage: 'sort header text', fg: '--accent', bg: '--surface', threshold: TEXT_MIN },
  { usage: 'error heading', fg: '--accent', bg: '--surface', threshold: TEXT_MIN },
  { usage: 'error detail text', fg: '--ink', bg: '--surface', threshold: TEXT_MIN },
  { usage: 'inactive scope button text', fg: '--ink', bg: '--surface', threshold: TEXT_MIN },
  { usage: 'active scope button text', fg: '--accent-ink', bg: '--accent', threshold: TEXT_MIN },
  { usage: 'rounds + model-mix bars', fg: '--bar', bg: '--surface', threshold: GRAPHICS_MIN },
  { usage: 'escaped-defect + alternate mix bars', fg: '--bar-alt', bg: '--surface', threshold: GRAPHICS_MIN },
  { usage: 'focus ring (on cards / controls)', fg: '--accent', bg: '--surface', threshold: GRAPHICS_MIN },
  { usage: 'focus ring (page boundary)', fg: '--accent', bg: '--paper', threshold: GRAPHICS_MIN },
];

const themeReport = {};
for (const theme of ['light', 'dark']) {
  const vars = themes[theme];
  if (!vars) {
    failures.push(`missing ${theme} theme custom properties`);
    themeReport[theme] = { pairs: [] };
    continue;
  }
  const pairResults = pairs.map((p) => {
    const fgHex = vars[p.fg];
    const bgHex = vars[p.bg];
    if (!fgHex || !bgHex) {
      failures.push(`${theme}: missing token for ${p.usage} (${p.fg} / ${p.bg})`);
      return { ...p, fgHex: fgHex ?? null, bgHex: bgHex ?? null, ratio: 0, pass: false };
    }
    const ratio = round(contrast(fgHex, bgHex));
    const pass = ratio >= p.threshold;
    if (!pass) failures.push(`${theme}: ${p.usage} ${fgHex} on ${bgHex} = ${ratio}:1 < ${p.threshold}:1`);
    return { usage: p.usage, fg: p.fg, bg: p.bg, fgHex, bgHex, ratio, threshold: p.threshold, pass };
  });
  const minText = Math.min(...pairResults.filter((p) => p.threshold === TEXT_MIN).map((p) => p.ratio));
  const minGraphics = Math.min(...pairResults.filter((p) => p.threshold === GRAPHICS_MIN).map((p) => p.ratio));
  themeReport[theme] = { pairs: pairResults, minTextRatio: minText, minGraphicsRatio: minGraphics };
}

// 3. Focus-visible rings: present, non-none, >=2px, and >=3:1 vs both surfaces
// in BOTH themes.
const ringSelectors = ['.dash-filter:focus-visible', '.dash-sort:focus-visible'];
const ringRules = [];
for (const selector of ringSelectors) {
  const block = ruleBlock(selector);
  const outline = declaration(block ?? '', 'outline');
  const offset = declaration(block ?? '', 'outline-offset');
  const m = outline ? outline.match(/^(\d+(?:\.\d+)?)px\s+(solid|dashed)\s+(.+)$/) : null;
  const widthPx = m ? Number(m[1]) : 0;
  const style = m ? m[2] : null;
  const colorRaw = m ? m[3].trim() : null;
  const okRule = Boolean(m) && widthPx >= 2 && colorRaw != null && !/none|0px/i.test(outline ?? '');
  if (!okRule) failures.push(`focus ring ${selector} missing/weak (outline: ${outline ?? 'missing'})`);
  ringRules.push({ selector, outline, outlineOffset: offset, widthPx, style, color: colorRaw, pass: okRule });
}
const ringThemeResults = {};
for (const theme of ['light', 'dark']) {
  const vars = themes[theme];
  if (!vars) { ringThemeResults[theme] = { pass: false }; continue; }
  const ratios = [];
  for (const rule of ringRules) {
    const colorHex = resolveToken(rule.color, vars);
    if (!colorHex) {
      failures.push(`${theme}: focus ring ${rule.selector} color unresolved (${rule.color})`);
      ratios.push({ selector: rule.selector, colorHex: null, ratio: 0 });
      continue;
    }
    for (const [bgName, bgHex] of [['--surface', vars['--surface']], ['--paper', vars['--paper']]]) {
      if (!bgHex) { failures.push(`${theme}: missing ${bgName}`); continue; }
      const ratio = round(contrast(colorHex, bgHex));
      const pass = ratio >= GRAPHICS_MIN;
      if (!pass) failures.push(`${theme}: focus ring ${rule.selector} ${colorHex} on ${bgName} ${bgHex} = ${ratio}:1 < ${GRAPHICS_MIN}:1`);
      ratios.push({ selector: rule.selector, colorHex, background: bgName, bgHex, ratio, threshold: GRAPHICS_MIN, pass });
    }
  }
  ringThemeResults[theme] = { checks: ratios, pass: ratios.every((r) => r.pass !== false && r.ratio >= GRAPHICS_MIN) };
}
const focusRings = {
  selectors: ringSelectors,
  rules: ringRules,
  themes: ringThemeResults,
  bothThemesPass: ringRules.every((r) => r.pass) && ringThemeResults.light.pass && ringThemeResults.dark.pass,
};
if (!focusRings.bothThemesPass) failures.push('focus rings do not pass in both themes');

// 4. Active scope button must be identifiable without color: aria-pressed is
// verified in the DOM test; the CSS pressed state must also carry a non-color
// visual cue (font-weight, underline, or similar).
const pressedSelector = '.dash-filter[aria-pressed="true"]';
const pressedBlock = ruleBlock(pressedSelector);
const fontWeight = declaration(pressedBlock ?? '', 'font-weight');
const textDecoration = declaration(pressedBlock ?? '', 'text-decoration');
const nonColorCues = [];
if (fontWeight && (/^bold$/i.test(fontWeight) || Number(fontWeight) >= 600)) {
  nonColorCues.push(`font-weight: ${fontWeight}`);
}
if (textDecoration && /underline|overline|line-through/i.test(textDecoration)) {
  nonColorCues.push(`text-decoration: ${textDecoration}`);
}
const pressedScopeNonColorCue = {
  selector: pressedSelector,
  font_weight: fontWeight,
  text_decoration: textDecoration,
  non_color_cues: nonColorCues,
  pass: nonColorCues.length > 0,
};
if (!pressedScopeNonColorCue.pass) {
  failures.push(`active scope state ${pressedSelector} is color-only (needs a non-color cue such as font-weight)`);
}

const report = {
  audit: 'WCAG 2.1 AA contrast (computed relative-luminance ratios)',
  source: 'src/index.css',
  thresholds: { text: TEXT_MIN, graphics: GRAPHICS_MIN },
  themes: themeReport,
  rules: ruleResults,
  focusRings,
  pressedScopeNonColorCue,
  failures,
  summary: {
    themePairs: Object.values(themeReport).reduce((n, t) => n + (t.pairs?.length ?? 0), 0),
    failedChecks: failures.length,
    success: failures.length === 0,
  },
  success: failures.length === 0,
};

fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2) + '\n');
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
if (!report.success) process.exitCode = 1;
