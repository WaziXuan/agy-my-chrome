#!/usr/bin/env node
/**
 * `my-chrome` v2.0 — Single-Process In-Memory Multiplexer, `browser_batch` Pipeline,
 * Zero-Settle In-Process Cursor Driver & 30 KB Snapshot Slimmer/Differ.
 *
 * Architecture:
 * 1. ONE single `node.exe` OS process total:
 *    - Hosts all `✦ <ShortName>` blue Chrome tab-group sessions in-memory via
 *      `@playwright/mcp`'s `createConnection(config)` + `InProcessTransport`
 *      (0 resident `powershell.exe`, 0 child `node.exe` workers, 0 discovery probe).
 *    - Decrypts `token.dpapi` once via an 80ms one-shot helper that exits immediately
 *      (re-reading automatically if `token.dpapi` mtime changes).
 * 2. Ticket-Queued Cross-Conversation Routing (`routing.json` + `routing.lock`):
 *    - Consumes exact `(tool, canonical_args_sha256)` FIFO tickets recorded at
 *      `PreToolUse` time, preventing cross-conversation tab-group misrouting even
 *      across multi-minute interactive user approval waits.
 * 3. `browser_batch`:
 *    - Executes up to 20 actions sequentially in 1 turn with `0ms` intermediate
 *      settle and `0` intermediate snapshots, halting on first error/modal dialog
 *      with `failed_index` and capturing 1 slimmed snapshot at the end.
 * 4. In-Process Direct `Page` Cursor (`init-page-cursor.cjs`):
 *    - Drives the Closed Shadow DOM blue `Antigravity` cursor directly on Playwright's
 *      `page`/`locator` (0 extra MCP calls, 0 `waitForCompletion` sleeps, 0 stolen
 *      download/console events, <=180ms single glide / <=80ms batch glide / 0ms hidden).
 * 5. Snapshot Slimming & Same-Page Incremental Diff (`snapshot-slim.mjs`):
 *    - No global `--snapshot-boxes`; folds repetitive siblings/options; hard 30 KB cap
 *      (0 Antigravity >46KB overflow `read_file` turns); `interactive` filter + diff.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SnapshotDiffTracker, truncateUtf8Cleanly } from './snapshot-slim.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

// Hook child_process.spawn in-process so every Playwright Extension connect.html URL
// automatically includes `resumeSession=true` (re-adopting grey orphaned tab groups).
const PRELOAD_PATH = path.join(__dirname, 'resume-session-preload.cjs');
if (fs.existsSync(PRELOAD_PATH)) {
  require(PRELOAD_PATH);
}
const INIT_PAGE_CURSOR_PATH = path.join(__dirname, 'init-page-cursor.cjs');

// Configuration
const CURSOR_ENABLED = !['0', 'false', 'off', 'no'].includes(
  String(process.env.AGY_CURSOR ?? '1').trim().toLowerCase()
);
const CURSOR_DURATION_MS = Math.max(
  0,
  Math.min(1000, Number.parseInt(process.env.AGY_CURSOR_MS ?? '180', 10) || 180)
);
const CURSOR_BATCH_MS = Math.max(
  0,
  Math.min(400, Number.parseInt(process.env.AGY_CURSOR_BATCH_MS ?? '80', 10) || 80)
);
const CURSOR_EVAL_TIMEOUT_MS = Math.max(
  200,
  Math.min(3000, Number.parseInt(process.env.AGY_CURSOR_TIMEOUT_MS ?? '700', 10) || 700)
);
const DEFAULT_SETTLE_MS = Math.max(
  0,
  Math.min(2000, Number.parseInt(process.env.AGY_SETTLE_MS ?? '80', 10) || 80)
);
const SESSION_IDLE_MS = Math.max(
  60_000,
  Number.parseInt(process.env.AGY_WORKER_IDLE_MS ?? String(30 * 60 * 1000), 10) || 30 * 60 * 1000
);
const CURSOR_LABEL = process.env.AGY_CURSOR_LABEL || 'Antigravity';
const CURSOR_COLOR = process.env.AGY_CURSOR_COLOR || '#1a73e8';
const GROUP_PREFIX = process.env.AGY_GROUP_PREFIX ?? '✦ ';
const GROUP_COLOR = process.env.AGY_GROUP_COLOR || 'blue';
const REUSE_INITIAL_BLANK = !['0', 'false', 'off', 'no'].includes(
  String(process.env.AGY_REUSE_INITIAL_BLANK ?? '1').trim().toLowerCase()
);

// Parse optional CLI flags (for backwards compatibility with `cursor-proxy.mjs <cli.js> --headless ...`)
const rawArgv = process.argv.slice(2);

function parseLegacyArgv(argv) {
  const opts = {
    cliJsPath: null,
    headless: false,
    isolated: false,
    extension: true,
    executablePath: undefined,
    outputDir: path.join(os.tmpdir(), 'agy-my-chrome-output'),
    capabilities: ['core', 'vision', 'pdf'],
    snapshotBoxes: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-') && !opts.cliJsPath && a.endsWith('.js')) {
      opts.cliJsPath = a;
    } else if (a === '--headless') {
      opts.headless = true;
      opts.extension = false;
    } else if (a === '--isolated') {
      opts.isolated = true;
      opts.extension = false;
    } else if (a === '--extension') {
      opts.extension = true;
    } else if (a === '--executable-path' && i + 1 < argv.length) {
      opts.executablePath = argv[++i];
    } else if (a === '--output-dir' && i + 1 < argv.length) {
      opts.outputDir = argv[++i];
    } else if (a === '--snapshot-boxes') {
      opts.snapshotBoxes = true;
    } else if (a === '--caps' && i + 1 < argv.length) {
      const caps = argv[++i]
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
      opts.capabilities = Array.from(new Set(['core', ...caps]));
    }
  }
  return opts;
}

const launchOpts = parseLegacyArgv(rawArgv);

function resolveRuntimeDir() {
  if (launchOpts.cliJsPath && fs.existsSync(launchOpts.cliJsPath)) {
    // <runtimeDir>/node_modules/@playwright/mcp/cli.js -> <runtimeDir>
    return path.resolve(path.dirname(launchOpts.cliJsPath), '..', '..', '..');
  }
  const localAppData = process.env.LOCALAPPDATA || '';
  for (const sub of ['hermes-mcp\\playwright', 'agy-mcp\\playwright']) {
    const d = path.join(localAppData, sub);
    if (fs.existsSync(path.join(d, 'node_modules', '@playwright', 'mcp', 'index.js'))) {
      return d;
    }
  }
  // Auto-bootstrap via ensure-runtime.ps1 once if missing
  const ensurePs1 = path.join(__dirname, 'ensure-runtime.ps1');
  if (fs.existsSync(ensurePs1)) {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ensurePs1],
      { encoding: 'utf8', timeout: 120_000, windowsHide: true }
    );
    const lines = out.trim().split(/\r?\n/).filter(Boolean);
    const dir = lines[lines.length - 1]?.trim();
    if (dir && fs.existsSync(path.join(dir, 'node_modules', '@playwright', 'mcp', 'index.js'))) {
      return dir;
    }
  }
  throw new Error('my-chrome: @playwright/mcp runtime not found.');
}

let cachedTokenMtimeMs = -1;

function ensureExtensionTokenLoaded(runtimeDir) {
  if (!launchOpts.extension) return;
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(localAppData, 'hermes-mcp', 'playwright', 'token.dpapi'),
    path.join(localAppData, 'agy-mcp', 'playwright', 'token.dpapi'),
    runtimeDir ? path.join(runtimeDir, 'token.dpapi') : '',
  ].filter(Boolean);

  let tokFile = candidates.find((p) => fs.existsSync(p));
  if (!tokFile) {
    const savePs1 = path.join(__dirname, 'save-token.ps1');
    if (fs.existsSync(savePs1) && runtimeDir) {
      try {
        execFileSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', savePs1, '-OutDir', runtimeDir],
          { stdio: 'ignore', timeout: 10_000, windowsHide: true }
        );
      } catch {}
      tokFile = candidates.find((p) => fs.existsSync(p));
    }
  }

  if (!tokFile) return;
  let stat;
  try {
    stat = fs.statSync(tokFile);
  } catch {
    return;
  }
  if (process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN && stat.mtimeMs === cachedTokenMtimeMs) {
    return;
  }

  // One-shot DPAPI decrypt in ~80ms — powershell.exe exits immediately so 0 resident PS process stays!
  try {
    const psCmd =
      'Add-Type -AssemblyName System.Security; ' +
      '$b = [IO.File]::ReadAllBytes($env:AGY_TOK_PATH); ' +
      '$u = [Security.Cryptography.ProtectedData]::Unprotect($b, $null, "CurrentUser"); ' +
      '[Console]::Out.Write([Text.Encoding]::UTF8.GetString($u))';
    const token = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      {
        encoding: 'utf8',
        env: { ...process.env, AGY_TOK_PATH: tokFile },
        timeout: 8000,
        windowsHide: true,
      }
    ).trim();
    if (token) {
      process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = token;
      cachedTokenMtimeMs = stat.mtimeMs;
    }
  } catch {}
}

function getStateDir() {
  const custom = (process.env.AGY_MY_CHROME_STATE_DIR || '').trim();
  return custom || path.join(os.tmpdir(), 'agy-my-chrome-state');
}

export function normalizeShortName(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  while (true) {
    const nxt = s
      .replace(/^(?:✦|∧|⋀|▲|🛸|(?:AGY|Antigravity)(?=[\s·:\-–—]))[\s·:\-–—]*/i, '')
      .trim();
    if (nxt === s) break;
    s = nxt;
  }
  s = s.replace(/\s+/g, ' ').replace(/^[\s"'`·:\-–—|[\]()]+|[\s"'`·:\-–—|[\]()]+$/g, '');
  if (!s) return '';
  if (s.length > 18) {
    const words = s.split(' ');
    const acc = [];
    for (const w of words.slice(0, 2)) {
      const next = [...acc, w].join(' ');
      if (next.length <= 18) acc.push(w);
      else if (acc.length === 0) {
        acc.push(w.slice(0, 18));
        break;
      } else break;
    }
    s = acc.join(' ');
  }
  return s;
}

function formatGroupTitle(shortName) {
  const clean = normalizeShortName(shortName) || 'Browse';
  return `${GROUP_PREFIX}${clean}`;
}

export function canonicalJson(val) {
  if (val === null || val === undefined || typeof val !== 'object') {
    return JSON.stringify(val ?? null);
  }
  if (Array.isArray(val)) {
    return '[' + val.map((x) => canonicalJson(x)).join(',') + ']';
  }
  const keys = Object.keys(val)
    .filter((k) => val[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}

export function computeTicketHash(toolName, toolArgs) {
  const normArgs = toolArgs && typeof toolArgs === 'object' ? toolArgs : {};
  const payload = `${toolName}\n${canonicalJson(normArgs)}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 24);
}

function withRoutingLock(fn) {
  const dir = getStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, 'routing.lock');
  const deadline = Date.now() + 1500;
  let fd = null;

  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, String(process.pid));
      break;
    } catch {
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 2500) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {}
      // Brief spin-yield (<5ms)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8);
    }
  }

  try {
    return fn(dir);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}

function readRoutingJsonUnlocked(dir) {
  const file = path.join(dir, 'routing.json');
  if (!fs.existsSync(file)) return { conversations: {}, tickets: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      if (!parsed.conversations || typeof parsed.conversations !== 'object') parsed.conversations = {};
      if (!Array.isArray(parsed.tickets)) parsed.tickets = [];
      return parsed;
    }
  } catch {}
  return { conversations: {}, tickets: [] };
}

function writeRoutingJsonUnlocked(dir, state) {
  const file = path.join(dir, 'routing.json');
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * Consume matching `(toolName, argsHash)` FIFO ticket from `routing.json` to bind
 * the tool call to the exact `conversationId` that triggered `PreToolUse` (immune
 * to cross-conversation interleaving during user approval dialogs!).
 */
function resolveConversationAndGroup(toolName, toolArgs) {
  const hash = computeTicketHash(toolName, toolArgs);
  return withRoutingLock((dir) => {
    const state = readRoutingJsonUnlocked(dir);
    const now = Date.now() / 1000;
    // Prune tickets older than 15 minutes
    const validTickets = state.tickets.filter(
      (t) => t && typeof t === 'object' && now - Number(t.ts || 0) <= 900
    );

    let matchedConvId = null;
    let consumedIdx = -1;
    for (let i = 0; i < validTickets.length; i++) {
      const t = validTickets[i];
      if (t.tool === toolName && t.argsHash === hash) {
        matchedConvId = t.convId;
        consumedIdx = i;
        break;
      }
    }

    if (consumedIdx >= 0) {
      validTickets.splice(consumedIdx, 1);
      state.tickets = validTickets;
      try { writeRoutingJsonUnlocked(dir, state); } catch {}
    } else if (validTickets.length !== state.tickets.length) {
      state.tickets = validTickets;
      try { writeRoutingJsonUnlocked(dir, state); } catch {}
    }

    const convId = matchedConvId || state.activeConversationId || '__default__';
    const entry = state.conversations?.[convId] || {};
    const shortName =
      entry.explicitName ||
      entry.fallbackName ||
      process.env.AGY_DEFAULT_GROUP ||
      'Browse';
    return {
      convId,
      shortName,
      groupTitle: formatGroupTitle(shortName),
    };
  });
}

function recordExplicitGroup(convId, shortName) {
  withRoutingLock((dir) => {
    const state = readRoutingJsonUnlocked(dir);
    const key = convId || state.activeConversationId || '__default__';
    const now = Date.now() / 1000;
    const prev = state.conversations[key] && typeof state.conversations[key] === 'object'
      ? state.conversations[key]
      : {};
    state.conversations[key] = { ...prev, explicitName: shortName, updatedAt: now };
    state.activeConversationId = key;
    state.updatedAt = now;
    writeRoutingJsonUnlocked(dir, state);
  });
}

// Custom Tools Schemas
const SET_GROUP_TOOL_SCHEMA = {
  name: 'browser_set_group',
  description:
    "Set the short Chrome tab group name for the current task (automatically formatted as '✦ <name>' in blue, e.g. '✦ COMP3278', '✦ ECO1104', '✦ Visa', '✦ API', '✦ Sluice'). Call this before your first browser action in a task, or when switching to a different task/course. Use a course code for coursework, or the shortest 1-word project/task/abbreviation.",
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description:
          "Compact group label without prefix: course code (e.g. 'COMP3278', 'ECO1104') or 1-word task/project/abbreviation (e.g. 'Visa', 'API', 'Gruper', 'Sluice', 'HKPC').",
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
};

const BATCH_TOOL_SCHEMA = {
  name: 'browser_batch',
  description:
    'Execute multiple sequential browser actions (up to 20 steps: browser_click, browser_type, browser_fill_form, browser_select_option, browser_press_key, browser_hover, browser_mouse_click_xy, browser_mouse_wheel, browser_wait_for, browser_navigate, browser_tabs) in ONE single turn with 0ms intermediate settle and zero intermediate snapshots, halting immediately on the first error or modal dialog and returning one slimmed snapshot at the end. Prefer this over 1-action-per-turn loops when filling multi-part forms, selecting dropdowns/radios, clicking multiple file/resource download links on the same page, or stepping through known UI elements. Never include irreversible final Submit/Delete clicks without prior user confirmation.',
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      actions: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        description: 'Ordered list of browser actions to execute sequentially.',
        items: {
          type: 'object',
          properties: {
            tool: {
              type: 'string',
              description:
                'Browser tool name (e.g. browser_click, browser_type, browser_fill_form, browser_select_option, browser_press_key, browser_mouse_click_xy, browser_wait_for, browser_navigate, browser_tabs).',
            },
            arguments: {
              type: 'object',
              description: 'Arguments object for that browser tool.',
            },
          },
          required: ['tool'],
          additionalProperties: false,
        },
      },
      snapshot: {
        type: 'boolean',
        default: true,
        description: 'Capture one slimmed page snapshot after the final action completes (default true).',
      },
      interactiveOnly: {
        type: 'boolean',
        default: false,
        description: 'Filter the final snapshot to interactive controls and landmarks only (default false).',
      },
    },
    required: ['actions'],
    additionalProperties: false,
  },
};

// In-Page Closed Shadow DOM Cursor Function (executed directly via Playwright page/locator in-process!)
// Supports BOTH `locator.evaluate(inPageCursorEvaluate, payload)` (2 args: el, payload)
// and `page.evaluate(inPageCursorEvaluate, payload)` (1 arg: payload) with zero dynamic code strings,
// so it runs cleanly under strict `Content-Security-Policy: default-src 'none'; script-src 'none'; style-src 'none'`.
function inPageCursorEvaluate(arg1, arg2) {
  return (async () => {
    const el = arg2 !== undefined ? arg1 : null;
    const a = arg2 !== undefined ? arg2 : arg1;
    if (!a || typeof a !== 'object') return null;
    const W = window;
    let s = W.__agyKitCursor;
    if (a.op === 'hide' || a.op === 'show') {
      if (s && s.host && s.host.isConnected) {
        s.host.style.visibility = a.op === 'hide' ? 'hidden' : '';
      }
      return s ? [s.x, s.y] : null;
    }
    if (document.hidden) {
      return s ? [s.x, s.y] : null;
    }
    let tx = typeof a.x === 'number' ? a.x : null;
    let ty = typeof a.y === 'number' ? a.y : null;
    if (el && typeof el.getBoundingClientRect === 'function') {
      let r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      const outOfView =
        r.bottom < 4 || r.top > W.innerHeight - 4 || r.right < 4 || r.left > W.innerWidth - 4;
      if (outOfView && typeof el.scrollIntoView === 'function') {
        try {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        } catch {}
        r = el.getBoundingClientRect();
      }
      tx = Math.round(r.left + r.width / 2);
      ty = Math.round(r.top + r.height / 2);
    }
    if (tx === null || ty === null || !Number.isFinite(tx) || !Number.isFinite(ty)) return null;
    tx = Math.max(2, Math.min(Math.max(2, (W.innerWidth || 1280) - 2), tx));
    ty = Math.max(2, Math.min(Math.max(2, (W.innerHeight || 720) - 2), ty));

    if (!s || !s.host || !s.host.isConnected) {
      const NS = 'http://www.w3.org/2000/svg';
      const host = document.createElement('div');
      host.setAttribute('data-agy-cursor', '');
      host.setAttribute('data-agy-ignore', '');
      host.setAttribute('aria-hidden', 'true');
      Object.assign(host.style, {
        position: 'fixed',
        left: '0',
        top: '0',
        width: '0',
        height: '0',
        overflow: 'visible',
        zIndex: '2147483647',
        pointerEvents: 'none',
      });
      const root = host.attachShadow({ mode: 'closed' });
      const cur = document.createElement('div');
      Object.assign(cur.style, {
        position: 'absolute',
        left: '0',
        top: '0',
        width: '0',
        height: '0',
        pointerEvents: 'none',
        willChange: 'transform',
      });
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('width', '24');
      svg.setAttribute('height', '28');
      svg.setAttribute('viewBox', '0 0 24 28');
      Object.assign(svg.style, {
        position: 'absolute',
        left: '-3px',
        top: '-2px',
        overflow: 'visible',
        transformOrigin: '3px 2px',
        filter: 'drop-shadow(0 2px 3px rgba(0,0,0,.35))',
      });
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', 'M3 2 L3 22.5 L8.4 17.6 L12.2 26 L15.9 24.4 L12.2 16.2 L19.5 16.2 Z');
      p.setAttribute('fill', a.color);
      p.setAttribute('stroke', '#ffffff');
      p.setAttribute('stroke-width', '1.6');
      p.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(p);
      const tag = document.createElement('div');
      tag.textContent = a.label;
      Object.assign(tag.style, {
        position: 'absolute',
        left: '15px',
        top: '21px',
        padding: '2px 7px',
        borderRadius: '9px',
        background: a.color,
        color: '#ffffff',
        whiteSpace: 'nowrap',
        font: '600 11px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif',
        letterSpacing: '.2px',
        boxShadow: '0 1px 3px rgba(0,0,0,.3)',
      });
      cur.append(svg, tag);
      root.appendChild(cur);
      const parent = document.documentElement || document.body;
      if (!parent) return null;
      parent.appendChild(host);
      const st =
        Array.isArray(a.start) && a.start.length === 2
          ? a.start
          : [Math.round((W.innerWidth || 800) / 2), Math.round((W.innerHeight || 600) / 2)];
      s = W.__agyKitCursor = { host, root, cur, svg, x: st[0], y: st[1] };
      cur.style.transform = 'translate(' + s.x + 'px,' + s.y + 'px)';
    }
    s.host.style.visibility = '';
    const fx = s.x;
    const fy = s.y;
    const dist = Math.hypot(tx - fx, ty - fy);
    const to = 'translate(' + tx + 'px,' + ty + 'px)';
    if (dist > 1 && a.ms > 0 && typeof s.cur.animate === 'function') {
      const dur = Math.min(a.ms, Math.max(60, Math.round(dist * 0.55)));
      const anim = s.cur.animate(
        [{ transform: 'translate(' + fx + 'px,' + fy + 'px)' }, { transform: to }],
        { duration: dur, easing: 'cubic-bezier(.35,.75,.25,1)' }
      );
      s.cur.style.transform = to;
      await Promise.race([
        anim.finished.catch(() => {}),
        new Promise((res) => setTimeout(res, dur + 60)),
      ]);
    } else {
      s.cur.style.transform = to;
    }
    s.x = tx;
    s.y = ty;
    if (a.op === 'press' && typeof s.svg.animate === 'function') {
      const r = document.createElement('div');
      Object.assign(r.style, {
        position: 'absolute',
        left: tx - 14 + 'px',
        top: ty - 14 + 'px',
        width: '28px',
        height: '28px',
        borderRadius: '50%',
        boxSizing: 'border-box',
        border: '2px solid ' + a.color,
        background: 'rgba(26,115,232,.22)',
        pointerEvents: 'none',
      });
      s.root.insertBefore(r, s.cur);
      r.animate(
        [{ transform: 'scale(.3)', opacity: 1 }, { transform: 'scale(1.7)', opacity: 0 }],
        { duration: 380, easing: 'ease-out' }
      ).finished.then(
        () => r.remove(),
        () => r.remove()
      );
      s.svg.animate(
        [{ transform: 'scale(1)' }, { transform: 'scale(.84)' }, { transform: 'scale(1)' }],
        { duration: 160, easing: 'ease-out' }
      );
    }
    return [s.x, s.y];
  })();
}

// Lightweight in-memory MCP Transport connecting directly to `@playwright/mcp` `Server`
class InProcessMcpClient {
  constructor(server) {
    this.server = server;
    this._nextId = 1;
    this._pending = new Map();
    this.closed = false;

    const self = this;
    this.transport = {
      onmessage: undefined,
      onclose: undefined,
      onerror: undefined,
      async start() {},
      async send(msg) {
        if (msg && msg.id !== undefined && self._pending.has(msg.id)) {
          const entry = self._pending.get(msg.id);
          self._pending.delete(msg.id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      },
      async close() {
        self._flushPendingWithError('In-process Playwright MCP session closed');
      },
    };
  }

  _flushPendingWithError(reason) {
    this.closed = true;
    for (const [id, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: reason },
      });
    }
    this._pending.clear();
  }

  async connect(clientInitParams) {
    await this.server.connect(this.transport);
    const initRes = await this.request('initialize', clientInitParams, 15_000);
    if (initRes.error) {
      throw new Error(initRes.error.message || 'Failed to initialize in-process MCP server');
    }
    this.transport.onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return initRes.result;
  }

  request(method, params = {}, timeoutMs = 120_000) {
    if (this.closed) {
      return Promise.resolve({
        jsonrpc: '2.0',
        id: 0,
        error: { code: -32603, message: 'Session is closed' },
      });
    }
    return new Promise((resolve) => {
      const id = this._nextId++;
      const timer = setTimeout(() => {
        this._pending.delete(id);
        resolve({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: `Timed out after ${timeoutMs}ms waiting for ${method}` },
        });
      }, timeoutMs);
      this._pending.set(id, { resolve, timer });
      try {
        this.transport.onmessage?.({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        resolve({
          jsonrpc: '2.0',
          id,
          error: { code: -32603, message: String(err?.message || err) },
        });
      }
    });
  }

  async close() {
    if (this.closed) return;
    this._flushPendingWithError('Session closed');
    try {
      await this.server.close();
    } catch {}
  }
}

let createConnectionFn = null;
let runtimeDirCached = null;

function getCreateConnection() {
  if (createConnectionFn) return createConnectionFn;
  runtimeDirCached = resolveRuntimeDir();
  const mcpIndex = path.join(runtimeDirCached, 'node_modules', '@playwright', 'mcp', 'index.js');
  const mod = require(mcpIndex);
  createConnectionFn = mod.createConnection;
  if (typeof createConnectionFn !== 'function') {
    throw new Error(`@playwright/mcp at ${mcpIndex} does not export createConnection`);
  }
  return createConnectionFn;
}

function buildDiscoveryConfig() {
  return {
    browser: { isolated: true },
    capabilities: launchOpts.capabilities,
    outputDir: launchOpts.outputDir,
    ignoreRoots: true,
    snapshot: { mode: 'full', boxes: launchOpts.snapshotBoxes },
  };
}

function buildSessionConfig(groupTitle) {
  fs.mkdirSync(launchOpts.outputDir, { recursive: true });
  if (!launchOpts.extension) {
    return {
      browser: {
        isolated: true,
        initPage: [INIT_PAGE_CURSOR_PATH],
        launchOptions: {
          headless: launchOpts.headless,
          ...(launchOpts.executablePath ? { executablePath: launchOpts.executablePath } : {}),
        },
      },
      sessionName: groupTitle,
      capabilities: launchOpts.capabilities,
      outputDir: launchOpts.outputDir,
      ignoreRoots: true,
      timeouts: { settle: DEFAULT_SETTLE_MS },
      snapshot: { mode: 'full', boxes: launchOpts.snapshotBoxes },
    };
  }
  return {
    extension: true,
    tabGroup: true,
    sessionName: groupTitle,
    sessionColor: GROUP_COLOR,
    browser: {
      isolated: false,
      initPage: [INIT_PAGE_CURSOR_PATH],
    },
    capabilities: launchOpts.capabilities,
    outputDir: launchOpts.outputDir,
    ignoreRoots: true,
    timeouts: { settle: DEFAULT_SETTLE_MS },
    snapshot: { mode: 'full', boxes: launchOpts.snapshotBoxes },
  };
}

let clientFraming = 'newline';
let clientInitParams = {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'antigravity-my-chrome', version: '2.0.1' },
};
let cachedInitializeResult = null;
let cachedToolsList = null;
let discoveryPromise = null;
let connectMutex = Promise.resolve();

// groupTitle ("✦ HKPC") -> Session object
const sessions = new Map();

function writeToClient(msg) {
  const json = JSON.stringify(msg);
  if (clientFraming === 'content-length') {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

async function ensureDiscoveryMetadata() {
  if (cachedInitializeResult && cachedToolsList) return;
  if (discoveryPromise) return discoveryPromise;
  discoveryPromise = (async () => {
    const createConn = getCreateConnection();
    const server = await createConn(buildDiscoveryConfig());
    const client = new InProcessMcpClient(server);
    try {
      cachedInitializeResult = await client.connect(clientInitParams);
      const listRes = await client.request('tools/list', {}, 10_000);
      const baseTools = Array.isArray(listRes.result?.tools) ? listRes.result.tools : [];
      const enhancedTools = baseTools
        .filter((t) => t?.name !== 'browser_set_group' && t?.name !== 'browser_batch')
        .map((t) => {
          if (t?.name === 'browser_snapshot' && t.inputSchema?.properties) {
            return {
              ...t,
              inputSchema: {
                ...t.inputSchema,
                properties: {
                  ...t.inputSchema.properties,
                  interactive: {
                    type: 'boolean',
                    description:
                      'When true, filters snapshot to interactive controls (inputs, buttons, links, selects, options, tabs) and structural landmarks — ideal for large forms.',
                  },
                  full: {
                    type: 'boolean',
                    description:
                      'When true, forces returning the full slimmed snapshot tree without incremental diff.',
                  },
                },
              },
            };
          }
          return t;
        });
      cachedToolsList = [SET_GROUP_TOOL_SCHEMA, BATCH_TOOL_SCHEMA, ...enhancedTools];
    } finally {
      await client.close();
    }
  })();
  try {
    await discoveryPromise;
  } finally {
    discoveryPromise = null;
  }
}

function getOrCreateSession(groupTitle) {
  const existing = sessions.get(groupTitle);
  if (existing && !existing.closed) {
    existing.touchIdle();
    return existing;
  }

  const session = {
    groupTitle,
    client: null,
    lastPos: null,
    blankState: 'fresh', // 'fresh' | 'handled'
    diffTracker: new SnapshotDiffTracker(),
    queue: Promise.resolve(),
    idleTimer: null,
    readyPromise: null,
    closed: false,
  };

  session.touchIdle = function touchIdle() {
    if (session.closed) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      shutdownSession(session);
    }, SESSION_IDLE_MS);
    if (typeof session.idleTimer.unref === 'function') {
      session.idleTimer.unref();
    }
  };

  session.readyPromise = (async () => {
    const createConn = getCreateConnection();
    ensureExtensionTokenLoaded(runtimeDirCached);
    const server = await createConn(buildSessionConfig(groupTitle));
    const client = new InProcessMcpClient(server);
    await client.connect(clientInitParams);
    session.client = client;
  })().catch((err) => {
    shutdownSession(session);
    throw err;
  });

  session.touchIdle();
  sessions.set(groupTitle, session);
  return session;
}

function shutdownSession(session) {
  if (!session || session.closed) return;
  session.closed = true;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (sessions.get(session.groupTitle) === session) {
    sessions.delete(session.groupTitle);
  }
  globalThis.__agyTabContexts?.delete(session.groupTitle);
  if (session.client) {
    void session.client.close();
  }
}

function getLiveTabContext(groupTitle) {
  return globalThis.__agyTabContexts?.get(groupTitle) || null;
}

async function runDirectCursor(session, { target, op, x, y, ms }) {
  if (!CURSOR_ENABLED) return;
  const ctx = getLiveTabContext(session.groupTitle);
  const tab = ctx?.currentTab?.();
  if (!tab || !tab.page) return;

  const payload = {
    op,
    x,
    y,
    ms: ms ?? CURSOR_DURATION_MS,
    start: session.lastPos,
    label: CURSOR_LABEL,
    color: CURSOR_COLOR,
  };

  let timer;
  try {
    const evalPromise = (async () => {
      if (typeof target === 'string' && target.trim().length > 0) {
        const resolved = await tab.targetLocator({
          target: target.trim(),
          element: 'Antigravity cursor target',
        });
        if (resolved?.locator) {
          return await resolved.locator.evaluate(inPageCursorEvaluate, payload);
        }
      }
      return await tab.page.evaluate(inPageCursorEvaluate, payload);
    })();

    const pos = await Promise.race([
      evalPromise,
      new Promise((res) => {
        timer = setTimeout(() => res(null), CURSOR_EVAL_TIMEOUT_MS);
      }),
    ]);
    if (Array.isArray(pos) && pos.length === 2) {
      session.lastPos = pos;
    }
  } catch {
    // Cosmetic cursor must never fail a real browser action
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runPreToolCursor(session, toolName, toolArgs, maxMs = CURSOR_DURATION_MS) {
  if (!CURSOR_ENABLED || !toolArgs || typeof toolArgs !== 'object') return;
  const target = toolArgs.target ?? toolArgs.ref;
  switch (toolName) {
    case 'browser_click':
    case 'browser_type':
    case 'browser_select_option':
    case 'browser_drop':
      if (target) await runDirectCursor(session, { target, op: 'press', ms: maxMs });
      break;
    case 'browser_hover':
      if (target) await runDirectCursor(session, { target, op: 'move', ms: maxMs });
      break;
    case 'browser_drag':
      if (toolArgs.startTarget) {
        await runDirectCursor(session, { target: toolArgs.startTarget, op: 'move', ms: maxMs });
      }
      if (toolArgs.endTarget) {
        await runDirectCursor(session, {
          target: toolArgs.endTarget,
          op: 'press',
          ms: Math.min(maxMs, 160),
        });
      }
      break;
    case 'browser_fill_form':
      if (Array.isArray(toolArgs.fields)) {
        const fields = toolArgs.fields;
        // Glide at most to first and last field with fast micro-glide so multi-field forms stay instant
        const sample =
          fields.length <= 2 ? fields : [fields[0], fields[fields.length - 1]];
        for (const f of sample) {
          const ft = f?.target ?? f?.ref;
          if (ft) {
            await runDirectCursor(session, {
              target: ft,
              op: 'press',
              ms: Math.min(maxMs, CURSOR_BATCH_MS),
            });
          }
        }
      }
      break;
    case 'browser_mouse_move_xy':
      if (typeof toolArgs.x === 'number' && typeof toolArgs.y === 'number') {
        await runDirectCursor(session, { op: 'move', x: toolArgs.x, y: toolArgs.y, ms: maxMs });
      }
      break;
    case 'browser_mouse_click_xy':
      if (typeof toolArgs.x === 'number' && typeof toolArgs.y === 'number') {
        await runDirectCursor(session, { op: 'press', x: toolArgs.x, y: toolArgs.y, ms: maxMs });
      }
      break;
    case 'browser_mouse_drag_xy':
      if (
        typeof toolArgs.startX === 'number' &&
        typeof toolArgs.startY === 'number' &&
        typeof toolArgs.endX === 'number' &&
        typeof toolArgs.endY === 'number'
      ) {
        await runDirectCursor(session, {
          op: 'move',
          x: toolArgs.startX,
          y: toolArgs.startY,
          ms: Math.min(maxMs, 120),
        });
        await runDirectCursor(session, {
          op: 'press',
          x: toolArgs.endX,
          y: toolArgs.endY,
          ms: Math.min(maxMs, 140),
        });
      }
      break;
    default:
      break;
  }
}

function parseTabListLines(res) {
  const text = (res?.result?.content || []).map((c) => c?.text || '').join('\n');
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^-\s+\d+:/.test(l));
}

async function callSessionTool(session, name, args, timeoutMs = 120_000) {
  // Serialize initial browser extension handshake across sessions so two brand-new
  // tab groups connecting simultaneously never race Chrome's 5s OPEN_TIMEOUT_MS.
  if (!getLiveTabContext(session.groupTitle) && launchOpts.extension) {
    const runHandshake = connectMutex.then(() =>
      session.client.request('tools/call', { name, arguments: args }, timeoutMs)
    );
    connectMutex = runHandshake.catch(() => {});
    return await runHandshake;
  }
  return await session.client.request('tools/call', { name, arguments: args }, timeoutMs);
}

/**
 * Full Initial `about:blank` Lifecycle Handler (Fixes Bug #6):
 * 1. `browser_navigate` on fresh session marks blank tab consumed.
 * 2. `browser_tabs(action="new", url=...)` when sole tab is `about:blank` rewrites to `browser_navigate(url)`.
 * 3. `browser_tabs(action="new")` WITHOUT `url` when sole tab is `about:blank` rewrites to `browser_tabs(action="select", index=0)`.
 * 4. When session already has >= 2 tabs (e.g. user dragged an existing tab into `✦ HKPC`) and tab 0 is still
 *    the untouched `[](about:blank)` placeholder, automatically closes tab 0 so blank tabs never linger!
 */
async function handleInitialBlankTab(session, toolName, toolArgs) {
  if (!REUSE_INITIAL_BLANK || session.blankState === 'handled') {
    return { toolName, toolArgs };
  }

  if (toolName === 'browser_navigate') {
    session.blankState = 'handled';
    return { toolName, toolArgs };
  }

  const listRes = await callSessionTool(session, 'browser_tabs', { action: 'list' }, 15_000);
  const tabLines = parseTabListLines(listRes);
  if (tabLines.length === 0) {
    return { toolName, toolArgs };
  }

  const firstIsUntouchedBlank = /^-\s+0:.*\[\]\(about:blank\)\s*$/i.test(tabLines[0]);

  if (tabLines.length === 1 && firstIsUntouchedBlank) {
    if (toolName === 'browser_tabs' && toolArgs?.action === 'new' && !toolArgs.isolatedContext) {
      session.blankState = 'handled';
      if (typeof toolArgs.url === 'string' && toolArgs.url.trim().length > 0) {
        return {
          toolName: 'browser_navigate',
          toolArgs: { url: toolArgs.url.trim() },
        };
      }
      return {
        toolName: 'browser_tabs',
        toolArgs: { action: 'select', index: 0 },
      };
    }
    return { toolName, toolArgs };
  }

  // >= 2 tabs (e.g. user dragged an active page into the group!) and tab 0 is still untouched about:blank
  if (tabLines.length >= 2 && firstIsUntouchedBlank) {
    session.blankState = 'handled';
    const closingTab0Explicitly =
      toolName === 'browser_tabs' && toolArgs?.action === 'close' && toolArgs?.index === 0;
    if (!closingTab0Explicitly) {
      await callSessionTool(session, 'browser_tabs', { action: 'close', index: 0 }, 8000);
      if (
        toolName === 'browser_tabs' &&
        (toolArgs?.action === 'select' || toolArgs?.action === 'close') &&
        typeof toolArgs?.index === 'number' &&
        toolArgs.index > 0
      ) {
        return {
          toolName,
          toolArgs: { ...toolArgs, index: toolArgs.index - 1 },
        };
      }
    }
    return { toolName, toolArgs };
  }

  session.blankState = 'handled';
  return { toolName, toolArgs };
}

function isAutoSnapshotInOutputDir(candidatePath) {
  try {
    const outRoot = path.resolve(launchOpts.outputDir);
    const resolved = path.resolve(candidatePath);
    const rel = path.relative(outRoot, resolved);
    return (
      Boolean(rel) &&
      !rel.startsWith('..') &&
      !path.isAbsolute(rel) &&
      /\.ya?ml$/i.test(resolved)
    );
  } catch {
    return false;
  }
}

/**
 * `@playwright/mcp` >= 0.0.86 (`playwright-core` 1.66+) spills non-explicit action snapshots
 * (`browser_navigate`, `browser_click`, `browser_type`, etc.) to `<outputDir>/page-<ts>.yml`
 * and returns `- [Snapshot](<path>)`, which would otherwise defeat inline slimming/diffing
 * and force an extra `read_file` turn. Inline and clean up those auto-spilled `.yml` files
 * before passing through `SnapshotDiffTracker` (preserving explicit `filename` requests).
 */
function inlineSpilledSnapshotIfPresent(rawText, toolName, toolArgs) {
  if (typeof rawText !== 'string' || !rawText.includes('### Snapshot')) return rawText;
  if (toolName === 'browser_snapshot' && toolArgs?.filename) return rawText;

  const m = /### Snapshot\r?\n-\s+\[Snapshot\]\(([^)\r\n]+)\)/.exec(rawText);
  if (!m) return rawText;

  const rawLink = m[1].trim();
  let candidate = path.resolve(process.cwd(), rawLink);
  if (!fs.existsSync(candidate)) {
    candidate = path.resolve(launchOpts.outputDir, path.basename(rawLink));
  }
  if (!isAutoSnapshotInOutputDir(candidate) || !fs.existsSync(candidate)) {
    return rawText;
  }

  let ymlText;
  try {
    ymlText = fs.readFileSync(candidate, 'utf8').trimEnd();
  } catch {
    return rawText;
  }
  try {
    fs.unlinkSync(candidate);
  } catch {}

  return rawText.replace(m[0], () => `### Snapshot\n\`\`\`yaml\n${ymlText}\n\`\`\``);
}

function slimToolCallResponse(session, toolName, toolArgs, rpcMsg, { interactiveOnly = false, forceFull = false } = {}) {
  if (!rpcMsg || !rpcMsg.result || !Array.isArray(rpcMsg.result.content)) {
    return rpcMsg;
  }
  const isExplicitSnapshot = toolName === 'browser_snapshot';
  const wantInteractive = interactiveOnly || Boolean(isExplicitSnapshot && toolArgs?.interactive);
  const isScoped = Boolean(
    isExplicitSnapshot &&
      (toolArgs?.target || (toolArgs?.depth !== undefined && toolArgs?.depth !== null))
  );
  const wantFull = forceFull || isScoped || Boolean(isExplicitSnapshot && (toolArgs?.full ?? true));

  const newContent = rpcMsg.result.content.map((item) => {
    if (item?.type !== 'text' || typeof item.text !== 'string') return item;
    const inlinedText = inlineSpilledSnapshotIfPresent(item.text, toolName, toolArgs);
    return {
      ...item,
      text: session.diffTracker.processResultText(inlinedText, {
        forceFull: wantFull,
        interactiveOnly: wantInteractive,
        isScoped,
      }),
    };
  });

  return {
    ...rpcMsg,
    result: {
      ...rpcMsg.result,
      content: newContent,
    },
  };
}

function stripExtraSnapshotArgs(toolName, toolArgs) {
  if (toolName !== 'browser_snapshot' || !toolArgs || typeof toolArgs !== 'object') {
    return toolArgs;
  }
  const copy = { ...toolArgs };
  delete copy.interactive;
  delete copy.full;
  return copy;
}

async function executeSingleToolOnSession(session, toolName, rawToolArgs, opts = {}) {
  const { isIntermediateBatchStep = false, cursorMs = CURSOR_DURATION_MS } = opts;
  let mutatedCtx = null;
  let savedSettle;
  let savedSnapMode;

  const applyIntermediateFastMode = () => {
    if (!isIntermediateBatchStep || mutatedCtx) return;
    const liveCtx = getLiveTabContext(session.groupTitle);
    if (liveCtx?.config) {
      mutatedCtx = liveCtx;
      savedSettle = liveCtx.config.timeouts?.settle;
      savedSnapMode = liveCtx.config.snapshot?.mode;
      if (liveCtx.config.timeouts) liveCtx.config.timeouts.settle = 0;
      if (liveCtx.config.snapshot) liveCtx.config.snapshot.mode = 'none';
    }
  };

  try {
    applyIntermediateFastMode();

    const { toolName: effName, toolArgs: effArgsRaw } = await handleInitialBlankTab(
      session,
      toolName,
      rawToolArgs || {}
    );
    // Re-fetch live context after handleInitialBlankTab in case Step 0 of a fresh-session
    // browser_batch just initialized the browser context & triggered initPage!
    applyIntermediateFastMode();

    const effArgs = stripExtraSnapshotArgs(effName, effArgsRaw);

    if (CURSOR_ENABLED && effName === 'browser_take_screenshot') {
      await runDirectCursor(session, { op: 'hide', ms: 0 });
      try {
        return await callSessionTool(session, effName, effArgs);
      } finally {
        await runDirectCursor(session, { op: 'show', ms: 0 });
      }
    }

    await runPreToolCursor(session, effName, effArgs, cursorMs);
    const rpcRes = await callSessionTool(session, effName, effArgs);

    if (isIntermediateBatchStep) {
      return rpcRes;
    }
    return slimToolCallResponse(session, effName, rawToolArgs, rpcRes);
  } finally {
    if (mutatedCtx?.config) {
      if (mutatedCtx.config.timeouts && savedSettle !== undefined) {
        mutatedCtx.config.timeouts.settle = savedSettle;
      }
      if (mutatedCtx.config.snapshot && savedSnapMode !== undefined) {
        mutatedCtx.config.snapshot.mode = savedSnapMode;
      }
    }
  }
}

const DISALLOWED_IN_BATCH = new Set(['browser_batch', 'browser_set_group', 'browser_run_code_unsafe']);

async function executeBatchOnSession(session, batchArgs) {
  const actions = Array.isArray(batchArgs?.actions) ? batchArgs.actions : [];
  if (actions.length === 0) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'browser_batch requires a non-empty actions array.' }],
    };
  }
  if (actions.length > 20) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'browser_batch supports at most 20 actions per call.' }],
    };
  }

  for (let i = 0; i < actions.length; i++) {
    const stepTool = actions[i]?.tool;
    if (typeof stepTool !== 'string' || DISALLOWED_IN_BATCH.has(stepTool)) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Invalid action at index ${i}: "${stepTool}" cannot be nested inside browser_batch.`,
          },
        ],
      };
    }
  }

  const wantFinalSnapshot = batchArgs?.snapshot !== false;
  const interactiveOnly = Boolean(batchArgs?.interactiveOnly);
  const summaries = [];
  let lastRpcRes = null;

  for (let i = 0; i < actions.length; i++) {
    const step = actions[i];
    const isLast = i === actions.length - 1;
    // Intermediate steps skip snapshots & settle; if wantFinalSnapshot is true, we take a dedicated
    // clean snapshot right after the last step (or let the last step return its own if it IS browser_snapshot)
    const isIntermediate = !isLast || (wantFinalSnapshot && step.tool !== 'browser_snapshot');

    const rpcRes = await executeSingleToolOnSession(session, step.tool, step.arguments || {}, {
      isIntermediateBatchStep: isIntermediate,
      cursorMs: CURSOR_BATCH_MS,
    });
    lastRpcRes = rpcRes;

    if (rpcRes.error || rpcRes.result?.isError) {
      const errText =
        rpcRes.error?.message ||
        (rpcRes.result?.content || []).map((c) => c?.text || '').join('\n') ||
        'Unknown error';
      const prefixNote =
        i > 0
          ? `Earlier steps 0..${i - 1} (${summaries.join(', ')}) ALREADY EXECUTED — do not repeat them.\n`
          : '';
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `### Batch Stopped at Step ${i}/${actions.length - 1} (${step.tool})\n${prefixNote}${errText}`,
          },
        ],
      };
    }

    const stepText = (rpcRes.result?.content || []).map((c) => c?.text || '').join('\n');
    summaries.push(`${i}:${step.tool}`);

    // Halt batch immediately if a JS alert/confirm/prompt modal dialog opened
    if (/### Modal state/i.test(stepText)) {
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text:
              `### Batch Paused at Step ${i}/${actions.length - 1} (${step.tool}) Due to Modal Dialog\n` +
              `Completed steps: ${summaries.join(', ')}\n\n${stepText}`,
          },
        ],
      };
    }
  }

  let finalBody = '';
  if (wantFinalSnapshot && actions[actions.length - 1].tool !== 'browser_snapshot') {
    const snapRpc = await callSessionTool(session, 'browser_snapshot', {});
    const slimmedSnap = slimToolCallResponse(session, 'browser_batch', {}, snapRpc, {
      interactiveOnly,
      forceFull: false,
    });
    finalBody = (slimmedSnap.result?.content || []).map((c) => c?.text || '').join('\n');
  } else if (lastRpcRes?.result?.content) {
    finalBody = lastRpcRes.result.content.map((c) => c?.text || '').join('\n');
  }

  return {
    content: [
      {
        type: 'text',
        text: truncateUtf8Cleanly(
          `### Batch Completed (${actions.length} steps: ${summaries.join(', ')})\n\n${finalBody}`.trim()
        ),
      },
    ],
  };
}

