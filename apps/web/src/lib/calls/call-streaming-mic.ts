import {
  VOICE_STREAM_PATH,
  VOICE_STREAM_SAMPLE_RATE,
  VoiceStreamEventSchema,
} from "@rakazo/contracts";
import { deadlineSignal, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import workletUrl from "./call-pcm16-worklet.js?url&no-inline";
import { ensureVoiceConsent } from "./voice-consent.js";

const START_TIMEOUT_MS = 12_000;
const FRAME_BYTES = (VOICE_STREAM_SAMPLE_RATE / 50) * 2;
const MAX_QUEUED_FRAMES = 100;
const MAX_SOCKET_BYTES = MAX_QUEUED_FRAMES * FRAME_BYTES;
const MAX_EVENT_CHARS = 16_384;
const MAX_SEEN_TURNS = 128;
const MAX_PENDING_FINALS = 8;

type StreamingMicOptions = {
  callId: string;
  botId: string;
  spaceId: string | null;
  language?: string;
};

type StreamingMicHandlers = {
  partial(id: string, text: string): void;
  final(id: string, text: string): Promise<void>;
  fallback(): void;
  consentError(error: unknown): void;
};

function supported(): boolean {
  return (
    typeof AudioContext === "function" &&
    typeof AudioWorkletNode === "function" &&
    typeof WebSocket === "function" &&
    typeof navigator.mediaDevices?.getUserMedia === "function"
  );
}

/** Owns one mic and recognizer for a call, including the pauses between turns. */
export function createCallStreamingMic(
  options: StreamingMicOptions,
  handlers: StreamingMicHandlers,
) {
  let session: AbortController | null = null;
  let available = supported();
  let consentDenied = false;

  function pause() {
    const current = session;
    session = null;
    current?.abort();
  }

  function fallback() {
    pause();
    available = false;
    handlers.fallback();
  }

  async function start(signal: AbortSignal) {
    try {
      await ensureVoiceConsent(options.spaceId, undefined, signal, "stream_transcribe");
    } catch (error) {
      if (!signal.aborted) {
        pause();
        consentDenied = true;
        handlers.consentError(error);
      }
      return;
    }
    if (signal.aborted) return;
    try {
      await attachCapture(options, handlers, fallback, signal);
    } catch {
      if (!signal.aborted) fallback();
    }
  }

  return {
    get active() {
      return session !== null;
    },
    begin(): boolean {
      if (!available) return false;
      if (consentDenied) return true;
      if (!session) {
        session = new AbortController();
        void start(session.signal);
      }
      return true;
    },
    pause,
  };
}

type Source = {
  context: AudioContext;
  media?: MediaStream;
  microphone?: MediaStreamAudioSourceNode;
  capture?: AudioWorkletNode;
};

function disposeSource(source: Source) {
  if (source.capture) {
    source.capture.port.onmessage = null;
    source.capture.port.close();
    source.capture.disconnect();
  }
  source.microphone?.disconnect();
  for (const track of source.media?.getTracks() ?? []) track.stop();
  if (source.context.state !== "closed") {
    void bestEffort("close call audio capture", source.context.close());
  }
}

async function attachCapture(
  options: StreamingMicOptions,
  handlers: StreamingMicHandlers,
  fallback: () => void,
  signal: AbortSignal,
) {
  const source: Source = { context: new AudioContext() };
  signal.addEventListener("abort", () => disposeSource(source), { once: true });
  const url = new URL(VOICE_STREAM_PATH, location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("callId", options.callId);
  url.searchParams.set("botId", options.botId);
  if (options.spaceId) url.searchParams.set("spaceId", options.spaceId);
  if (options.language) url.searchParams.set("language", options.language);
  const sendAudio = bindSocket(new WebSocket(url), handlers, fallback, signal);
  const media = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  if (signal.aborted) {
    for (const track of media.getTracks()) track.stop();
    return;
  }
  source.media = media;
  const startup = deadlineSignal(START_TIMEOUT_MS, signal);
  await withAbort(source.context.audioWorklet.addModule(workletUrl), startup);
  signal.throwIfAborted();
  source.microphone = source.context.createMediaStreamSource(media);
  source.capture = new AudioWorkletNode(source.context, "call-pcm16-capture", {
    channelCount: 1,
    channelCountMode: "explicit",
  });
  source.capture.port.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer && event.data.byteLength === FRAME_BYTES) {
      sendAudio(event.data);
    }
  };
  source.capture.onprocessorerror = () => {
    if (!signal.aborted) fallback();
  };
  source.microphone.connect(source.capture);
  // The processor's output is silence. Connecting it pulls the capture through the audio graph.
  source.capture.connect(source.context.destination);
  await withAbort(source.context.resume(), startup);
}

function bindSocket(
  socket: WebSocket,
  handlers: StreamingMicHandlers,
  fallback: () => void,
  signal: AbortSignal,
) {
  let ready = false;
  const queued: ArrayBuffer[] = [];
  const seen = new Set<string>();
  const finals: { id: string; text: string }[] = [];
  let handlingFinal = false;
  const handshake = deadlineSignal(START_TIMEOUT_MS, signal);

  function fail() {
    if (!signal.aborted) fallback();
  }
  signal.addEventListener(
    "abort",
    () => {
      handshake.removeEventListener("abort", fail);
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      if (socket.readyState < WebSocket.CLOSING) socket.close();
    },
    { once: true },
  );
  handshake.addEventListener("abort", fail, { once: true });
  socket.onerror = fail;
  socket.onclose = fail;

  function send(frame: ArrayBuffer) {
    if (signal.aborted || socket.readyState >= WebSocket.CLOSING) return;
    if (!ready) {
      if (queued.length === MAX_QUEUED_FRAMES) queued.shift();
      queued.push(frame);
      return;
    }
    if (socket.bufferedAmount >= MAX_SOCKET_BYTES) {
      fail();
      return;
    }
    socket.send(frame);
  }

  async function deliverFinals() {
    handlingFinal = true;
    try {
      for (
        let next = finals.shift();
        !signal.aborted && next !== undefined;
        next = finals.shift()
      ) {
        await handlers.final(next.id, next.text);
      }
    } catch {
      fail();
    } finally {
      handlingFinal = false;
    }
  }

  socket.onmessage = ({ data }) => {
    if (signal.aborted || typeof data !== "string" || data.length > MAX_EVENT_CHARS) return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    const parsed = VoiceStreamEventSchema.safeParse(event);
    if (!parsed.success) return;
    const message = parsed.data;
    if (message.type === "error") {
      fail();
      return;
    }
    if (message.type === "ready") {
      if (ready) return;
      ready = true;
      handshake.removeEventListener("abort", fail);
      for (const frame of queued) send(frame);
      queued.length = 0;
      return;
    }
    if (!ready || seen.has(message.id)) return;
    if (message.type === "partial") handlers.partial(message.id, message.text);
    if (message.type === "final") {
      if (seen.size === MAX_SEEN_TURNS) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.add(message.id);
      if (finals.length >= MAX_PENDING_FINALS) {
        fail();
        return;
      }
      finals.push(message);
      if (!handlingFinal) void deliverFinals();
    }
  };
  return send;
}
