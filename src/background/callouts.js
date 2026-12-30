/** Auth, eligibility, create, and update (author reply) against pump.fun. */
import { API, BASE58_FULL, DEFAULT_TEMPLATE } from "../shared/constants.js";
import { finiteNumber } from "../shared/format.js";
import { fill, request } from "../shared/http.js";
import { buildCalloutRequest } from "../shared/template.js";
import { pumpCall } from "./transport.js";

export async function authStatus() {
  const res = await pumpCall(API.me, { method: "GET" });
  if (!res.ok) {
    return { ok: true, loggedIn: false, status: res.status, via: res.via, error: res.error || null };
  }
  const u = res.data || {};
  return {
    ok: true,
    loggedIn: true,
    via: res.via,
    user: {
      username: u.username || u.name || "",
      address: u.address || u.wallet || "",
      image: u.profile_image || u.image || "",
    },
  };
}

/** authStatus plus the username, which pump.fun's sign-in reply can leave out. */
export async function accountStatus() {
  const auth = await authStatus();
  if (!auth.loggedIn || auth.user.username || !auth.user.address) return auth;
  const profile = await request(fill(API.user, { address: auth.user.address }), { method: "GET" });
  return { ...auth, user: { ...auth.user, username: profile.data?.username || "" } };
}

/**
 * Your posts on one coin, the same shape for pump.fun and fomo:
 *   { id, first, latest, updateCount }, each post { id, text, createdAt, stats }.
 * `latest` is null until there's an update. Stats a site doesn't count are left out.
 */
export function summarizeCallout(raw) {
  const c = raw?.callout ? raw.callout : raw;
  if (!c?.calloutId) return null;
  return {
    id: c.calloutId,
    first: {
      id: c.calloutId,
      text: postText(c.thesis, c.mediaTranscript),
      createdAt: c.createdAt || null,
      stats: {
        likes: finiteNumber(c.likes ?? c.likeCount),
        views: finiteNumber(c.viewCount),
        replies: finiteNumber(c.replyCount),
        reposts: finiteNumber(c.repostCount),
        quotes: finiteNumber(c.quoteCount),
      },
    },
    latest: null,
    updateCount: 0,
  };
}

/** A voice note can be posted with no text, so show what pump.fun heard instead. */
function postText(text, transcript) {
  return text || (transcript ? `Voice note: ${transcript}` : "");
}

/** Updates are the author's own replies, newest first. The callout's updateCount stays 0, so count them here. */
async function loadUpdates(calloutId) {
  const res = await request(`${fill(API.replies, { calloutId })}?limit=200&filter=AUTHOR_ONLY`, { method: "GET" });
  // Leave the fields out rather than claim there are no updates; the caller keeps what it had.
  if (!res.ok || !Array.isArray(res.data?.replies)) return {};
  const updates = res.data.replies.filter((r) => r?.id && !r.tombstone && !r.parentMessageId);
  const newest = updates[0];
  return {
    updateCount: updates.length,
    latest: newest
      ? {
          id: newest.id,
          text: postText(newest.content, newest.mediaTranscript),
          createdAt: newest.createdAt || null,
          stats: {
            likes: finiteNumber(newest.likeCount),
            views: finiteNumber(newest.viewCount),
            replies: finiteNumber(newest.threadReplyCount ?? newest.directReplyCount),
            reposts: finiteNumber(newest.repostCount),
          },
        }
      : null,
  };
}

export async function getCallout(calloutId) {
  if (!calloutId) return { ok: false, error: "Missing callout id" };
  const [res, updates] = await Promise.all([
    request(fill(API.callout, { calloutId }), { method: "GET" }),
    loadUpdates(calloutId),
  ]);
  if (!res.ok) return { ok: false, status: res.status, error: res.error || null };
  const callout = summarizeCallout(res.data);
  if (!callout) return { ok: false, error: "No callout in response" };
  return { ok: true, existing: { id: callout.id, first: callout.first, ...updates } };
}

export async function calloutState(mint) {
  if (!BASE58_FULL.test(mint || "")) return { ok: false, error: "Invalid mint address" };
  const res = await pumpCall(fill(API.eligibility, { mint }), { method: "GET" });
  if (!res.ok) return { ok: false, status: res.status, error: res.error || null, data: res.data };
  const d = res.data || {};
  if (d.eligible === false) {
    const type = d.reason?.type || "INELIGIBLE";
    let existing = type === "EXISTING_CALLOUT" ? summarizeCallout(d.reason.existingCallout) : null;
    if (existing) {
      const live = await getCallout(existing.id);
      if (live.ok) existing = { ...existing, ...live.existing };
    }
    return { ok: true, eligible: false, reasonType: type, existing };
  }
  return { ok: true, eligible: true, existing: null };
}

async function findOwnCallout(mint) {
  const auth = await authStatus();
  const userId = auth.loggedIn && auth.user ? auth.user.address : "";
  if (!userId) return null;
  const res = await pumpCall(fill(API.userMintCallout, { userId, mint }), { method: "GET" });
  return res.ok ? summarizeCallout(res.data) : null;
}

const VOICE_CHECK_GAP_MS = 2000;
const VOICE_CHECK_MAX_MS = 90_000;

/** Why pump.fun turned a recording down, by the code or reason in its answer. */
const VOICE_ERRORS = [
  [/VOICE_DISABLED/, "pump.fun has voice notes turned off right now. You can still post text."],
  [/voice_silent/, "pump.fun couldn't hear any speech in that recording."],
  [/voice_transcript_too_long/, "That voice note has too many words for pump.fun. Record a shorter one."],
  [/voice_transcription_failed/, "pump.fun couldn't transcribe that recording. Try posting again."],
  [/MEDIA_RATE_LIMITED/, "Too many uploads to pump.fun just now. Wait a bit, then post again."],
  [/UNSUPPORTED_VOICE/, "pump.fun didn't accept that recording."],
];

