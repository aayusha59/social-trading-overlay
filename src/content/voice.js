/** Records and plays voice notes. Nothing leaves the page here; the service worker uploads on post. */
import { MAX_VOICE_MS } from "../shared/constants.js";

/** pump.fun takes AAC in an MP4 container and nothing else a browser records. */
const RECORD_TYPES = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4"];
const TICK_MS = 250;
/** Quieter than this all the way through means the mic is muted or the wrong one. */
const SILENT_PEAK = 0.01;

/**
 * One recording at a time.
 * - onChange(ms): recording for `ms`, or null once it has stopped
 * - onTake(take): { kind, name, type, dataUrl, audio }
 * - onError(message)
 */
export class VoiceRecorder {
  #run = null;

  constructor({ onChange, onTake, onError }) {
    this.onChange = onChange;
    this.onTake = onTake;
    this.onError = onError;
  }

  isActive() {
    return !!this.#run;
  }

  async start() {
    if (this.#run) return;
    const mimeType = RECORD_TYPES.find((type) => window.MediaRecorder?.isTypeSupported(type));
    if (!mimeType || !navigator.mediaDevices) {
      this.onError("This browser can't record the audio format pump.fun takes. Update Chrome and try again.");
      return;
    }
    const run = { keep: true, chunks: [] };
    this.#run = run;
    this.onChange(0);
    try {
      run.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      // Stopped while Chrome was still asking for permission.
      if (this.#run !== run) return releaseMic(run);
      run.recorder = new MediaRecorder(run.stream, { mimeType, audioBitsPerSecond: 64_000 });
      run.recorder.ondataavailable = (e) => run.chunks.push(e.data);
      // Also fires by itself if the mic is unplugged.
      run.recorder.onstop = () => this.#finish(run);
      run.recorder.start(TICK_MS);
      const startedAt = performance.now();
      run.timer = setInterval(() => {
        const ms = performance.now() - startedAt;
        if (ms >= MAX_VOICE_MS) this.stop();
        else this.onChange(ms);
      }, TICK_MS);
    } catch (err) {
      releaseMic(run);
      if (this.#run !== run) return;
      this.#run = null;
      this.onChange(null);
      this.onError(micError(err));
    }
  }

  /** Ends the recording. `keep: false` throws it away. */
  stop({ keep = true } = {}) {
    const run = this.#run;
    if (!run) return;
    run.keep = keep;
    if (run.recorder) {
      if (run.recorder.state !== "inactive") run.recorder.stop();
      return;
    }
    this.#run = null;
    this.onChange(null);
  }

  async #finish(run) {
    releaseMic(run);
    this.#run = null;
    this.onChange(null);
    if (!run.keep) return;
    try {
      const blob = new Blob(run.chunks, { type: "audio/mp4" });
      const audio = await new OfflineAudioContext(1, 1, 44_100).decodeAudioData(await blob.arrayBuffer());
      if (isSilent(audio)) {
        this.onError("That recording is silent. Check which microphone Chrome is using, then try again.");
        return;
      }
      this.onTake({ kind: "voice", name: "voice-note.m4a", type: "audio/mp4", dataUrl: await readDataUrl(blob), audio });
    } catch {
      this.onError("Couldn't use that recording. Try again.");
    }
  }
}

/** Plays from decoded samples, because Axiom's page policy can block audio links. Returns a stop function. */
export function playTake(audio, onEnd) {
  const context = new AudioContext();
  const source = context.createBufferSource();
  source.buffer = audio;
  source.connect(context.destination);
  source.onended = () => {
    context.close();
    onEnd();
  };
  source.start();
  return () => source.stop();
}

export function readDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function releaseMic(run) {
  clearInterval(run.timer);
  for (const track of run.stream?.getTracks() || []) track.stop();
}

function isSilent(audio) {
  return !audio.getChannelData(0).some((sample) => Math.abs(sample) > SILENT_PEAK);
}

function micError(err) {
  if (err?.name === "NotFoundError") return "No microphone found.";
  if (err?.name !== "NotAllowedError") return "Couldn't start the microphone. Another app may be using it.";
  // Chrome gives the same error whether you or the page said no; only this tells them apart.
  if (document.featurePolicy?.allowsFeature("microphone") === false) {
    return "Axiom's page doesn't allow the microphone, so voice notes can't be recorded here.";
  }
  return "Chrome blocked the microphone. Allow it for axiom.trade from the icon left of the address bar.";
}
