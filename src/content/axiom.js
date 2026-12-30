/**
 * Content-script entry for axiom.trade coin pages (/meme/* and /token/*).
 * Detects the coin mint, puts the Callout button in Axiom's header, and talks to the service worker.
 */
import { BASE58_FULL, STATS_POLL_MS, TEXT_LIMIT } from "../shared/constants.js";
import { shortAddr } from "../shared/format.js";
import { send } from "../shared/messaging.js";
import { canScanPage, detectMintFromDom, pairFromUrl } from "./detect.js";
import { Launcher, readAxiomTheme } from "./launcher.js";
import { Overlay } from "./overlay.js";

const state = {
  pair: null,
  mint: null,
  coin: null,
  resolving: false,
  resolvedFor: null,
  /** True only after DexScreener (or the URL itself) confirmed the mint for this pair. */
  mintVerified: false,
  rejected: new Set(),
  /** Last sign-in answer per site, so switching tabs never shows the other site's account. */
  auth: { pump: null, fomo: null },
  busy: false,
  /** Your posts on this coin, per site. Shape: see summarizeCallout. */
  existing: null,
  fomoExisting: null,
  ineligible: null,
  statsTimer: null,
  detectFailed: false,
  /** Set once the extension reloads: this tab's script can no longer reach the service worker. */
  contextLost: false,
};

let overlay = null;
let scanTimer = null;
let resolveAttempts = 0;
let nextResolveAt = 0;
/** The first tries run back to back while the page draws. */
const QUICK_RESOLVE_ATTEMPTS = 5;
/** A pool can take a minute to reach the lookup services, so then keep asking for about 2 minutes. */
const RESOLVE_RETRY_MS = 5000;
const MAX_RESOLVE_ATTEMPTS = QUICK_RESOLVE_ATTEMPTS + 24;

async function boot() {
  if (!document.body) {
    await new Promise((r) => document.addEventListener("DOMContentLoaded", r, { once: true }));
  }

  overlay = new Overlay({
    onSubmit: submitCallout,
    onManualMint: useManual,
    onDiagnose: runDiagnosis,
    onDestChange: () => {
      overlay.setStatus("", "");
      overlay.render(state);
      overlay.renderAuth(state.auth[overlay.getDest()], overlay.getDest());
      syncStatsPoll();
      refreshAuth();
      if (overlay.getDest() === "fomo") refreshFomoState();
    },
  });
  await overlay.mount();
  onRouteChange();
  refreshAuth();

  const launcher = new Launcher(openOverlay);
  launcher.place(!!state.pair);

  new MutationObserver(() => {
    launcher.restore(!!state.pair);
    scheduleScan();
  }).observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  let lastHref = location.href;
  const routeTimer = setInterval(() => {
    if (!chrome.runtime?.id) {
      clearInterval(routeTimer);
      onContextLost();
      return;
    }
    if (location.href !== lastHref) {
      lastHref = location.href;
      onRouteChange();
    }
    launcher.place(!!state.pair);
    if (state.pair && !state.mintVerified) resolveMint();
  }, 400);

  window.addEventListener("popstate", onRouteChange);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && (state.existing || state.fomoExisting)) syncStatsPoll();
  });
}

function openOverlay() {
  overlay.open(readAxiomTheme());
  if (state.contextLost) return;
  // Sign-in and stats can be stale: neither is kept up to date while the overlay is closed.
  refreshAuth();
  syncStatsPoll();
}

function onContextLost() {
  state.contextLost = true;
  state.pair = null;
  state.mint = null;
  state.coin = null;
  state.existing = null;
  state.ineligible = null;
  clearTimeout(scanTimer);
  stopStatsPoll();
  overlay.render(state);
  overlay.setStatus("The extension was reloaded. Refresh this page to keep using it.", "err");
}

function scheduleScan() {
  if (state.contextLost) return;
  if (state.mintVerified && state.resolvedFor === state.pair && state.mint) return;
  if (resolveAttempts >= MAX_RESOLVE_ATTEMPTS) return;
  clearTimeout(scanTimer);
  scanTimer = setTimeout(resolveMint, 400);
}

