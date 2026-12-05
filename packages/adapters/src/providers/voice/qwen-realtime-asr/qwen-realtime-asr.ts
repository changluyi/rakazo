import { randomUUID } from "node:crypto";
import {
  ConnectionSetupError,
  VOICE_STREAM_MAX_FRAME_BYTES,
  VOICE_STREAM_SAMPLE_RATE,
} from "@rakazo/contracts";
import { deadlineSignal, requestDeadline } from "@rakazo/core";
import WebSocket from "ws";
import { voiceLanguageHint } from "../../../voice/voice-http.js";

const DEFAULT_MODEL = "qwen3-asr-flash-realtime";
const MODELS = new Set([
  DEFAULT_MODEL,
  "qwen3-asr-flash-realtime-2025-10-27",
  "qwen3-asr-flash-realtime-2026-02-10",
]);
const WORKSPACE_HOST =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/;
const GLOBAL_HOSTS = new Set(["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"]);
const PATH = "/api-ws/v1/realtime";
const SETUP_TIMEOUT_MS = 10_000;
const MAX_PENDING_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_CHARS = 4_096;
const SUPPORTED_LANGUAGES = new Set(
  "zh yue en ja de ko ru fr pt ar it es hi id th tr uk vi cs da fil fi is ms no pl sv".split(" "),
);

export interface QwenRealtimeAsrInput {
  endpoint: string;
  apiKey: string;
  language?: string;
}

export interface QwenRealtimeAsrHandlers {
  ready(): void;
  partial(id: string, text: string): void;
  final(id: string, text: string): void;
  error(): void;
}

/** Restricts the destination that receives the saved key and microphone audio. */
export function validateQwenRealtimeAsrEndpoint(input: string): string {
  // Check the original authority and path so URL normalization cannot hide an explicit port or
  // traversal. Workspace-specific and regional addresses use the same speech protocol.
  const match = /^wss:\/\/([a-z0-9.-]+)\/api-ws\/v1\/realtime(?:\?model=([a-z0-9-]+))?$/i.exec(
    input.trim(),
  );
  const host = match?.[1]?.toLowerCase();
  const model = match?.[2] ?? DEFAULT_MODEL;
  if (!host || !(GLOBAL_HOSTS.has(host) || WORKSPACE_HOST.test(host)) || !MODELS.has(model)) {
    throw new ConnectionSetupError("Enter a supported Qwen realtime transcription WebSocket URL.");
  }
  return `wss://${host}${PATH}?model=${model}`;
}

export function openQwenRealtimeAsr(
  input: QwenRealtimeAsrInput,
  handlers: QwenRealtimeAsrHandlers,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const endpoint = validateQwenRealtimeAsrEndpoint(input.endpoint);
  if (!/^[\x21-\x7e]{1,512}$/.test(input.apiKey)) {
    throw new ConnectionSetupError("Enter a valid realtime transcription API key.");
  }
  const socket = new WebSocket(endpoint, {
    headers: { Authorization: `Bearer ${input.apiKey}`, "OpenAI-Beta": "realtime=v1" },
    followRedirects: false,
    handshakeTimeout: SETUP_TIMEOUT_MS,
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
  });
  return createQwenRealtimeAsrSession(socket, input.language, handlers, signal);
}

/** Configures an opened transport and translates complete and editable vendor transcripts. */
export function createQwenRealtimeAsrSession(
  socket: WebSocket,
  language: string | undefined,
  handlers: QwenRealtimeAsrHandlers,
  signal?: AbortSignal,
) {
  let state: "connecting" | "configuring" | "ready" | "closing" | "closed" = "connecting";
  const setup = requestDeadline(SETUP_TIMEOUT_MS, "Realtime transcription did not start.");
  const hint = voiceLanguageHint(language);

  function cleanup() {
    setup.dispose();
    setup.signal.removeEventListener("abort", fail);
    signal?.removeEventListener("abort", stop);
  }

  function stop() {
    if (state === "closed") return;
    state = "closed";
    cleanup();
    socket.terminate();
  }

  function fail() {
    if (state === "closed" || state === "closing") return;
    stop();
    handlers.error();
  }

  function send(type: string, payload?: Record<string, unknown>) {
    socket.send(JSON.stringify({ type, event_id: randomUUID(), ...payload }), (error) => {
      if (error) fail();
    });
  }

  socket.on("message", (raw, binary) => {
    if (state === "closed" || binary || !Buffer.isBuffer(raw)) return;
    const event = parseEvent(raw);
    if (!event) return;
    if (state === "closing") {
      if (event.type === "session.finished") socket.close();
      return;
    }
    if (event.type === "error") {
      fail();
      return;
    }
    if (event.type === "session.created" && state === "connecting") {
      state = "configuring";
      send("session.update", {
        session: {
          modalities: ["text"],
          input_audio_format: "pcm",
          sample_rate: VOICE_STREAM_SAMPLE_RATE,
          ...(hint && SUPPORTED_LANGUAGES.has(hint)
            ? { input_audio_transcription: { language: hint } }
            : {}),
          turn_detection: { type: "server_vad", threshold: 0.2, silence_duration_ms: 400 },
        },
      });
      return;
    }
    if (event.type === "session.updated" && state === "configuring") {
      setup.dispose();
      state = "ready";
      handlers.ready();
      return;
    }
    if (state !== "ready" || typeof event.item_id !== "string" || !event.item_id) return;
    if (event.type === "conversation.item.input_audio_transcription.text") {
      handlers.partial(
        event.item_id,
        (caption(event.text) + caption(event.stash)).slice(0, MAX_TRANSCRIPT_CHARS),
      );
    } else if (event.type === "conversation.item.input_audio_transcription.completed") {
      handlers.final(event.item_id, caption(event.transcript));
    } else if (event.type === "conversation.item.input_audio_transcription.failed") {
      handlers.final(event.item_id, "");
    }
  });

  socket.on("error", fail);
  socket.on("close", () => {
    const expected = state === "closed" || state === "closing";
    state = "closed";
    cleanup();
    if (!expected) handlers.error();
  });
  setup.signal.addEventListener("abort", fail, { once: true });
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();

  return {
    pushAudio(pcm: Uint8Array) {
      if (state !== "ready" || socket.readyState !== WebSocket.OPEN || !pcm.byteLength) return;
      if (
        pcm.byteLength > VOICE_STREAM_MAX_FRAME_BYTES ||
        pcm.byteLength % 2 !== 0 ||
        socket.bufferedAmount + pcm.byteLength * 2 > MAX_PENDING_BYTES
      ) {
        fail();
        return;
      }
      const audio = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
      send("input_audio_buffer.append", { audio });
    },
    close() {
      if (state === "closed" || state === "closing") return;
      if (state !== "ready" || socket.readyState !== WebSocket.OPEN) {
        stop();
        return;
      }
      state = "closing";
      cleanup();
      const finish = deadlineSignal(1_500);
      finish.addEventListener("abort", stop, { once: true });
      socket.once("close", () => finish.removeEventListener("abort", stop));
      send("session.finish");
    },
  };
}

function parseEvent(raw: Buffer): Record<string, unknown> | null {
  try {
    const event: unknown = JSON.parse(raw.toString("utf8"));
    return event && typeof event === "object" && !Array.isArray(event)
      ? (event as Record<string, unknown>)
      : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function caption(text: unknown): string {
  return typeof text === "string" ? text.slice(0, MAX_TRANSCRIPT_CHARS) : "";
}