/**
 * Uploads a recording and waits for pump.fun to check and transcribe it. Like pump.fun's
 * own composer, it's only good to post once it is clean and has a transcript.
 */
async function uploadVoice({ name, type, dataUrl }) {
  const upload = await pumpCall(API.uploadVoice, {
    method: "POST",
    body: { __files: { audio: { name, type, dataUrl } } },
  });
  let media = upload.data;
  const deadline = Date.now() + VOICE_CHECK_MAX_MS;
  while (upload.ok && media?.status === "pending" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, VOICE_CHECK_GAP_MS));
    const check = await pumpCall(fill(API.media, { mediaId: media.mediaId }), { method: "GET" });
    if (check.ok) media = check.data;
  }
  if (upload.ok && media?.status === "clean" && media.transcript?.trim()) return { ok: true, mediaId: media.mediaId };
  return { ok: false, kind: "voice", error: voiceError(upload, media) };
}

function voiceError(upload, media) {
  if (upload.status === 401) return "Sign in to pump.fun in this browser, then post again.";
  if (upload.status === 413) return "That recording is too big for pump.fun. Record a shorter one.";
  const answer = JSON.stringify(media ?? "");
  const known = VOICE_ERRORS.find(([code]) => code.test(answer));
  if (known) return known[1];
  if (!upload.ok) return `Couldn't upload the voice note (${upload.status || upload.error}).`;
  if (media?.status === "pending") return "pump.fun is still checking that voice note. Post again in a minute.";
  if (media?.status === "clean") return "pump.fun couldn't hear any speech in that recording.";
  return "pump.fun turned that recording down.";
}

function withFile(fields, image) {
  const body = { __formData: fields };
  if (image?.dataUrl) {
    body.__files = { image: { name: image.name || "image", type: image.type || "", dataUrl: image.dataUrl } };
  }
  return body;
}

/** An update is the author posting a reply on their own callout. */
async function postUpdate(existing, content, { image, mediaId }) {
  const text = (content || "").trim();
  if (!text && !mediaId) {
    return {
      ok: false,
      kind: "update",
      existing,
      error: "You already called this coin out. Type a message to post an update.",
    };
  }
  const url = fill(API.replies, { calloutId: existing.id });
  const fields = { ...(text && { content: text }), ...(mediaId && { mediaId }) };
  let res;
  if (image) {
    res = await pumpCall(url, { method: "POST", body: withFile(fields, image) });
  } else {
    res = await pumpCall(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(fields),
    });
    if (res.status === 400 || res.status === 415) {
      res = await pumpCall(url, { method: "POST", body: withFile(fields, null) });
    }
  }
  return {
    ok: res.ok,
    kind: "update",
    status: res.status,
    data: res.data,
    error: res.error || null,
    via: res.via,
    existing,
  };
}

/** `attachment` is an image or a voice note: { kind, name, type, dataUrl }. */
export async function createCallout(mint, content, attachment) {
  if (!BASE58_FULL.test(mint || "")) return { ok: false, error: "Invalid mint address" };

  const state = await calloutState(mint);
  if (state.ok && state.eligible === false && !state.existing) {
    return {
      ok: false,
      kind: "create",
      status: 409,
      error: `Not eligible to call this coin out right now (${state.reasonType}).`,
    };
  }

  const image = attachment?.kind === "image" ? attachment : null;
  let mediaId = null;
  if (attachment?.kind === "voice") {
    const voice = await uploadVoice(attachment);
    if (!voice.ok) return voice;
    mediaId = voice.mediaId;
  }
  if (state.ok && state.existing) return postUpdate(state.existing, content, { image, mediaId });

  // Create. With an image the request is multipart: template fields plus an "image" part.
  const req = buildCalloutRequest(DEFAULT_TEMPLATE, { mint, content: content || "" });
  if (image) {
    let fields = {};
    try {
      fields = typeof req.init.body === "string" ? JSON.parse(req.init.body) : {};
    } catch {
      fields = { coinMint: mint, thesis: content || "" };
    }
    if (!(content || "").trim()) delete fields.thesis;
    req.init = { method: req.init.method, headers: {}, body: withFile(fields, image) };
  }
  if (mediaId) {
    const fields = { ...JSON.parse(req.init.body), mediaId };
    if (!(content || "").trim()) delete fields.thesis;
    req.init.body = JSON.stringify(fields);
  }
  let res = await pumpCall(req.url, req.init);

  if (image && res.status === 400 && req.init.body?.__formData && "version" in req.init.body.__formData) {
    const { version, ...rest } = req.init.body.__formData;
    res = await pumpCall(req.url, { ...req.init, body: withFile(rest, image) });
  }

  // Race / stale eligibility: the server says a callout already exists, so update it.
  if (res.status === 409 && /DUPLICATE_CALLOUT/i.test(JSON.stringify(res.data || ""))) {
    const existing = await findOwnCallout(mint);
    if (existing) return postUpdate(existing, content, { image, mediaId });
  }

  return {
    ok: res.ok,
    kind: "create",
    status: res.status,
    data: res.data,
    error: res.error || null,
    via: res.via,
    existing: res.ok ? summarizeCallout(res.data) : null,
    request: { method: req.init.method, url: req.url },
  };
}
