/**
 * Posting a thesis on fomo.family. fomo attaches a thesis to the user's trade on a
 * coin, so this looks up that trade first. Routes match the fomo.family web client.
 */
import { BASE58_FULL, FOMO_API, FOMO_SOLANA_NETWORK } from "../shared/constants.js";
import { finiteNumber } from "../shared/format.js";
import { fomoCall } from "./transport.js";

const HEADERS = { "content-type": "application/json", "x-supported-chains": String(FOMO_SOLANA_NETWORK) };

const ERRORS = {
  ERR_TRADE_COMMENT_NOT_APPROPRIATE: "fomo's moderation turned that thesis down. Reword it and try again.",
  ERR_USER_CONTENT_NOT_APPROPRIATE: "fomo's moderation turned that thesis down. Reword it and try again.",
  ERR_TRADE_COMMENT_RATE_LIMITED: "fomo says you're posting too fast. Wait a bit, then retry.",
  ERR_TRADE_CLOSED_TOO_LONG_AGO: "You sold this more than 3 hours ago, so fomo won't take a thesis on it.",
};

/** fomo wraps every reply as { success, statusCode, responseObject, errorCode, message }. */
async function fomoApi(path, init, opts) {
  const res = await fomoCall(`${FOMO_API}${path}`, { ...init, headers: { ...HEADERS, ...(init.headers || {}) } }, opts);
  const body = res.data && typeof res.data === "object" ? res.data : null;
  return {
    ok: res.ok && body?.success !== false,
    status: body?.statusCode ?? res.status,
    via: res.via,
    body,
    errorCode: body?.errorCode || null,
    error: body?.message || res.error || null,
  };
}

export async function fomoAuth({ createTab = false } = {}) {
  const res = await fomoApi("/v2/users/current", { method: "GET" }, { createTab });
  const user = res.body?.responseObject;
  if (!res.ok || !user?.id) {
    return { ok: true, loggedIn: false, status: res.status, via: res.via, error: res.error };
  }
  return {
    ok: true,
    loggedIn: true,
    via: res.via,
    user: { id: user.id, username: user.userHandle || user.displayName || "" },
  };
}

function firstTradeId(items) {
  return (items || []).find((item) => item?.trade?.id)?.trade.id || null;
}

/** Your trade on this coin: an open one first, otherwise the most recent closed one. */
async function findTrade(userId, mint, createTab) {
  const query = new URLSearchParams({
    userId,
    orderBy: "closedAt",
    tokenAddress: mint,
    networkId: String(FOMO_SOLANA_NETWORK),
  });
  const res = await fomoApi(`/trades?${query}`, { method: "GET" }, { createTab });
  if (!res.ok) return { ok: false, status: res.status, body: res.body };
  const list = res.body?.responseObject || {};
  return { ok: true, tradeId: firstTradeId(list.activeTrades) || firstTradeId(list.closedTrades) };
}

/** Likes and views by thesis id, the way fomo's own feed refreshes them. */
async function thesisCounts(ids) {
  const res = await fomoApi("/engagement/thesisViewCounts", {
    method: "POST",
    body: JSON.stringify({ theses: ids.map((id) => ({ type: "thesis", id })) }),
  });
  const counts = res.body?.responseObject?.counts;
  if (!res.ok || !Array.isArray(counts)) return {};
  return Object.fromEntries(
    counts
      .filter((c) => c?.id)
      .map((c) => [c.id, { likes: finiteNumber(c.likeCount), views: finiteNumber(c.viewCount) }]),
  );
}

const MAX_REPOST_PAGES = 5;

/** fomo lists reposts and quotes together. Empty if the list fails or is too long to count. */
async function repostCounts(id) {
  let reposts = 0;
  let quotes = 0;
  let query = "";
  for (let page = 0; page < MAX_REPOST_PAGES; page++) {
    const res = await fomoApi(`/trades/comment/${encodeURIComponent(id)}/reposts${query}`, { method: "GET" });
    const { reposts: list, nextCursor } = res.body?.responseObject || {};
    if (!res.ok || !Array.isArray(list)) return {};
    for (const item of list) {
      if (item?.quote) quotes++;
      else reposts++;
    }
    if (!nextCursor) return { reposts, quotes };
    query = `?cursor=${encodeURIComponent(nextCursor)}`;
  }
  return {};
}

