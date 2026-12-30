/**
 * The "Callout" button in Axiom's coin header, next to the megaphone.
 * Everything that depends on Axiom's own markup lives here.
 */
const MEGAPHONE = 'button[aria-label="Send Alert To Lobby"]';

/** Checks with no megaphone on the page before the button floats in the corner instead. */
const FLOAT_AFTER = 10;

export class Launcher {
  constructor(onOpen) {
    this.misses = 0;
    this.host = document.createElement("span");
    const shadow = this.host.attachShadow({ mode: "open" });
    shadow.innerHTML = launcherHtml();
    shadow.querySelector("button").addEventListener("click", onOpen);
  }

  /** Axiom redraws its header and drops the button with it. Cheap enough to call on every mutation. */
  restore(onCoinPage) {
    if (onCoinPage && !this.host.isConnected) this.#attach(findMegaphone());
  }

  /** Runs on a timer: also follows the megaphone between layouts, and floats if there isn't one. */
  place(onCoinPage) {
    if (!onCoinPage) {
      this.misses = 0;
      this.host.remove();
      return;
    }
    const megaphone = findMegaphone();
    this.misses = megaphone ? 0 : this.misses + 1;
    if (megaphone) this.#attach(megaphone);
    else if (this.misses >= FLOAT_AFTER) this.#float();
  }

  #attach(megaphone) {
    if (!megaphone) return;
    // The tooltip wrapper is the flex item; going inside it would put us in Axiom's tooltip.
    const item = megaphone.closest("[data-tooltip-trigger]") || megaphone;
    if (item.nextSibling === this.host) return;
    this.host.className = "";
    this.host.style.setProperty("--axiom-accent", getComputedStyle(megaphone).color);
    item.after(this.host);
  }

  #float() {
    if (this.host.parentElement === document.body) return;
    this.host.className = "floating";
    document.body.append(this.host);
  }
}

/** Axiom's accent, surface, and font as they are on the page now, so custom themes carry over. */
export function readAxiomTheme() {
  const theme = { "--axiom-font": getComputedStyle(document.body).fontFamily };
  const megaphone = findMegaphone();
  if (!megaphone) return theme;
  theme["--axiom-accent"] = getComputedStyle(megaphone).color;
  for (let el = megaphone.parentElement; el; el = el.parentElement) {
    const color = getComputedStyle(el).backgroundColor;
    if (/^rgb\(/.test(color)) {
      theme["--axiom-surface"] = color;
      break;
    }
  }
  return theme;
}

/** Axiom can render one header per breakpoint; only the visible one counts. */
function findMegaphone() {
  return [...document.querySelectorAll(MEGAPHONE)].find((el) => el.getClientRects().length) || null;
}

function launcherHtml() {
  return `
    <style>
      :host { display: inline-flex; flex-shrink: 0; }
      :host(.floating) { position: fixed; right: 16px; bottom: 48px; z-index: 2147483646; }
      button {
        --accent: rgb(from var(--axiom-accent, #526fff) r g b);
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 24px;
        padding: 0 8px 0 6px;
        border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
        border-radius: 999px;
        background: color-mix(in srgb, var(--accent) 12%, transparent);
        color: var(--accent);
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
        transition: background 150ms ease-in-out;
      }
      button:hover { background: color-mix(in srgb, var(--accent) 22%, transparent); }
      button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
      :host(.floating) button {
        height: 32px;
        padding: 0 12px 0 10px;
        background: color-mix(in srgb, var(--accent) 18%, #101114);
      }
    </style>
    <button type="button" aria-haspopup="dialog" title="Post a callout or thesis on this coin">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M2.5 3.5h11v8H8l-3 2.5v-2.5H2.5z"/><path d="M8 9.3V5.8M6.4 7.2 8 5.6l1.6 1.6"/>
      </svg>
      Callout
    </button>`;
}