function onRouteChange() {
  if (state.contextLost) return;
  const pair = pairFromUrl();
  if (pair === state.pair && state.mint && state.mintVerified) return;
  const pairChanged = pair !== state.pair;
  if (pairChanged) {
    state.mint = null;
    state.coin = null;
    state.existing = null;
    state.fomoExisting = null;
    state.ineligible = null;
    state.resolvedFor = null;
    state.mintVerified = false;
    state.detectFailed = false;
    state.rejected.clear();
    resolveAttempts = 0;
    nextResolveAt = 0;
    overlay.setAttachment(null);
    stopStatsPoll();
  }
  state.pair = pair;
  overlay.render(state);
  if (!state.mint) overlay.setStatus(pair ? "Detecting coin..." : "", "");
  if (pair) resolveMint();
}

async function tryAdopt(candidate, source, { verified = false, hint = null } = {}) {
  if (!candidate || state.rejected.has(candidate)) return false;
  if (candidate === state.mint) {
    state.resolvedFor = state.pair;
    if (verified) state.mintVerified = true;
    return true;
  }
  const pairAtStart = state.pair;
  let res = await send({
    type: "LOOKUP_COIN",
    mint: candidate,
    allowUnknown: source === "manual paste",
  });
  if (!res.ok && hint) res = { ok: true, coin: hint };
  if (!res.ok) {
    state.rejected.add(candidate);
    return false;
  }
  // Meanwhile you may have changed page, or pasted the CA yourself.
  if (source !== "manual paste" && (pairFromUrl() !== pairAtStart || state.mintVerified)) return false;
  state.mint = candidate;
  state.coin = res.coin;
  state.resolvedFor = state.pair;
  state.mintVerified = verified;
  state.detectFailed = false;
  state.existing = null;
  state.fomoExisting = null;
  state.ineligible = null;
  stopStatsPoll();
  overlay.render(state);
  overlay.setStatus("", "");
  refreshCalloutState();
  if (overlay.getDest() === "fomo") refreshFomoState();
  return true;
}

/** Your fomo theses on this coin, so their likes and views can show. */
async function refreshFomoState() {
  const mint = state.mint;
  if (!mint) return;
  const res = await send({ type: "FOMO_THESIS_STATE", mint });
  if (state.mint !== mint || !res.ok) return;
  state.fomoExisting = res.existing || null;
  overlay.render(state);
  if (overlay.getDest() === "fomo") syncStatsPoll();
}

async function refreshCalloutState() {
  const mint = state.mint;
  if (!mint) return;
  const res = await send({ type: "CALLOUT_STATE", mint });
  if (state.mint !== mint) return;
  if (!res.ok) return;
  state.existing = res.existing || null;
  state.ineligible = res.eligible === false && !res.existing ? res.reasonType : null;
  overlay.render(state);
  syncStatsPoll();
}

async function resolveMint() {
  if (state.contextLost || state.resolving) return;
  if (state.mintVerified && state.resolvedFor === state.pair && state.mint) return;
  if (resolveAttempts >= MAX_RESOLVE_ATTEMPTS || Date.now() < nextResolveAt) return;
  // Background tabs wait, so many open coins don't use up the lookup services' rate limits.
  if (document.hidden && resolveAttempts >= QUICK_RESOLVE_ATTEMPTS) return;
  state.resolving = true;
  resolveAttempts += 1;
  // A coin refused earlier may only have been too new.
  if (resolveAttempts > QUICK_RESOLVE_ATTEMPTS) state.rejected.clear();
  try {
    const pair = state.pair || pairFromUrl();
    if (!pair) return;
    const res = await send({ type: "RESOLVE_PAIR", pair });
    if (pairFromUrl() !== pair) return;
    if (res.ok && res.mint) {
      await tryAdopt(res.mint, res.source || "DexScreener", { verified: true, hint: res.coin || null });
      return;
    }
    if (await tryAdopt(pair, "URL", { verified: true })) return;
    if (!state.mint && canScanPage()) {
      const fromDom = detectMintFromDom({ pair: state.pair, rejected: state.rejected });
      if (await tryAdopt(fromDom, "page", { verified: false })) return;
    }
    if (!state.mint) {
      state.detectFailed = resolveAttempts >= MAX_RESOLVE_ATTEMPTS;
      overlay.render(state);
      if (state.detectFailed) overlay.setStatus("Could not detect the CA. Paste the mint address below.", "");
      else if (resolveAttempts === 1) overlay.setStatus("Still looking up the CA. Paste it below if you have it.", "");
    }
  } finally {
    state.resolving = false;
    if (resolveAttempts >= QUICK_RESOLVE_ATTEMPTS) nextResolveAt = Date.now() + RESOLVE_RETRY_MS;
  }
}

