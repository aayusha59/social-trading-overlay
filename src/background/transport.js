/**
 * Authenticated pump.fun and fomo.family transport: service-worker fetch, then a tab fallback.
 */
import {
  FOMO_API,
  FOMO_ORIGIN,
  FOMO_SOLANA_NETWORK,
  FOMO_TAB_PATTERN,
  PUMP_ORIGIN,
  PUMP_TAB_PATTERN,
} from "../shared/constants.js";
import { errMessage } from "../shared/format.js";
import { request } from "../shared/http.js";

function isCorsRejection(res) {
  const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data || "");
  return /cors/i.test(text);
}

/**
 * Authenticated pump.fun calls: service-worker fetch first (Origin rewritten),
 * then the same request inside a pump.fun tab if the direct path is unusable.
 *
 * - status 0 / CORS: open a background tab if none exists
 * - 401: only reuse an already-open tab
 * - any other status is returned as-is
 */
export async function pumpCall(url, init) {
  let res = await request(url, init);
  let via = "direct";

  const corsBlocked = res.status === 403 && isCorsRejection(res);
  const retry = !res.ok && (res.status === 0 || res.status === 401 || corsBlocked);
  if (retry) {
    const createIfMissing = res.status === 0 || corsBlocked;
    const viaTab = await runInTab(PUMP_TAB_PATTERN, PUMP_ORIGIN, url, init, { createIfMissing });
    if (viaTab) {
      res = viaTab;
      via = "tab";
    }
  }
  return { ...res, via };
}

/**
 * fomo.family signs in with a cookie that lasts about an hour, and only fomo's own app
 * renews it (when fomo.family is open). So when fomo says signed out and no fomo.family tab
 * is open, open one in the background, let the app renew the cookie, retry, and close it.
 */
/** fomo answers 431 when the cookie is gone (expired cookies are dropped) and 401 when it's stale. */
const FOMO_SIGNED_OUT = new Set([401, 431]);
const FOMO_RENEW_TRIES = 8;
const FOMO_RENEW_GAP_MS = 1500;
const FOMO_SIGNED_OUT_PAUSE_MS = 10 * 60_000;
let fomoRenewal = null;
let fomoSignedOutUntil = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The session test: fomo's own "who am I" lookup. Read-only, so it is safe to repeat. */
const FOMO_WHOAMI = [
  `${FOMO_API}/v2/users/current`,
  { method: "GET", headers: { "content-type": "application/json", "x-supported-chains": String(FOMO_SOLANA_NETWORK) } },
];

/**
 * Resolves to the caller's request sent once more after the sign-in is renewed,
 * or null if fomo still says signed out. Only the session test is repeated, never
 * the caller's request, so a thesis can't post twice.
 */
function renewFomoSession(url, init) {
  if (Date.now() < fomoSignedOutUntil) return Promise.resolve(null);
  // One background tab at a time, however many checks hit the 401 together.
  fomoRenewal ||= (async () => {
    const tab = await chrome.tabs.create({ url: `${FOMO_ORIGIN}/`, active: false });
    try {
      await waitForTabComplete(tab.id, 20000);
      for (let i = 0; i < FOMO_RENEW_TRIES; i++) {
        const res = await request(...FOMO_WHOAMI);
        if (res.ok) return true;
        await sleep(FOMO_RENEW_GAP_MS);
      }
      fomoSignedOutUntil = Date.now() + FOMO_SIGNED_OUT_PAUSE_MS;
      return false;
    } finally {
      chrome.tabs.remove(tab.id).catch(() => {});
      fomoRenewal = null;
    }
  })();
  return fomoRenewal.then((renewed) => (renewed ? request(url, init) : null));
}

/**
 * fomo.family calls: service-worker fetch first (Origin rewritten, cookies carried).
 * - signed out (401/431) with a fomo.family tab open: run it in that tab.
 * - signed out with none open: renew the sign-in in a background tab, then retry.
 * - status 0 / 403 (refused): run it in a fomo.family tab, opened only when posting.
 */
export async function fomoCall(url, init, { createTab = false } = {}) {
  let res = await request(url, init);
  let via = "direct";
  if (res.ok) return { ...res, via };

  if (FOMO_SIGNED_OUT.has(res.status)) {
    const [open] = await chrome.tabs.query({ url: FOMO_TAB_PATTERN });
    if (open) {
      const viaTab = await runInTab(FOMO_TAB_PATTERN, FOMO_ORIGIN, url, init, { createIfMissing: false });
      if (viaTab) return { ...viaTab, via: "tab" };
    }
    const renewed = await renewFomoSession(url, init);
    return renewed ? { ...renewed, via } : { ...res, via };
  }

  if (res.status === 0 || res.status === 403) {
    const viaTab = await runInTab(FOMO_TAB_PATTERN, FOMO_ORIGIN, url, init, { createIfMissing: createTab });
    if (viaTab) {
      res = viaTab;
      via = "tab";
    }
  }
  return { ...res, via };
}

async function runInTab(pattern, origin, url, init, { createIfMissing }) {
  let [tab] = await chrome.tabs.query({ url: pattern });
  let created = false;
  if (!tab) {
    if (!createIfMissing) return null;
    tab = await chrome.tabs.create({ url: `${origin}/`, active: false });
    created = true;
    await waitForTabComplete(tab.id, 20000);
  }
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: pageFetch,
      args: [url, init],
    });
    return injection?.result ?? null;
  } catch (err) {
    return { ok: false, status: 0, data: null, error: `Tab fallback failed: ${errMessage(err)}` };
  } finally {
    if (created) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

/** Injected into the page. Must stay self-contained (no imports, no closures). */
function pageFetch(url, init) {
  if (init?.body && typeof init.body === "object" && (init.body.__formData || init.body.__files)) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(init.body.__formData || {})) fd.append(k, String(v));
    for (const [field, file] of Object.entries(init.body.__files || {})) {
      if (!file?.dataUrl) continue;
      const comma = file.dataUrl.indexOf(",");
      const bin = atob(file.dataUrl.slice(comma + 1));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      fd.append(field, new Blob([bytes], { type: file.type || "application/octet-stream" }), file.name || "image");
    }
    const headers = { ...(init.headers || {}) };
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === "content-type") delete headers[k];
    }
    init = { ...init, headers, body: fd };
  }
  return fetch(url, { ...init, credentials: "include" })
    .then(async (r) => {
      const text = await r.text();
      let data = text;
      try {
        data = JSON.parse(text);
      } catch {
        /* raw */
      }
      return { ok: r.ok, status: r.status, data };
    })
    .catch((e) => ({ ok: false, status: 0, data: null, error: String(e && e.message ? e.message : e) }));
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    function listener(id, info) {
      if (id === tabId && info.status === "complete") done();
    }
    function done() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      setTimeout(resolve, 1200);
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}
