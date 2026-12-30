import {
  MAX_IMAGE_BYTES,
  MAX_VOICE_MS,
  OVERLAY_HOST_ID,
  PUMP_COIN_IMAGE,
  QUICK_EMOJIS,
  TEXT_LIMIT,
} from "../shared/constants.js";
import { fmtBytes, fmtClock, fmtStat, fmtUsd, shortAddr, timeAgo } from "../shared/format.js";
import { VoiceRecorder, playTake, readDataUrl } from "./voice.js";

/**
 * The callout composer: a modal dialog in a shadow root, over the live Axiom page.
 * Coin/auth/callout state is owned by the boot script; this module owns the DOM.
 */
export class Overlay {
  constructor({ onSubmit, onManualMint, onDiagnose, onDestChange }) {
    this.onSubmit = onSubmit;
    this.onManualMint = onManualMint;
    this.onDiagnose = onDiagnose;
    this.onDestChange = onDestChange;
    /** Where "Call out" posts: "pump" (pump.fun callout) or "fomo" (fomo.family thesis). */
    this.dest = "pump";
    /** Which of your posts the card shows once there's an update: "first" or "latest". */
    this.view = "latest";
    this.ui = null;
    /** One image or voice note: { kind, name, type, dataUrl }. Voice notes also carry decoded `audio`. */
    this.attachment = null;
    /** How long the current recording is, or null when not recording. */
    this.recordingMs = null;
    /** Stops the playing voice note; null when nothing plays. */
    this.stopPlaying = null;
    this.recorder = new VoiceRecorder({
      onChange: (ms) => {
        this.recordingMs = ms;
        this.#renderAttachment();
        this.#renderButton(this.lastState || {});
      },
      onTake: (take) => {
        this.#stopPlayback();
        this.attachment = take;
        this.#renderAttachment();
        this.setStatus("", "");
      },
      onError: (message) => this.setStatus(message, "err"),
    });
    /** Id and stats of the post last drawn, so stats that went up since can be highlighted. */
    this.lastDrawn = null;
    this.coinImageKey = null;
    this.coinImageQueue = [];
  }

  async mount() {
    const host = document.createElement("div");
    host.id = OVERLAY_HOST_ID;
    const shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    try {
      style.textContent = await (await fetch(chrome.runtime.getURL("src/content/overlay.css"))).text();
    } catch {
      style.textContent = "";
    }
    shadow.appendChild(style);

    const wrap = document.createElement("div");
    wrap.innerHTML = panelHtml();
    shadow.appendChild(wrap);
    document.documentElement.appendChild(host);

    const q = (sel) => shadow.querySelector(sel);
    this.ui = {
      host,
      dialog: q("dialog"),
      destButtons: [...shadow.querySelectorAll("[data-dest-btn]")],
      auth: q("[data-auth]"),
      close: q("[data-close]"),
      img: q("[data-img]"),
      symbol: q("[data-symbol]"),
      mcap: q("[data-mcap]"),
      ca: q("[data-ca]"),
      copy: q("[data-copy]"),
      existing: q("[data-existing]"),
      existingHead: q("[data-existing-head]"),
      existingBody: q("[data-existing-body]"),
      more: q("[data-more]"),
      views: q("[data-views]"),
      viewButtons: [...shadow.querySelectorAll("[data-view-btn]")],
      stats: q("[data-stats]"),
      live: q("[data-live]"),
      stat: {
        likes: q('[data-stat="likes"] em'),
        views: q('[data-stat="views"] em'),
        reposts: q('[data-stat="reposts"] em'),
        quotes: q('[data-stat="quotes"] em'),
        replies: q('[data-stat="replies"] em'),
      },
      msg: q("[data-msg]"),
      msgLabel: q("[data-msg-label]"),
      attach: q("[data-attach]"),
      attachImg: q("[data-attach-img]"),
      attachName: q("[data-attach-name]"),
      attachRemove: q("[data-attach-remove]"),
      attachPlay: q("[data-attach-play]"),
      attachBtn: q("[data-attach-btn]"),
      micBtn: q("[data-mic-btn]"),
      file: q("[data-file]"),
      emojis: q("[data-emojis]"),
      count: q("[data-count]"),
      callout: q("[data-callout]"),
      status: q("[data-status]"),
      manual: q("[data-manual]"),
      useManual: q("[data-use-manual]"),
      diagnose: q("[data-diagnose]"),
      diag: q("[data-diag]"),
    };

    this.#bind();
    await this.#restorePrefs();
  }