function createJsonRpcReader(onMessage, onFraming) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    while (buf.length > 0) {
      let start = 0;
      while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start++;
      if (start > 0) buf = buf.subarray(start);
      if (buf.length === 0) break;

      if (buf.subarray(0, 15).toString('ascii').toLowerCase() === 'content-length:') {
        const sepIdx = buf.indexOf('\r\n\r\n');
        if (sepIdx === -1) break;
        const header = buf.subarray(0, sepIdx).toString('ascii');
        const m = /content-length:\s*(\d+)/i.exec(header);
        if (!m) {
          buf = buf.subarray(sepIdx + 4);
          continue;
        }
        const bodyLen = Number.parseInt(m[1], 10);
        const bodyStart = sepIdx + 4;
        if (buf.length < bodyStart + bodyLen) break;
        const raw = buf.subarray(bodyStart, bodyStart + bodyLen).toString('utf8');
        buf = buf.subarray(bodyStart + bodyLen);
        onFraming?.('content-length');
        try {
          onMessage(JSON.parse(raw));
        } catch {}
        continue;
      }

      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1) break;
      const line = buf.subarray(0, nlIdx).toString('utf8').trim();
      buf = buf.subarray(nlIdx + 1);
      if (!line) continue;
      onFraming?.('newline');
      try {
        onMessage(JSON.parse(line));
      } catch {}
    }
  };
}