/** Stats by thesis id. Reposts and quotes cost a request per thesis, so they're optional. */
async function thesisStats(ids, { reposts }) {
  const [counts, ...lists] = await Promise.all([thesisCounts(ids), ...(reposts ? ids.map(repostCounts) : [])]);
  return Object.fromEntries(ids.map((id, i) => [id, { ...counts[id], ...lists[i] }]));
}

const MAX_THESIS_PAGES = 20;

/** Every thesis on a trade, newest first. `complete` is false if the oldest ones couldn't be reached. */
async function listTheses(tradeId, userId) {
  const theses = [];
  let query = "";
  for (let page = 0; page < MAX_THESIS_PAGES; page++) {
    const res = await fomoApi(`/trades/${encodeURIComponent(tradeId)}/comments${query}`, { method: "GET" });
    if (!res.ok) return { ok: page > 0, status: res.status, theses, complete: false };
    const { comments = [], hasNextPage } = res.body?.responseObject || {};
    // Every thesis on a trade is its owner's, so these are all yours.
    theses.push(...comments.filter((c) => c?.id && (!c.userId || c.userId === userId)));
    const last = comments.at(-1)?.id;
    if (!hasNextPage || !last) return { ok: true, theses, complete: true };
    query = `?lastCommentId=${encodeURIComponent(last)}`;
  }
  return { ok: true, theses, complete: false };
}

function thesisPost(comment, stats) {
  return {
    id: comment.id,
    text: comment.comment || "",
    createdAt: comment.createdAt || null,
    stats: {
      likes: finiteNumber(comment.numLikes),
      views: finiteNumber(comment.viewCount),
      reposts: comment.numReposts,
      ...stats[comment.id],
    },
  };
}

/** Your theses on this coin, in the shape described at summarizeCallout. Never opens a tab. */
export async function fomoThesisState(mint) {
  if (!BASE58_FULL.test(mint || "")) return { ok: false, error: "Invalid mint address" };
  const auth = await fomoAuth();
  if (!auth.loggedIn) return { ok: true, existing: null };
  const trade = await findTrade(auth.user.id, mint, false);
  if (!trade.ok) return { ok: false, status: trade.status };
  if (!trade.tradeId) return { ok: true, existing: null };

  const { ok, status, theses, complete } = await listTheses(trade.tradeId, auth.user.id);
  if (!ok) return { ok: false, status };
  if (!theses.length) return { ok: true, existing: null };
  const newest = theses[0];
  const oldest = complete ? theses.at(-1) : null;
  const latest = newest === oldest ? null : newest;
  const stats = await thesisStats([oldest, latest].filter(Boolean).map((c) => c.id), { reposts: true });
  return {
    ok: true,
    existing: {
      id: trade.tradeId,
      first: oldest && thesisPost(oldest, stats),
      latest: latest && thesisPost(latest, stats),
      updateCount: Number.isFinite(newest.olderThesis) ? newest.olderThesis : theses.length - 1,
    },
  };
}

/** Fresh stats by thesis id. */
export async function fomoThesisStats(ids, reposts) {
  return { ok: true, stats: await thesisStats(ids || [], { reposts }) };
}

export async function postFomoThesis(mint, content) {
  if (!BASE58_FULL.test(mint || "")) return { ok: false, error: "Invalid mint address" };
  const text = (content || "").trim();
  if (!text) return { ok: false, error: "Type your thesis first." };

  const auth = await fomoAuth({ createTab: true });
  if (!auth.loggedIn) {
    return { ok: false, status: auth.status || 401, error: "Sign in to fomo.family in this browser, then retry." };
  }

  const trade = await findTrade(auth.user.id, mint, true);
  if (!trade.ok) {
    return { ok: false, status: trade.status, error: `Couldn't load your fomo trades (${trade.status}).`, data: trade.body };
  }
  // fomo takes a thesis on an open trade, or for 3 hours after selling.
  const { tradeId } = trade;
  if (!tradeId) {
    return { ok: false, error: "fomo doesn't show a trade on this coin for your wallet yet, so there's nothing to attach a thesis to." };
  }

  const res = await fomoApi(
    "/trades/comment",
    { method: "POST", body: JSON.stringify({ tradeId, comment: text, visibility: "public" }) },
    { createTab: true },
  );
  if (res.ok) return { ok: true, via: res.via };
  return {
    ok: false,
    status: res.status,
    error: ERRORS[res.errorCode] || `fomo returned ${res.status}${res.errorCode ? ` (${res.errorCode})` : ""}.`,
    data: res.body,
  };
}