  isOpen() {
    return !!this.ui?.dialog.open;
  }

  /** Opens over the page with Axiom's current colors. Closing keeps the draft. */
  open(theme) {
    if (!this.ui || this.isOpen()) return;
    for (const [name, value] of Object.entries(theme)) this.ui.host.style.setProperty(name, value);
    this.ui.dialog.showModal();
    this.#syncMore();
    this.#center();
    this.focusMessage();
  }

  /**
   * Centers once, on open and on window resize, then the top edge stays put. Centering in
   * CSS would move the text box and buttons every time the content changed height.
   */
  #center() {
    const { dialog } = this.ui;
    dialog.style.removeProperty("--top");
    const top = (window.innerHeight - dialog.offsetHeight) / 2;
    dialog.style.setProperty("--top", `${Math.max(16, Math.round(top))}px`);
  }

  getMessage() {
    return this.ui?.msg.value.trim() || "";
  }

  getDest() {
    return this.dest;
  }

  isRecording() {
    return this.recorder.isActive();
  }

  #updateCount() {
    const length = this.ui.msg.value.trim().length;
    const limit = TEXT_LIMIT[this.dest];
    this.ui.count.textContent = `${length}/${limit}`;
    this.ui.count.classList.toggle("over", length > limit);
  }

  #setDest(dest, save) {
    this.dest = dest === "fomo" ? "fomo" : "pump";
    const fomo = this.dest === "fomo";
    const { ui } = this;
    for (const button of ui.destButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.destBtn === this.dest));
    }
    this.#updateCount();
    // fomo doesn't take images or voice notes, and the hidden-callout check is pump-only.
    // An attachment stays put while you look at fomo, and is there when you switch back.
    ui.attachBtn.hidden = fomo;
    ui.micBtn.hidden = fomo;
    if (fomo) this.#endAudio();
    this.#renderAttachment();
    ui.diagnose.hidden = fomo;
    // On fomo it's a thesis, not a callout. The saved choice can load after the first
    // render, so redraw the labels here instead of waiting for the next one.
    ui.msgLabel.textContent = fomo ? "Thesis" : "Callout";
    ui.dialog.dataset.dest = this.dest;
    const state = this.lastState || {};
    this.#renderExisting(state);
    this.#renderButton(state);
    if (save) {
      chrome.storage.local.set({ calloutDest: this.dest });
      this.onDestChange?.(this.dest);
    }
  }

  getAttachment() {
    if (!this.attachment) return null;
    const { kind, name, type, dataUrl } = this.attachment;
    return { kind, name, type, dataUrl };
  }

  clearComposer() {
    if (!this.ui) return;
    this.ui.msg.value = "";
    this.#updateCount();
    this.setAttachment(null);
  }

  clearManual() {
    if (this.ui) this.ui.manual.value = "";
  }

  focusMessage() {
    this.ui?.msg.focus();
  }

  setLive(on) {
    this.ui?.live.classList.toggle("on", !!on);
  }

  setDiagnosis(text) {
    if (!this.ui) return;
    this.ui.diag.hidden = false;
    this.ui.diag.textContent = text;
  }

  setStatus(text, kind, detail) {
    if (!this.ui) return;
    this.ui.status.className = `apc-status ${kind || ""}`.trim();
    this.ui.status.textContent = text || "";
    if (detail) {
      const pre = document.createElement("pre");
      pre.textContent = typeof detail === "string" ? detail : JSON.stringify(detail, null, 2);
      this.ui.status.appendChild(pre);
    }
  }

  /** `res` is null until that site has answered. */
  renderAuth(res, dest = "pump") {
    if (!this.ui) return;
    if (!res) {
      this.ui.auth.className = "apc-auth";
      this.ui.auth.textContent = "Checking...";
      this.ui.auth.title = "";
      return;
    }
    const site = dest === "fomo" ? "fomo.family" : "pump.fun";
    if (res.ok && res.loggedIn) {
      this.ui.auth.className = "apc-auth ok";
      this.ui.auth.textContent = res.user.username ? `@${res.user.username}` : "Signed in";
      this.ui.auth.title = `Signed in to ${site}${res.user.username ? ` as @${res.user.username}` : ""} (${res.via})`;
      return;
    }
    this.ui.auth.className = "apc-auth bad";
    this.ui.auth.replaceChildren();
    const a = document.createElement("a");
    a.href = `https://${site}/`;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = `Sign in to ${dest === "fomo" ? "fomo" : "pump.fun"}`;
    this.ui.auth.appendChild(a);
    this.ui.auth.title = res.error || `${site} returned ${res.status}`;
  }

  render(state) {
    if (!this.ui) return;
    this.lastState = state;
    this.#renderCoin(state);
    this.#renderExisting(state);
    this.#renderButton(state);
  }

  #renderStats(post) {
    this.ui.stats.hidden = !post;
    if (!post) return;
    const prev = this.lastDrawn?.id === post.id ? this.lastDrawn.stats : {};
    for (const [key, el] of Object.entries(this.ui.stat)) {
      const value = post.stats[key];
      el.parentElement.hidden = value === undefined;
      el.textContent = fmtStat(value);
      el.parentElement.classList.toggle("up", value > prev[key]);
    }
    this.lastDrawn = { id: post.id, stats: post.stats };
  }

  #stopPlayback() {
    this.stopPlaying?.();
    this.stopPlaying = null;
  }

  /** Stops the mic and any playback. What was recorded so far is kept. */
  #endAudio() {
    this.recorder.stop();
    this.#stopPlayback();
  }

  #renderAttachment() {
    const { ui, attachment, recordingMs } = this;
    const recording = recordingMs !== null;
    const voice = recording || attachment?.kind === "voice";
    ui.attach.hidden = this.dest === "fomo" || !(recording || attachment);
    ui.attach.classList.toggle("recording", recording);
    ui.micBtn.setAttribute("aria-pressed", String(recording));
    ui.attachImg.hidden = voice;
    ui.attachPlay.hidden = !voice;
    ui.attachPlay.textContent = recording || this.stopPlaying ? "Stop" : "Play";
    if (recording) {
      ui.attachName.textContent = `Recording ${fmtClock(recordingMs)} / ${fmtClock(MAX_VOICE_MS)}`;
    } else if (voice) {
      ui.attachName.textContent = `Voice note \u00b7 ${fmtClock(attachment.audio.duration * 1000)}`;
    } else if (attachment) {
      ui.attachImg.src = attachment.dataUrl;
      ui.attachName.textContent = `${attachment.name} \u00b7 ${fmtBytes(attachment.size)}`;
    } else {
      ui.attachImg.removeAttribute("src");
    }
  }

  #togglePlay() {
    if (this.recorder.isActive()) {
      this.recorder.stop();
      return;
    }
    if (this.stopPlaying) {
      this.#stopPlayback();
    } else {
      const stop = playTake(this.attachment.audio, () => {
        if (this.stopPlaying === stop) this.stopPlaying = null;
        this.#renderAttachment();
      });
      this.stopPlaying = stop;
    }
    this.#renderAttachment();
  }

  /** Attaches an image file, or clears the attachment and any recording when given null. */
  async setAttachment(file) {
    if (!this.ui) return;
    if (file && this.dest === "fomo") {
      this.setStatus("fomo doesn't take images yet. Switch to pump.fun to attach one.", "err");
      return;
    }
    if (!file) {
      this.recorder.stop({ keep: false });
      this.#stopPlayback();
      this.attachment = null;
      this.#renderAttachment();
      return;
    }
    if (this.recorder.isActive()) {
      this.setStatus("Stop the recording first.", "err");
      return;
    }
    if (!file.type.startsWith("image/")) {
      this.setStatus("Only image files can be attached.", "err");
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      this.setStatus(`Image is ${fmtBytes(file.size)}; keep it under ${fmtBytes(MAX_IMAGE_BYTES)}.`, "err");
      return;
    }
    try {
      const dataUrl = await readDataUrl(file);
      this.#stopPlayback();
      this.attachment = { kind: "image", name: file.name || "image.png", type: file.type, size: file.size, dataUrl };
      this.#renderAttachment();
      this.setStatus("", "");
    } catch {
      this.setStatus("Could not read that image.", "err");
    }
  }

  /**
   * Stored image links can sit on public IPFS gateways that answer an <img> with a
   * Cloudflare challenge. The pump.fun host avoids that, but it serves a generic
   * placeholder for unknown addresses instead of an error, so it only leads for pump mints.
   */
  #showCoinImage(mint, stored) {
    const key = `${mint}|${stored}`;
    if (key === this.coinImageKey) return;
    this.coinImageKey = key;
    const hosted = `${PUMP_COIN_IMAGE}/${mint}?variant=86x86`;
    this.coinImageQueue = (mint.endsWith("pump") ? [hosted, stored] : [stored, hosted]).filter(Boolean);
    this.ui.img.style.visibility = "";
    this.ui.img.src = this.coinImageQueue.shift();
  }

  #renderCoin(state) {
    const { ui } = this;
    if (state.coin) {
      this.#showCoinImage(state.mint, state.coin.image || "");
      const label = state.coin.symbol || state.coin.name || "Coin";
      ui.symbol.replaceChildren(label);
      const small = document.createElement("small");
      const extraName = state.coin.name && state.coin.name !== label ? state.coin.name : "";
      small.textContent = extraName;
      ui.symbol.appendChild(small);
      ui.mcap.textContent = fmtUsd(state.coin.marketCapUsd);
      ui.mcap.parentElement.hidden = !ui.mcap.textContent;
      ui.ca.textContent = shortAddr(state.mint);
      ui.copy.hidden = false;
      ui.copy.dataset.mint = state.mint || "";
      return;
    }
    this.coinImageKey = null;
    this.coinImageQueue = [];
    ui.img.src = "";
    ui.mcap.parentElement.hidden = true;
    ui.symbol.textContent = state.contextLost
      ? "Refresh this page"
      : state.pair
        ? state.detectFailed
          ? "Paste the CA below"
          : "Detecting coin..."
        : "Open a coin page";
    ui.ca.textContent = state.pair ? shortAddr(state.pair) : "";
    ui.copy.hidden = true;
    delete ui.copy.dataset.mint;
  }

  #renderExisting(state) {
    const { ui } = this;
    const fomo = this.dest === "fomo";
    const existing = fomo ? state.fomoExisting : state.existing;
    const post = existing && (existing[this.view] || existing.latest || existing.first);
    // Pump's eligibility doesn't apply on fomo.
    const blocked = !fomo && !post && state.ineligible;
    let body = "";
    if (post) body = post.text || "(no text)";
    else if (blocked) body = `Not eligible to call this coin out (${state.ineligible}).`;
    ui.existing.hidden = !body;
    ui.existingHead.parentElement.hidden = !post;
    if (post) ui.existingHead.textContent = headline(existing, post, this.dest);
    ui.views.hidden = !(existing?.first && existing.latest);
    for (const button of ui.viewButtons) {
      button.setAttribute("aria-pressed", String(button.dataset.viewBtn === this.view));
    }
    if (ui.existingBody.textContent !== body) {
      ui.existingBody.textContent = body;
      ui.existingBody.classList.remove("expanded");
    }
    this.#syncMore();
    if (post) ui.msg.placeholder = `Post an update to your ${fomo ? "thesis" : "callout"}...`;
    else ui.msg.placeholder = fomo ? "Why are you in this?" : "Why are you calling this out?";
    this.#renderStats(post);
  }

  /** "Show more" only when the post is cut off. Needs layout, so it reruns when the overlay opens. */
  #syncMore() {
    const { existingBody, more } = this.ui;
    const expanded = existingBody.classList.contains("expanded");
    more.hidden = !expanded && existingBody.scrollHeight <= existingBody.clientHeight;
    more.textContent = expanded ? "Show less" : "Show more";
  }

  #renderButton(state) {
    const { ui } = this;
    ui.micBtn.disabled = !!state.busy;
    if (this.dest === "fomo") {
      ui.callout.textContent = state.busy ? "Posting..." : state.fomoExisting ? "Update thesis" : "Post thesis";
      ui.callout.disabled = state.busy || !state.mint;
      return;
    }
    ui.callout.textContent = state.busy ? "Posting..." : state.existing ? "Update callout" : "Call out";
    ui.callout.disabled = state.busy || !state.mint || !!state.ineligible || this.recordingMs !== null;
  }

  #bind() {
    const { ui } = this;

    // Axiom sees keys typed in here as coming from a plain element, so its hotkeys would fire.
    for (const type of ["keydown", "keyup", "keypress", "paste"]) {
      ui.dialog.addEventListener(type, (e) => e.stopPropagation());
    }
    ui.close.addEventListener("click", () => ui.dialog.close());
    // The mic never stays on behind a closed overlay.
    ui.dialog.addEventListener("close", () => this.#endAudio());
    window.addEventListener("resize", () => {
      if (this.isOpen()) this.#center();
    });
    for (const button of ui.viewButtons) {
      button.addEventListener("click", () => {
        this.view = button.dataset.viewBtn;
        chrome.storage.local.set({ postView: this.view });
        this.#renderExisting(this.lastState);
      });
    }
    ui.more.addEventListener("click", () => {
      ui.existingBody.classList.toggle("expanded");
      this.#syncMore();
    });
    // The dialog itself is only hit outside its content. Checking the press too means
    // selecting text and letting go over the backdrop doesn't close it.
    let pressedBackdrop = false;
    ui.dialog.addEventListener("pointerdown", (e) => {
      pressedBackdrop = e.target === ui.dialog;
    });
    ui.dialog.addEventListener("click", (e) => {
      if (pressedBackdrop && e.target === ui.dialog) ui.dialog.close();
    });

    ui.diagnose.addEventListener("click", () => this.onDiagnose());
    for (const button of ui.destButtons) {
      button.addEventListener("click", () => {
        if (button.dataset.destBtn !== this.dest) this.#setDest(button.dataset.destBtn, true);
      });
    }
    ui.msg.addEventListener("input", () => this.#updateCount());
    ui.msg.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") this.onSubmit();
    });
    ui.msg.addEventListener("paste", (e) => {
      const items = e.clipboardData?.items || [];
      for (const item of items) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          e.preventDefault();
          this.setAttachment(item.getAsFile());
          return;
        }
      }
    });

    ui.dialog.addEventListener("dragover", (e) => {
      if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) {
        e.preventDefault();
        ui.dialog.classList.add("dragging");
      }
    });
    ui.dialog.addEventListener("dragleave", () => ui.dialog.classList.remove("dragging"));
    ui.dialog.addEventListener("drop", (e) => {
      ui.dialog.classList.remove("dragging");
      const file = e.dataTransfer?.files?.[0];
      if (file?.type.startsWith("image/")) {
        e.preventDefault();
        e.stopPropagation();
        this.setAttachment(file);
      }
    });

    ui.attachBtn.addEventListener("click", () => ui.file.click());
    ui.file.addEventListener("change", () => {
      if (ui.file.files?.[0]) this.setAttachment(ui.file.files[0]);
      ui.file.value = "";
    });
    ui.attachRemove.addEventListener("click", () => {
      // While recording, this only drops the recording, not what was attached before it.
      if (this.recorder.isActive()) this.recorder.stop({ keep: false });
      else this.setAttachment(null);
    });
    ui.attachPlay.addEventListener("click", () => this.#togglePlay());
    ui.micBtn.addEventListener("click", () => {
      if (this.recorder.isActive()) {
        this.recorder.stop();
        return;
      }
      this.#stopPlayback();
      this.setStatus("", "");
      this.recorder.start();
    });
    ui.emojis.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-emoji]");
      if (btn) this.#insertAtCursor(btn.dataset.emoji);
    });
    ui.manual.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.onManualMint(ui.manual.value.trim());
    });
    ui.callout.addEventListener("click", () => this.onSubmit());
    ui.useManual.addEventListener("click", () => this.onManualMint(ui.manual.value.trim()));
    ui.img.addEventListener("error", () => {
      const next = this.coinImageQueue.shift();
      if (next) ui.img.src = next;
      else ui.img.style.visibility = "hidden";
    });
    ui.copy.addEventListener("click", () => {
      const mint = ui.copy.dataset.mint;
      if (mint) navigator.clipboard.writeText(mint).catch(() => {});
    });
  }

  #insertAtCursor(text) {
    const el = this.ui.msg;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    const next = el.value.slice(0, start) + text + el.value.slice(end);
    el.value = next;
    const pos = start + text.length;
    el.setSelectionRange(pos, pos);
    el.focus();
    this.#updateCount();
  }

  async #restorePrefs() {
    const prefs = await chrome.storage.local.get(["defaultMessage", "calloutDest", "postView"]);
    if (prefs.postView) this.view = prefs.postView;
    this.#setDest(prefs.calloutDest, false);
    if (prefs.defaultMessage) chrome.storage.local.set({ defaultMessage: "" });
  }
}