function stopStatsPoll() {
  clearInterval(state.statsTimer);
  state.statsTimer = null;
  overlay?.setLive(false);
}

function syncStatsPoll() {
  stopStatsPoll();
  if (overlay.getDest() === "fomo") {
    syncFomoStatsPoll();
    return;
  }
  const id = state.existing?.id;
  if (!id) return;
  overlay.setLive(true);
  const tick = async () => {
    if (document.hidden || !overlay.isOpen()) return;
    if (state.existing?.id !== id) return;
    const res = await send({ type: "GET_CALLOUT", calloutId: id });
    if (!res.ok || !res.existing) return;
    if (state.existing?.id !== id) return;
    state.existing = { ...state.existing, ...res.existing };
    overlay.render(state);
  };
  state.statsTimer = setInterval(tick, STATS_POLL_MS);
  tick();
}

/** Reposts and quotes refresh every fifth poll (15s), the pace fomo's own app uses for counts. */
const FOMO_REPOST_TICKS = 5;

function syncFomoStatsPoll() {
  const id = state.fomoExisting?.id;
  if (!id) return;
  overlay.setLive(true);
  let ticks = 0;
  const tick = async () => {
    if (document.hidden || !overlay.isOpen()) return;
    if (state.fomoExisting?.id !== id || overlay.getDest() !== "fomo") return;
    const { first, latest } = state.fomoExisting;
    ticks++;
    const res = await send({
      type: "FOMO_THESIS_STATS",
      ids: [first, latest].filter(Boolean).map((p) => p.id),
      reposts: ticks % FOMO_REPOST_TICKS === 0,
    });
    if (!res.ok || state.fomoExisting?.id !== id || overlay.getDest() !== "fomo") return;
    for (const post of [state.fomoExisting.first, state.fomoExisting.latest]) {
      if (post) post.stats = { ...post.stats, ...res.stats[post.id] };
    }
    overlay.render(state);
  };
  state.statsTimer = setInterval(tick, STATS_POLL_MS);
  tick();
}

async function refreshAuth() {
  const dest = overlay.getDest();
  const res = await send({ type: dest === "fomo" ? "FOMO_AUTH" : "AUTH_STATUS" });
  state.auth[dest] = res;
  if (overlay.getDest() !== dest) return;
  overlay.renderAuth(res, dest);
}

/** Added to a refusal when length is the likely reason. */
function overLimit(content, dest) {
  const limit = TEXT_LIMIT[dest];
  if (content.length <= limit) return "";
  return ` It's ${content.length.toLocaleString("en-US")} characters, over the usual ${limit.toLocaleString("en-US")}.`;
}

async function submitThesis() {
  if (state.busy || !state.mint) return;
  const content = overlay.getMessage();
  if (!content) {
    overlay.setStatus("Type your thesis first.", "err");
    overlay.focusMessage();
    return;
  }
  state.busy = true;
  overlay.render(state);
  overlay.setStatus("Posting thesis to fomo...", "");

  const mint = state.mint;
  const res = await send({ type: "FOMO_THESIS", mint, content });
  state.busy = false;
  overlay.render(state);
  if (state.mint !== mint) return;

  if (res.ok) {
    const name = state.coin ? state.coin.symbol : shortAddr(mint);
    overlay.setStatus(`Thesis posted to fomo for ${name}.`, "ok");
    overlay.clearComposer();
    refreshFomoState();
    return;
  }
  overlay.setStatus((res.error || "fomo request failed.") + overLimit(content, "fomo"), "err", res.data || null);
}

async function useManual(value) {
  if (state.contextLost) return;
  if (!BASE58_FULL.test(value)) {
    overlay.setStatus("That does not look like a Solana address.", "err");
    return;
  }
  state.rejected.delete(value);
  overlay.setStatus("Checking pump.fun...", "");
  const ok = await tryAdopt(value, "manual paste", { verified: true });
  if (!ok) overlay.setStatus("That address is not a usable mint.", "err");
  else overlay.clearManual();
}

/**
 * The listing site hides a callout when the author's position is closed
 * (exited, or held amount is 0). This prints the same eligibility / positions /
 * balance data the web client uses.
 */
