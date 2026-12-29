#!/usr/bin/env node
/**
 * Multi-Session Tab-Group Router & Closed Shadow DOM Cursor Proxy ("my-chrome"):
 *
 * 1. Per-topic "✦ <ShortName>" Chrome Tab Groups (all colored blue):
 *    - Exposes `browser_set_group({ name })` so the Antigravity model can set a
 *      Gruper-style short group name (course code like `COMP3278`/`ECO1104`, or
 *      1-word project/task like `Visa`/`API`/`Sluice`).
 *    - Reads `%TEMP%\agy-my-chrome-state\routing.json` written by `readonly_hook.py`
 *      on each PreToolUse so concurrent conversations isolate into their own
 *      `✦ <ShortName>` blue tab groups, while conversations sharing the same
 *      `<ShortName>` automatically merge into one group.
 *    - Injects `resume-session-preload.cjs` (`resumeSession=true`) into each
 *      @playwright/mcp worker so reconnecting automatically adopts an existing grey
 *      `✦ <ShortName>` group instead of leaving orphaned grey groups.
 *    - Automatically reuses the initial handshake `about:blank` placeholder tab on
 *      the first `browser_tabs({ action: "new", url })` call so blank waste tabs
 *      never pile up.
 *
 * 2. Visible Blue "Antigravity" In-Page Cursor:
 *    - Closed Shadow Root (`aria-hidden="true"`, `pointer-events: none`, CSP &
 *      Trusted Types safe), glides before click/hover/type/fill/drag/mouse_*_xy,
 *      hides around `browser_take_screenshot`, skips animation wait on background
 *      tabs (`document.hidden`), toggleable via `AGY_CURSOR=0`.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = path.join(__dirname, 'resume-session-preload.cjs');

const baseChildArgs = process.argv.slice(2);
if (baseChildArgs.length === 0) {
  process.stderr.write('cursor-proxy.mjs: usage: node cursor-proxy.mjs <@playwright/mcp/cli.js> [args...]\n');
  process.exit(1);
}

const CURSOR_ENABLED = !['0', 'false', 'off', 'no'].includes(
  String(process.env.AGY_CURSOR ?? '1').trim().toLowerCase()
);
const CURSOR_DURATION_MS = Math.max(
  0,
  Math.min(2000, Number.parseInt(process.env.AGY_CURSOR_MS ?? '420', 10) || 420)
);
const CURSOR_EVAL_TIMEOUT_MS = Math.max(
  300,
  Math.min(5000, Number.parseInt(process.env.AGY_CURSOR_TIMEOUT_MS ?? '1500', 10) || 1500)
);
const WORKER_IDLE_MS = Math.max(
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

function readRoutingState() {
  const file = path.join(getStateDir(), 'routing.json');
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeExplicitGroupToState(convId, shortName) {
  try {
    const dir = getStateDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'routing.json');
    let state = { conversations: {} };
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object') state = parsed;
      } catch {}
    }
    if (!state.conversations || typeof state.conversations !== 'object') {
      state.conversations = {};
    }
    const key = convId || state.activeConversationId || '__default__';
    const now = Date.now() / 1000;
    const prev = state.conversations[key] && typeof state.conversations[key] === 'object'
      ? state.conversations[key]
      : {};
    state.conversations[key] = { ...prev, explicitName: shortName, updatedAt: now };
    state.activeConversationId = key;
    state.updatedAt = now;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch {}
}

const SET_GROUP_TOOL_SCHEMA = {
  name: 'browser_set_group',
  description:
    "Set the short Chrome tab group name for the current task (automatically formatted as '✦ <name>' in blue, e.g. '✦ COMP3278', '✦ ECO1104', '✦ Visa', '✦ API', '✦ Sluice'). Call this before your first browser action in a task, or when switching to a different task/course. Use a course code for coursework, or the shortest 1-word project/task/abbreviation (at most 2 words only when needed to disambiguate).",
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description:
          "Compact group label without prefix: course code (e.g. 'COMP3278', 'ECO1104') or 1-word task/project/abbreviation (e.g. 'Visa', 'API', 'Gruper', 'Sluice', 'Playwright'). Omit filler words and generic host names.",
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
};

const IN_PAGE_BODY = String.raw`
  const W = window;
  let s = W.__agyKitCursor;
  if (a.op === 'hide' || a.op === 'show') {
    if (s && s.host && s.host.isConnected) {
      s.host.style.visibility = a.op === 'hide' ? 'hidden' : '';
    }
    return s ? [s.x, s.y] : null;
  }
  let tx = typeof a.x === 'number' ? a.x : null;
  let ty = typeof a.y === 'number' ? a.y : null;
  if (el && typeof el.getBoundingClientRect === 'function') {
    let r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    const outOfView = r.bottom < 4 || r.top > W.innerHeight - 4 || r.right < 4 || r.left > W.innerWidth - 4;
    if (outOfView && typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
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
    host.setAttribute('aria-hidden', 'true');
    Object.assign(host.style, {
      position: 'fixed', left: '0', top: '0', width: '0', height: '0',
      overflow: 'visible', zIndex: '2147483647', pointerEvents: 'none'
    });
    const root = host.attachShadow({ mode: 'closed' });
    const cur = document.createElement('div');
    Object.assign(cur.style, {
      position: 'absolute', left: '0', top: '0', width: '0', height: '0',
      pointerEvents: 'none', willChange: 'transform'
    });
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', '24');
    svg.setAttribute('height', '28');
    svg.setAttribute('viewBox', '0 0 24 28');
    Object.assign(svg.style, {
      position: 'absolute', left: '-3px', top: '-2px', overflow: 'visible',
      transformOrigin: '3px 2px', filter: 'drop-shadow(0 2px 3px rgba(0,0,0,.35))'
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
      position: 'absolute', left: '15px', top: '21px', padding: '2px 7px',
      borderRadius: '9px', background: a.color, color: '#ffffff', whiteSpace: 'nowrap',
      font: '600 11px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif',
      letterSpacing: '.2px', boxShadow: '0 1px 3px rgba(0,0,0,.3)'
    });
    cur.append(svg, tag);
    root.appendChild(cur);
    const parent = document.documentElement || document.body;
    if (!parent) return null;
    parent.appendChild(host);
    const st = Array.isArray(a.start) && a.start.length === 2
      ? a.start
      : [Math.round((W.innerWidth || 800) / 2), Math.round((W.innerHeight || 600) / 2)];
    s = W.__agyKitCursor = { host, root, cur, svg, x: st[0], y: st[1] };
    cur.style.transform = 'translate(' + s.x + 'px,' + s.y + 'px)';
  }
  s.host.style.visibility = '';
  const fx = s.x, fy = s.y;
  const dist = Math.hypot(tx - fx, ty - fy);
  const to = 'translate(' + tx + 'px,' + ty + 'px)';
  if (dist > 1 && a.ms > 0 && !document.hidden && typeof s.cur.animate === 'function') {
    const dur = Math.min(a.ms, Math.max(130, Math.round(dist * 0.85)));
    const anim = s.cur.animate(
      [{ transform: 'translate(' + fx + 'px,' + fy + 'px)' }, { transform: to }],
      { duration: dur, easing: 'cubic-bezier(.35,.75,.25,1)' }
    );
    s.cur.style.transform = to;
    await Promise.race([
      anim.finished.catch(() => {}),
      new Promise((res) => setTimeout(res, dur + 110))
    ]);
  } else {
    s.cur.style.transform = to;
  }
  s.x = tx;
  s.y = ty;
  if (a.op === 'press' && !document.hidden && typeof s.svg.animate === 'function') {
    const r = document.createElement('div');
    Object.assign(r.style, {
      position: 'absolute', left: (tx - 14) + 'px', top: (ty - 14) + 'px',
      width: '28px', height: '28px', borderRadius: '50%', boxSizing: 'border-box',
      border: '2px solid ' + a.color, background: 'rgba(26,115,232,.22)', pointerEvents: 'none'
    });
    s.root.insertBefore(r, s.cur);
    r.animate(
      [{ transform: 'scale(.3)', opacity: 1 }, { transform: 'scale(1.7)', opacity: 0 }],
      { duration: 500, easing: 'ease-out' }
    ).finished.then(() => r.remove(), () => r.remove());
    s.svg.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(.82)' }, { transform: 'scale(1)' }],
      { duration: 210, easing: 'ease-out' }
    );
  }
  return [s.x, s.y];
`;

function buildEvalFunction(arg, withElement) {
  const payload = JSON.stringify({
    ...arg,
    label: CURSOR_LABEL,
    color: CURSOR_COLOR,
  });
  if (withElement) {
    return `async (el) => { const a = ${payload}; ${IN_PAGE_BODY} }`;
  }
  return `async () => { const el = null; const a = ${payload}; ${IN_PAGE_BODY} }`;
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

function buildWorkerSpawnArgs(groupTitle) {
  const out = [];
  if (fs.existsSync(PRELOAD_PATH)) {
    out.push('--require', PRELOAD_PATH);
  }
  const args = [...baseChildArgs];
  let hadName = false;
  let hadColor = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--session-name' && i + 1 < args.length) {
      args[i + 1] = groupTitle;
      hadName = true;
      i++;
    } else if (args[i].startsWith('--session-name=')) {
      args[i] = `--session-name=${groupTitle}`;
      hadName = true;
    } else if (args[i] === '--session-color' && i + 1 < args.length) {
      args[i + 1] = GROUP_COLOR;
      hadColor = true;
      i++;
    } else if (args[i].startsWith('--session-color=')) {
      args[i] = `--session-color=${GROUP_COLOR}`;
      hadColor = true;
    }
  }
  if (!hadName) args.push('--session-name', groupTitle);
  if (!hadColor) args.push('--session-color', GROUP_COLOR);
  out.push(...args);
  return out;
}

let clientFraming = 'newline';
let clientInitParams = {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'antigravity-my-chrome', version: '1.1.0' },
};
let cachedInitializeResult = null;
let cachedToolsList = null;
let discoveryPromise = null;

// In-memory conversationId -> explicit shortName map (fast cache layered over routing.json)
const memExplicitGroups = new Map();
// groupTitle ("✦ ECO1104") -> Worker object
const workers = new Map();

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

  discoveryPromise = new Promise((resolve, reject) => {
    const probe = spawn(process.execPath, baseChildArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    const timer = setTimeout(() => {
      try { probe.kill(); } catch {}
      reject(new Error('Timed out discovering @playwright/mcp tools'));
    }, 12000);

    probe.stdout.on(
      'data',
      createJsonRpcReader((msg) => {
        if (msg.id === 1 && msg.result) {
          cachedInitializeResult = msg.result;
          probe.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          probe.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
        } else if (msg.id === 2 && msg.result) {
          clearTimeout(timer);
          const baseTools = Array.isArray(msg.result.tools) ? msg.result.tools : [];
          cachedToolsList = [
            SET_GROUP_TOOL_SCHEMA,
            ...baseTools.filter((t) => t?.name !== 'browser_set_group'),
          ];
          try { probe.stdin.end(); probe.kill(); } catch {}
          resolve();
        }
      })
    );

    probe.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    probe.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: clientInitParams,
      }) + '\n'
    );
  }).finally(() => {
    discoveryPromise = null;
  });

  return discoveryPromise;
}

function resolveCurrentGroupTitle() {
  const state = readRoutingState();
  const convId = state?.activeConversationId || '__default__';
  const convEntry = state?.conversations?.[convId];
  const shortName =
    memExplicitGroups.get(convId) ||
    convEntry?.explicitName ||
    convEntry?.fallbackName ||
    process.env.AGY_DEFAULT_GROUP ||
    'Browse';
  return { convId, groupTitle: formatGroupTitle(shortName) };
}

function createWorker(groupTitle) {
  const spawnArgs = buildWorkerSpawnArgs(groupTitle);
  const child = spawn(process.execPath, spawnArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });

  child.stderr.on('data', (chunk) => {
    process.stderr.write(chunk);
  });

  const worker = {
    groupTitle,
    child,
    internalSeq: 0,
    lastPos: null,
    usedInitialBlank: false,
    internalPending: new Map(),
    passthroughHooks: new Map(),
    queue: Promise.resolve(),
    idleTimer: null,
    readyPromise: null,
    closed: false,
  };

  function touchIdle() {
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    worker.idleTimer = setTimeout(() => {
      shutdownWorker(worker);
    }, WORKER_IDLE_MS);
    if (typeof worker.idleTimer.unref === 'function') {
      worker.idleTimer.unref();
    }
  }

  function writeToWorker(msg) {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(JSON.stringify(msg) + '\n');
    }
  }

  function parsePosFromResult(res) {
    try {
      const items = res?.content;
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (typeof item?.text !== 'string') continue;
        const m = /\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]/.exec(item.text);
        if (m) {
          worker.lastPos = [Number.parseFloat(m[1]), Number.parseFloat(m[2])];
          return;
        }
      }
    } catch {}
  }

  child.stdout.on(
    'data',
    createJsonRpcReader((msg) => {
      if (msg && typeof msg.id === 'string' && msg.id.startsWith('__agy_internal_')) {
        const pending = worker.internalPending.get(msg.id);
        if (pending) {
          worker.internalPending.delete(msg.id);
          clearTimeout(pending.timer);
          if (pending.capturePos && msg.result) parsePosFromResult(msg.result);
          pending.resolve(msg);
        }
        return;
      }
      const key = msg && msg.id !== undefined && msg.id !== null ? JSON.stringify(msg.id) : null;
      const afterHook = key ? worker.passthroughHooks.get(key) : null;
      if (afterHook) {
        worker.passthroughHooks.delete(key);
        writeToClient(msg);
        Promise.resolve(afterHook()).catch(() => {});
        return;
      }
      writeToClient(msg);
    })
  );

  child.on('exit', () => {
    worker.closed = true;
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    if (workers.get(groupTitle) === worker) {
      workers.delete(groupTitle);
    }
    for (const [, p] of worker.internalPending) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    worker.internalPending.clear();
  });

  worker.callInternal = function callInternal(method, params, timeoutMs = CURSOR_EVAL_TIMEOUT_MS, capturePos = false) {
    return new Promise((resolve) => {
      const id = `__agy_internal_${++worker.internalSeq}`;
      const timer = setTimeout(() => {
        worker.internalPending.delete(id);
        resolve(null);
      }, timeoutMs);
      worker.internalPending.set(id, { resolve, timer, capturePos });
      writeToWorker({ jsonrpc: '2.0', id, method, params });
    });
  };

  worker.callCursorEval = function callCursorEval({ target, op, x, y, ms }) {
    if (!CURSOR_ENABLED) return Promise.resolve(null);
    const hasTarget = typeof target === 'string' && target.trim().length > 0;
    const fn = buildEvalFunction(
      { op, x, y, ms: ms ?? CURSOR_DURATION_MS, start: worker.lastPos },
      hasTarget
    );
    const evalArgs = hasTarget
      ? { target: target.trim(), element: 'Antigravity cursor target', function: fn }
      : { function: fn };
    return worker.callInternal(
      'tools/call',
      { name: 'browser_evaluate', arguments: evalArgs },
      CURSOR_EVAL_TIMEOUT_MS,
      true
    );
  };

  worker.write = writeToWorker;
  worker.touchIdle = touchIdle;

  worker.readyPromise = (async () => {
    const initMsg = await worker.callInternal('initialize', clientInitParams, 10000, false);
    if (!initMsg || initMsg.error) {
      throw new Error(`Failed to initialize worker for ${groupTitle}`);
    }
    writeToWorker({ jsonrpc: '2.0', method: 'notifications/initialized' });
  })();

  touchIdle();
  return worker;
}

function shutdownWorker(worker) {
  if (!worker || worker.closed) return;
  worker.closed = true;
  if (worker.idleTimer) clearTimeout(worker.idleTimer);
  if (workers.get(worker.groupTitle) === worker) {
    workers.delete(worker.groupTitle);
  }
  try {
    worker.child.stdin.end();
    worker.child.kill();
  } catch {}
}

function getOrCreateWorker(groupTitle) {
  const existing = workers.get(groupTitle);
  if (existing && !existing.closed) {
    existing.touchIdle();
    return existing;
  }
  const created = createWorker(groupTitle);
  workers.set(groupTitle, created);
  return created;
}

async function runPreToolCursor(worker, toolName, toolArgs) {
  if (!CURSOR_ENABLED || !toolArgs || typeof toolArgs !== 'object') return;
  const target = toolArgs.target ?? toolArgs.ref;
  switch (toolName) {
    case 'browser_click':
    case 'browser_type':
    case 'browser_select_option':
    case 'browser_drop':
      if (target) await worker.callCursorEval({ target, op: 'press' });
      break;
    case 'browser_hover':
      if (target) await worker.callCursorEval({ target, op: 'move' });
      break;
    case 'browser_drag':
      if (toolArgs.startTarget) {
        await worker.callCursorEval({ target: toolArgs.startTarget, op: 'move' });
      }
      if (toolArgs.endTarget) {
        await worker.callCursorEval({
          target: toolArgs.endTarget,
          op: 'press',
          ms: Math.min(CURSOR_DURATION_MS, 320),
        });
      }
      break;
    case 'browser_fill_form':
      if (Array.isArray(toolArgs.fields)) {
        for (const f of toolArgs.fields.slice(0, 3)) {
          const ft = f?.target ?? f?.ref;
          if (ft) {
            await worker.callCursorEval({
              target: ft,
              op: 'press',
              ms: Math.min(CURSOR_DURATION_MS, 240),
            });
          }
        }
      }
      break;
    case 'browser_mouse_move_xy':
      if (typeof toolArgs.x === 'number' && typeof toolArgs.y === 'number') {
        await worker.callCursorEval({ op: 'move', x: toolArgs.x, y: toolArgs.y });
      }
      break;
    case 'browser_mouse_click_xy':
      if (typeof toolArgs.x === 'number' && typeof toolArgs.y === 'number') {
        await worker.callCursorEval({ op: 'press', x: toolArgs.x, y: toolArgs.y });
      }
      break;
    case 'browser_mouse_drag_xy':
      if (
        typeof toolArgs.startX === 'number' &&
        typeof toolArgs.startY === 'number' &&
        typeof toolArgs.endX === 'number' &&
        typeof toolArgs.endY === 'number'
      ) {
        await worker.callCursorEval({ op: 'move', x: toolArgs.startX, y: toolArgs.startY });
        await worker.callCursorEval({
          op: 'press',
          x: toolArgs.endX,
          y: toolArgs.endY,
          ms: Math.min(CURSOR_DURATION_MS, 320),
        });
      }
      break;
    default:
      break;
  }
}

async function maybeRewriteInitialBlankTab(worker, msg) {
  if (!REUSE_INITIAL_BLANK || worker.usedInitialBlank) return msg;
  const toolName = msg?.params?.name;
  const toolArgs = msg?.params?.arguments || {};

  if (toolName === 'browser_navigate') {
    worker.usedInitialBlank = true;
    return msg;
  }

  if (
    toolName === 'browser_tabs' &&
    toolArgs.action === 'new' &&
    typeof toolArgs.url === 'string' &&
    toolArgs.url.trim().length > 0 &&
    !toolArgs.isolatedContext
  ) {
    const listRes = await worker.callInternal(
      'tools/call',
      { name: 'browser_tabs', arguments: { action: 'list' } },
      8000,
      false
    );
    const text = (listRes?.result?.content || []).map((c) => c?.text || '').join('\n');
    const tabLines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^-\s+\d+:/.test(l));
    if (tabLines.length === 1 && /\(about:blank\)\s*$/i.test(tabLines[0])) {
      worker.usedInitialBlank = true;
      return {
        ...msg,
        params: {
          ...msg.params,
          name: 'browser_navigate',
          arguments: { url: toolArgs.url.trim() },
        },
      };
    }
    if (tabLines.length > 0) {
      worker.usedInitialBlank = true;
    }
  }
  return msg;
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
    const state = readRoutingState();
    const convId = state?.activeConversationId || '__default__';
    memExplicitGroups.set(convId, shortName);
    writeExplicitGroupToState(convId, shortName);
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

  const { groupTitle } = resolveCurrentGroupTitle();
  const worker = getOrCreateWorker(groupTitle);

  worker.queue = worker.queue
    .then(async () => {
      await worker.readyPromise;
      worker.touchIdle();

      const effectiveMsg = await maybeRewriteInitialBlankTab(worker, msg);
      const effName = effectiveMsg.params?.name;
      const effArgs = effectiveMsg.params?.arguments || {};

      if (
        CURSOR_ENABLED &&
        effName === 'browser_take_screenshot' &&
        effectiveMsg.id !== undefined &&
        effectiveMsg.id !== null
      ) {
        await worker.callCursorEval({ op: 'hide', ms: 0 });
        const donePromise = new Promise((resolve) => {
          const key = JSON.stringify(effectiveMsg.id);
          const fallbackTimer = setTimeout(() => {
            worker.passthroughHooks.delete(key);
            resolve();
          }, 25000);
          worker.passthroughHooks.set(key, () => {
            clearTimeout(fallbackTimer);
            resolve();
          });
        });
        worker.write(effectiveMsg);
        await donePromise;
        await worker.callCursorEval({ op: 'show', ms: 0 });
        return;
      }

      await runPreToolCursor(worker, effName, effArgs);
      worker.write(effectiveMsg);
    })
    .catch((err) => {
      writeToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `my-chrome worker error (${groupTitle}): ${err?.message || err}` }],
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
      writeToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: cachedInitializeResult,
      });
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
      writeToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: cachedToolsList },
      });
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

  // Fallback for any other request (e.g., resources/list, prompts/list)
  if (msg.id !== undefined && msg.id !== null) {
    const { groupTitle } = resolveCurrentGroupTitle();
    const worker = getOrCreateWorker(groupTitle);
    worker.queue = worker.queue.then(async () => {
      await worker.readyPromise;
      worker.write(msg);
    });
  }
}

// Allow importing helper functions in unit tests without running stdio server
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  process.stdin.on(
    'data',
    createJsonRpcReader((msg) => {
      handleClientMessage(msg).catch(() => {});
    }, (detected) => {
      clientFraming = detected;
    })
  );

  process.stdin.on('end', () => {
    for (const w of [...workers.values()]) {
      shutdownWorker(w);
    }
    process.exit(0);
  });
}
