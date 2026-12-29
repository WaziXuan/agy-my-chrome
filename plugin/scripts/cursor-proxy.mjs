#!/usr/bin/env node
/**
 * Stdio MCP proxy for Antigravity ("my-chrome"):
 * Wraps @playwright/mcp and draws an in-page blue "Antigravity" cursor inside a
 * closed Shadow Root (aria-hidden, pointer-events: none, CSP & Trusted-Types safe),
 * modeled directly on hermes-kit's browser_cursor.py.
 *
 * - Glides to target elements/coordinates before click, hover, type, fill_form,
 *   select_option, drop, drag, and mouse_*_xy calls, with a click ripple on press.
 * - Hides the overlay before browser_take_screenshot and restores it right after,
 *   so the model never sees the cosmetic cursor.
 * - Skips animation waiting when document.hidden is true so background Chrome tabs
 *   with frozen requestAnimationFrame never stall tool execution.
 * - Swallows any cursor error or timeout so a cosmetic failure never costs a click.
 * - Set AGY_CURSOR=0 (or false/off) to disable the overlay completely.
 */

import { spawn } from 'node:child_process';

const childArgs = process.argv.slice(2);
if (childArgs.length === 0) {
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
const CURSOR_LABEL = process.env.AGY_CURSOR_LABEL || 'Antigravity';
const CURSOR_COLOR = process.env.AGY_CURSOR_COLOR || '#1a73e8';

// In-page helper injected via browser_evaluate. Uses DOM + Web Animations APIs only
// (no innerHTML, no <style>) so strict CSP / Trusted Types pages work cleanly.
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
      // Skip leading CR/LF whitespace between messages
      let start = 0;
      while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start++;
      if (start > 0) buf = buf.subarray(start);
      if (buf.length === 0) break;

      // Support Content-Length header framing if a client ever uses it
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

      // Standard MCP stdio newline-delimited JSON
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

const child = spawn(process.execPath, childArgs, {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: process.env,
});

child.stderr.on('data', (chunk) => {
  process.stderr.write(chunk);
});

let clientFraming = 'newline';
let internalSeq = 0;
let lastPos = null;
const internalPending = new Map();
const passthroughHooks = new Map();

function writeToClient(msg) {
  const json = JSON.stringify(msg);
  if (clientFraming === 'content-length') {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(json + '\n');
  }
}

function writeToChild(msg) {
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
        lastPos = [Number.parseFloat(m[1]), Number.parseFloat(m[2])];
        return;
      }
    }
  } catch {}
}

child.stdout.on(
  'data',
  createJsonRpcReader((msg) => {
    if (msg && typeof msg.id === 'string' && msg.id.startsWith('__agy_cursor_')) {
      const pending = internalPending.get(msg.id);
      if (pending) {
        internalPending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.result) parsePosFromResult(msg.result);
        pending.resolve(msg);
      }
      return;
    }
    const key = msg && msg.id !== undefined && msg.id !== null ? JSON.stringify(msg.id) : null;
    const afterHook = key ? passthroughHooks.get(key) : null;
    if (afterHook) {
      passthroughHooks.delete(key);
      writeToClient(msg);
      Promise.resolve(afterHook()).catch(() => {});
      return;
    }
    writeToClient(msg);
  })
);

function callInternalEvaluate({ target, op, x, y, ms }) {
  if (!CURSOR_ENABLED) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = `__agy_cursor_${++internalSeq}`;
    const hasTarget = typeof target === 'string' && target.trim().length > 0;
    const fn = buildEvalFunction(
      { op, x, y, ms: ms ?? CURSOR_DURATION_MS, start: lastPos },
      hasTarget
    );
    const evalArgs = hasTarget
      ? { target: target.trim(), element: 'Antigravity cursor target', function: fn }
      : { function: fn };

    const timer = setTimeout(() => {
      internalPending.delete(id);
      resolve(null);
    }, CURSOR_EVAL_TIMEOUT_MS);

    internalPending.set(id, { resolve, timer });
    writeToChild({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'browser_evaluate',
        arguments: evalArgs,
      },
    });
  });
}

async function runPreToolCursor(toolName, toolArgs) {
  if (!CURSOR_ENABLED || !toolArgs || typeof toolArgs !== 'object') return;
  const target = toolArgs.target ?? toolArgs.ref;
  switch (toolName) {
    case 'browser_click':
    case 'browser_type':
    case 'browser_select_option':
    case 'browser_drop':
      if (target) await callInternalEvaluate({ target, op: 'press' });
      break;
    case 'browser_hover':
      if (target) await callInternalEvaluate({ target, op: 'move' });
      break;
    case 'browser_drag':
      if (toolArgs.startTarget) {
        await callInternalEvaluate({ target: toolArgs.startTarget, op: 'move' });
      }
      if (toolArgs.endTarget) {
        await callInternalEvaluate({
          target: toolArgs.endTarget,
          op: 'press',
          ms: Math.min(CURSOR_DURATION_MS, 320),
        });
      }
      break;
    case 'browser_fill_form':
      if (Array.isArray(toolArgs.fields)) {
        const slice = toolArgs.fields.slice(0, 3);
        for (const f of slice) {
          const ft = f?.target ?? f?.ref;
          if (ft) {
            await callInternalEvaluate({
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
        await callInternalEvaluate({ op: 'move', x: toolArgs.x, y: toolArgs.y });
      }
      break;
    case 'browser_mouse_click_xy':
      if (typeof toolArgs.x === 'number' && typeof toolArgs.y === 'number') {
        await callInternalEvaluate({ op: 'press', x: toolArgs.x, y: toolArgs.y });
      }
      break;
    case 'browser_mouse_drag_xy':
      if (
        typeof toolArgs.startX === 'number' &&
        typeof toolArgs.startY === 'number' &&
        typeof toolArgs.endX === 'number' &&
        typeof toolArgs.endY === 'number'
      ) {
        await callInternalEvaluate({ op: 'move', x: toolArgs.startX, y: toolArgs.startY });
        await callInternalEvaluate({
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

let queue = Promise.resolve();

function handleClientMessage(msg) {
  queue = queue
    .then(async () => {
      if (
        CURSOR_ENABLED &&
        msg &&
        msg.method === 'tools/call' &&
        msg.params &&
        typeof msg.params.name === 'string'
      ) {
        const toolName = msg.params.name;
        const toolArgs = msg.params.arguments || {};

        if (toolName === 'browser_take_screenshot' && msg.id !== undefined && msg.id !== null) {
          await callInternalEvaluate({ op: 'hide', ms: 0 });
          const donePromise = new Promise((resolve) => {
            const key = JSON.stringify(msg.id);
            const fallbackTimer = setTimeout(() => {
              passthroughHooks.delete(key);
              resolve();
            }, 25000);
            passthroughHooks.set(key, () => {
              clearTimeout(fallbackTimer);
              resolve();
            });
          });
          writeToChild(msg);
          await donePromise;
          await callInternalEvaluate({ op: 'show', ms: 0 });
          return;
        }

        await runPreToolCursor(toolName, toolArgs);
      }
      writeToChild(msg);
    })
    .catch(() => {
      try {
        writeToChild(msg);
      } catch {}
    });
}

process.stdin.on(
  'data',
  createJsonRpcReader(handleClientMessage, (detected) => {
    clientFraming = detected;
  })
);

process.stdin.on('end', () => {
  queue.finally(() => {
    try {
      child.stdin.end();
    } catch {}
  });
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.exit(1);
  }
  process.exit(code ?? 0);
});
