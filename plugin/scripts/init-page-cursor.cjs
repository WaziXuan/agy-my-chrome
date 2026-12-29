/**
 * In-process Playwright MCP `initPage` module:
 * Captures each session's internal Playwright MCP `Context` (`tab.context`) into
 * `globalThis.__agyTabContexts` keyed by `config.sessionName` so `cursor-proxy.mjs`
 * (running inside the exact same `node.exe` process) can drive the Closed Shadow DOM
 * cursor directly on `tab.page` / `tab.targetLocator` with 0ms `waitForCompletion`
 * overhead and 0 stolen console/download events.
 */
'use strict';

if (!globalThis.__agyTabContexts) {
  globalThis.__agyTabContexts = new Map();
}

async function initPage({ page }) {
  try {
    const syms = Object.getOwnPropertySymbols(page);
    for (const sym of syms) {
      const tab = page[sym];
      if (tab && tab.context && tab.context.config) {
        const key = tab.context.config.sessionName || '__default__';
        globalThis.__agyTabContexts.set(key, tab.context);
        break;
      }
    }
  } catch {}
}

module.exports = { default: initPage };