function headline({ latest, updateCount }, post, dest) {
  const noun = post === latest ? "update" : dest === "fomo" ? "thesis" : "callout";
  const updates = updateCount ? ` \u00b7 ${updateCount} update${updateCount === 1 ? "" : "s"}` : "";
  return `Your ${noun} ${timeAgo(post.createdAt)}${updates}`;
}

const CLOSE_ICON =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>';

const MIC_ICON =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><rect x="5.75" y="1.75" width="4.5" height="7.5" rx="2.25"/><path d="M3.25 7.5a4.75 4.75 0 0 0 9.5 0M8 12.25v2"/></svg>';

/** Drawn in this order on both sites. A site that doesn't count one leaves it out. */
const STATS = {
  likes: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13.5S2 10 2 5.9A3.1 3.1 0 0 1 8 4.6a3.1 3.1 0 0 1 6 1.3C14 10 8 13.5 8 13.5Z"/></svg>',
  views: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z"/><circle cx="8" cy="8" r="2"/></svg>',
  reposts: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m11 1.5 2.5 2.5L11 6.5M13.5 4H5a2.5 2.5 0 0 0-2.5 2.5v1M5 14.5 2.5 12 5 9.5M2.5 12H11a2.5 2.5 0 0 0 2.5-2.5v-1"/></svg>',
  quotes: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 4C4 4.6 2.5 6.3 2.5 9v2.5h4V8h-4M13.5 4C11 4.6 9.5 6.3 9.5 9v2.5h4V8h-4"/></svg>',
  replies: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 7.5c0 2.9-2.7 5-6 5-.8 0-1.6-.1-2.3-.4L2.5 13.5l.9-2.7A4.7 4.7 0 0 1 2 7.5c0-2.9 2.7-5 6-5s6 2.1 6 5Z"/></svg>',
};