async function runDiagnosis() {
  const mint = state.mint;
  if (!mint) return overlay.setStatus("No coin detected yet.", "err");
  overlay.setDiagnosis("Asking pump.fun...");
  const r = await send({ type: "DIAGNOSE_POSITION", mint });
  if (!r.ok) {
    overlay.setDiagnosis(r.error || "Diagnosis failed");
    return;
  }
  const lines = [`session wallet: ${r.wallet}`];
  const e = r.eligibility || {};
  if (e.error) {
    lines.push(`eligibility: ${e.error}`);
  } else {
    lines.push(
      `eligibility: ${e.eligible ? "eligible" : `not eligible (${e.reason})`}, verdict=${e.verdict}, attemptsRemaining=${e.attemptsRemaining}`,
    );
    lines.push(
      `  position credited: ${e.position ? `held=${e.position.amountHeld} valueUsd=${e.position.valueUsd} boughtUsd=${e.position.amountBoughtUsd}` : "none"}`,
    );
  }
  if (r.positions?.error) {
    lines.push(`positions: ${r.positions.error}`);
  } else if (!r.positions?.length) {
    lines.push("positions: no row for this mint under your wallet");
  } else {
    for (const p of r.positions) {
      lines.push(
        `position row: wallet=${p.walletAddress} held=${p.amountHeld} isExited=${p.isExited} pnlUsd=${p.pnlUsd} transfers=${p.hasTransfers}${p.callout ? ` callout=${p.callout.calloutId}` : ""}`,
      );
    }
    const open = r.positions.some((p) => !p.isExited && p.amountHeld > 0);
    lines.push(
      open
        ? "=> an OPEN position is on file; the callout should be listed"
        : "=> this position is CLOSED; that is why the callout is hidden",
    );
  }
  const oc = r.onChain || {};
  if (!oc.checked) lines.push(`on-chain balance check: unavailable${oc.error ? ` (${oc.error})` : ""}`);
  else if (oc.held) lines.push(`on-chain: session wallet holds ${oc.held.balance ?? oc.held.amount ?? JSON.stringify(oc.held)}`);
  else lines.push("on-chain: session wallet holds 0 of this mint (a different wallet may be the one trading)");
  overlay.setDiagnosis(lines.join("\n"));
}

async function submitCallout() {
  if (overlay.getDest() === "fomo") return submitThesis();
  if (state.busy || !state.mint || state.ineligible) return;
  const content = overlay.getMessage();
  const attachment = overlay.getAttachment();
  const voice = attachment?.kind === "voice";
  if (overlay.isRecording()) {
    overlay.setStatus("Stop the recording first.", "err");
    return;
  }
  if (state.existing && !content && !voice) {
    overlay.setStatus("Type your update first.", "err");
    overlay.focusMessage();
    return;
  }
  state.busy = true;
  overlay.render(state);
  if (voice) overlay.setStatus("Sending the voice note. pump.fun transcribes it before it posts...", "");
  else overlay.setStatus(state.existing ? "Posting update..." : "Posting callout...", "");

  const mint = state.mint;
  const res = await send({ type: "CREATE_CALLOUT", mint, content, attachment });
  state.busy = false;
  if (state.mint !== mint) return;

  if (res.existing) state.existing = { ...(state.existing || {}), ...res.existing };
  overlay.render(state);
  syncStatsPoll();

  if (res.ok) {
    const name = state.coin ? state.coin.symbol : shortAddr(mint);
    const extra = voice ? " with voice note" : attachment ? " with image" : "";
    overlay.setStatus(
      res.kind === "update"
        ? `Update${extra} posted to your ${name} callout.`
        : `Callout${extra} posted for ${name}.`,
      "ok",
    );
    overlay.clearComposer();
    refreshCalloutState();
    return;
  }
  if (!res.status && res.error && (res.kind === "update" || res.kind === "voice")) {
    overlay.setStatus(res.error, "err");
    return;
  }

  const hint = res.status === 401 ? " Sign in to pump.fun in this browser, then retry." : "";
  const head = res.status ? `pump.fun returned ${res.status}.` : res.error || "Request failed.";
  overlay.setStatus(head + hint + overLimit(content, "pump"), "err", res.data || res.error || null);
  overlay.render(state);
}

if (!window.__axiomPumpCalloutLoaded) {
  window.__axiomPumpCalloutLoaded = true;
  boot().catch((err) => {
    console.error("[pf-callout] overlay failed to start", err);
  });
}