async function dispatchToolCall(msg) {
  const toolName = msg.params?.name;
  const toolArgs = msg.params?.arguments || {};

  if (toolName === 'browser_set_group') {
    const shortName = normalizeShortName(toolArgs.name);
    if (!shortName) {
      writeToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'browser_set_group requires a non-empty short group name.' }],
        },
      });
      return;
    }
    const { convId } = resolveConversationAndGroup(toolName, toolArgs);
    recordExplicitGroup(convId, shortName);
    const formatted = formatGroupTitle(shortName);
    writeToClient({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [
          {
            type: 'text',
            text: `Active Chrome tab group set to "${formatted}" (${GROUP_COLOR}). Subsequent browser calls in this task will operate inside "${formatted}".`,
          },
        ],
      },
    });
    return;
  }

  const { groupTitle } = resolveConversationAndGroup(toolName, toolArgs);
  const session = getOrCreateSession(groupTitle);

  session.queue = session.queue
    .then(async () => {
      await session.readyPromise;
      session.touchIdle();

      if (toolName === 'browser_batch') {
        const batchResult = await executeBatchOnSession(session, toolArgs);
        session.touchIdle();
        writeToClient({ jsonrpc: '2.0', id: msg.id, result: batchResult });
        return;
      }

      const rpcRes = await executeSingleToolOnSession(session, toolName, toolArgs);
      session.touchIdle();
      if (rpcRes.error) {
        writeToClient({ jsonrpc: '2.0', id: msg.id, error: rpcRes.error });
      } else {
        writeToClient({ jsonrpc: '2.0', id: msg.id, result: rpcRes.result });
      }
    })
    .catch((err) => {
      writeToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: `my-chrome error (${groupTitle}): ${err?.message || err}`,
            },
          ],
        },
      });
    });
}

