/**
 * Preload hook (--require) for @playwright/mcp child workers:
 * Playwright Extension 0.7.0+ (connect.js) natively supports `resumeSession=true`
 * to re-adopt an orphaned grey tab group with the same `tabGroupTitle` instead of
 * creating duplicate groups and extra about:blank tabs, but @playwright/mcp 0.0.86
 * does not append `resumeSession=true` to the connect.html URL yet.
 *
 * This preload wraps child_process.spawn and appends `resumeSession=true` whenever
 * Chrome is launched with the Playwright Extension's connect.html URL.
 */
'use strict';

const cp = require('node:child_process');
const origSpawn = cp.spawn;

function patchConnectArgs(args) {
  if (!Array.isArray(args)) return args;
  let changed = false;
  const next = args.map((arg) => {
    if (
      typeof arg === 'string' &&
      arg.startsWith('chrome-extension://') &&
      arg.includes('/connect.html?')
    ) {
      try {
        const u = new URL(arg);
        if (!u.searchParams.has('resumeSession')) {
          u.searchParams.set('resumeSession', 'true');
          changed = true;
          return u.toString();
        }
      } catch {}
    }
    return arg;
  });
  return changed ? next : args;
}

cp.spawn = function patchedSpawn(command, args, options) {
  return origSpawn.call(this, command, patchConnectArgs(args), options);
};