function panelHtml() {
  const stats = Object.entries(STATS)
    .map(([key, icon]) => `<span data-stat="${key}">${icon}<em>0</em> ${key}</span>`)
    .join("");
  const emojis = QUICK_EMOJIS.map(
    (e) => `<button type="button" class="apc-emoji" data-emoji="${e.char}" title=":${e.label}:">${e.char}</button>`,
  ).join("");
  return `
      <dialog aria-label="Post a callout">
        <div class="apc-modal">
          <header class="apc-header">
            <div class="apc-dest" role="group" aria-label="Post to">
              <button type="button" data-dest-btn="pump" aria-pressed="true" title="Post a pump.fun callout"><img src="${chrome.runtime.getURL("icons/pump.webp")}" alt="">pump.fun</button>
              <button type="button" data-dest-btn="fomo" aria-pressed="false" title="Post a fomo thesis"><img src="${chrome.runtime.getURL("icons/fomo.webp")}" alt="">fomo</button>
            </div>
            <span class="apc-auth" data-auth>Checking...</span>
            <button type="button" class="apc-icon" data-close aria-label="Close" title="Close (Esc)">${CLOSE_ICON}</button>
          </header>
          <div class="apc-body">
            <div class="apc-coin">
              <img data-img src="" alt="">
              <div class="apc-coin-meta">
                <div class="apc-symbol" data-symbol>Detecting coin...</div>
                <div class="apc-ca"><span data-ca></span><button type="button" data-copy hidden>Copy</button></div>
              </div>
              <div class="apc-mcap" hidden><span>MC</span><strong data-mcap></strong></div>
            </div>
            <div class="apc-field-head">
              <label for="apc-msg" data-msg-label>Callout</label>
              <span class="apc-count" data-count></span>
            </div>
            <div class="apc-composer">
              <textarea id="apc-msg" data-msg placeholder="Why are you calling this out?"></textarea>
              <div class="apc-attach" data-attach hidden>
                <img data-attach-img alt="">
                <button type="button" class="apc-secondary" data-attach-play hidden>Play</button>
                <span class="apc-attach-name" data-attach-name></span>
                <button type="button" class="apc-icon" data-attach-remove aria-label="Remove attachment" title="Remove">${CLOSE_ICON}</button>
              </div>
              <div class="apc-tools" data-emojis>
                ${emojis}
                <button type="button" class="apc-mic" data-mic-btn aria-pressed="false" aria-label="Record a voice note" title="Record a voice note">${MIC_ICON}</button>
                <button type="button" class="apc-attach-btn" data-attach-btn title="Attach an image (or paste / drop one)">+ Image</button>
              </div>
              <input type="file" accept="image/*" data-file hidden>
            </div>
            <button type="button" class="apc-primary" data-callout title="Ctrl + Enter" disabled>Call out</button>
            <div class="apc-status" data-status role="status"></div>
            <div class="apc-existing" data-existing hidden>
              <div class="apc-existing-top">
                <span class="apc-existing-head" data-existing-head></span>
                <div class="apc-views" data-views role="group" aria-label="Which post to show" hidden>
                  <button type="button" data-view-btn="first" aria-pressed="false">First</button>
                  <button type="button" data-view-btn="latest" aria-pressed="true">Latest</button>
                </div>
              </div>
              <div class="apc-existing-body" data-existing-body></div>
              <button type="button" class="apc-more" data-more hidden>Show more</button>
              <div class="apc-stats" data-stats hidden>
                ${stats}
                <span class="apc-live" data-live title="Updates while this is open">Live</span>
              </div>
            </div>
            <details class="apc-manual">
              <summary>Wrong coin? Paste the CA</summary>
              <div class="apc-row">
                <input data-manual placeholder="Mint address" aria-label="Mint address" spellcheck="false">
                <button type="button" class="apc-secondary" data-use-manual>Use</button>
              </div>
              <button type="button" class="apc-secondary" data-diagnose title="Ask which wallet is credited for this coin">Why is my callout hidden?</button>
              <pre class="apc-diag" data-diag hidden></pre>
            </details>
          </div>
        </div>
      </dialog>`;
}