async function handleClientMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.method === 'initialize') {
    if (msg.params && typeof msg.params === 'object') {
      clientInitParams = msg.params;
    }
    try {
      await ensureDiscoveryMetadata();
      writeToClient({ jsonrpc: '2.0', id: msg.id, result: cachedInitializeResult });
    } catch (err) {
      writeToClient({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: `my-chrome initialize failed: ${err?.message || err}` },
      });
    }
    return;
  }

  if (msg.method === 'notifications/initialized') {
    return;
  }

  if (msg.method === 'ping') {
    writeToClient({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'tools/list') {
    try {
      await ensureDiscoveryMetadata();
      writeToClient({ jsonrpc: '2.0', id: msg.id, result: { tools: cachedToolsList } });
    } catch (err) {
      writeToClient({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: `my-chrome tools/list failed: ${err?.message || err}` },
      });
    }
    return;
  }

  if (msg.method === 'tools/call') {
    await dispatchToolCall(msg);
    return;
  }

  if (msg.id !== undefined && msg.id !== null) {
    const { groupTitle } = resolveConversationAndGroup(msg.method || '', msg.params || {});
    const session = getOrCreateSession(groupTitle);
    session.queue = session.queue
      .then(async () => {
        await session.readyPromise;
        const res = await session.client.request(msg.method, msg.params || {});
        session.touchIdle();
        if (res.error) writeToClient({ jsonrpc: '2.0', id: msg.id, error: res.error });
        else writeToClient({ jsonrpc: '2.0', id: msg.id, result: res.result });
      })
      .catch((err) => {
        writeToClient({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message: String(err?.message || err) },
        });
      });
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  process.stdin.on(
    'data',
    createJsonRpcReader(
      (msg) => {
        handleClientMessage(msg).catch(() => {});
      },
      (detected) => {
        clientFraming = detected;
      }
    )
  );

  process.stdin.on('end', () => {
    Promise.all([...sessions.values()].map((s) => Promise.resolve(shutdownSession(s)))).finally(() => {
      process.exit(0);
    });
  });
}
