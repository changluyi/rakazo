import type { IncomingMessage } from "node:http";
import { STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";
import type { VoiceStreamEvent } from "@rakazo/contracts";
import {
  VOICE_STREAM_MAX_FRAME_BYTES,
  VOICE_STREAM_PATH,
  VOICE_STREAM_SAMPLE_RATE,
  VoiceStreamEventSchema,
} from "@rakazo/contracts";
import { deadlineSignal, requestDeadline, withAbort } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import WebSocket, { WebSocketServer } from "ws";

const AUTHORIZE_MS = 8_000;
const READY_MS = 15_000;
const MAX_SESSION_MS = 30 * 60_000;
const PCM_RATE_BYTES_PER_SECOND = 2 * VOICE_STREAM_SAMPLE_RATE + 4_000;
const BURST_BYTES = 64 * 1024;
const MAX_PENDING_CAPTION_BYTES = 64 * 1024;

export interface VoiceStreamHandlers {
  ready(): void;
  partial(id: string, text: string): void;
  final(id: string, text: string): void;
  error(): void;
}

export interface VoiceStreamSession {
  pushAudio(pcm: Uint8Array): void;
  close(): void;
}

export type OpenVoiceStream = (
  handlers: VoiceStreamHandlers,
  signal: AbortSignal,
) => VoiceStreamSession | Promise<VoiceStreamSession>;

export type VoiceStreamRefusal = 400 | 401 | 403 | 404 | 503;

export function createVoiceStreamSocket(options: {
  authorize(
    request: IncomingMessage,
    parameters: URLSearchParams,
    signal: AbortSignal,
    connectionSignal: AbortSignal,
  ): Promise<OpenVoiceStream | VoiceStreamRefusal>;
  signal?: AbortSignal;
}) {
  const serverOptions = {
    noServer: true,
    maxPayload: VOICE_STREAM_MAX_FRAME_BYTES,
    perMessageDeflate: false,
    closeTimeout: 1_500,
  };
  const wss = new WebSocketServer(serverOptions);
  const connections = new Set<() => void>();
  let closed = false;

  function close(): void {
    if (closed) return;
    closed = true;
    options.signal?.removeEventListener("abort", close);
    for (const cancel of connections) cancel();
    wss.close();
  }

  function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = request.url ?? "";
    if (url.split("?", 1)[0] !== VOICE_STREAM_PATH) return;
    socket.once("error", () => socket.destroy());
    if (closed) {
      refuse(socket, 503);
      return;
    }
    if (url.length > 2_048 || url.includes("#") || !isWebSocketHandshake(request)) {
      refuse(socket, 400);
      return;
    }

    const connection = new AbortController();
    const cancel = () => {
      connection.abort();
      socket.destroy();
    };
    connections.add(cancel);
    socket.once("close", () => {
      connections.delete(cancel);
      connection.abort();
    });
    void authorizeUpgrade(
      request,
      socket,
      head,
      new URLSearchParams(url.slice(VOICE_STREAM_PATH.length)),
      connection,
    );
  }

  async function authorizeUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    parameters: URLSearchParams,
    connection: AbortController,
  ) {
    const deadline = requestDeadline(
      AUTHORIZE_MS,
      "Voice stream authorization timed out.",
      connection.signal,
    );
    let upgraded = false;
    try {
      const open = await withAbort(
        options.authorize(request, parameters, deadline.signal, connection.signal),
        deadline.signal,
      );
      if (connection.signal.aborted || socket.destroyed) return;
      if (typeof open === "number") {
        refuse(socket, open);
        return;
      }
      wss.handleUpgrade(request, socket, head, (client) => {
        upgraded = true;
        receiveVoice(client, open, connection);
      });
    } catch {
      if (connection.signal.aborted || socket.destroyed) return;
      if (upgraded) {
        connection.abort();
        socket.destroy();
      } else {
        getLogger().warn("voice.stream.authorization_failed");
        refuse(socket, 503);
      }
    } finally {
      deadline.dispose();
    }
  }

  options.signal?.addEventListener("abort", close, { once: true });
  if (options.signal?.aborted) close();
  return { handleUpgrade, close };
}

function isWebSocketHandshake(request: IncomingMessage): boolean {
  const headers = request.headers;
  return (
    request.method === "GET" &&
    headers.upgrade?.toLowerCase() === "websocket" &&
    headers["sec-websocket-version"] === "13" &&
    typeof headers["sec-websocket-key"] === "string" &&
    /^[+/0-9A-Za-z]{22}==$/.test(headers["sec-websocket-key"])
  );
}

function refuse(socket: Duplex, status: VoiceStreamRefusal): void {
  if (!socket.writable || socket.destroyed) return;
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    () => socket.destroy(),
  );
}

function receiveVoice(client: WebSocket, open: OpenVoiceStream, connection: AbortController) {
  const signal = connection.signal;
  const sessionLimit = deadlineSignal(MAX_SESSION_MS);
  const setup = requestDeadline(READY_MS, "Voice stream did not start.");
  const audioBudget = createAudioBudget();
  let upstream: VoiceStreamSession | undefined;
  let providerReady = false;
  let ready = false;

  function stop() {
    setup.dispose();
    setup.signal.removeEventListener("abort", failure);
    sessionLimit.removeEventListener("abort", sessionExpired);
    signal.removeEventListener("abort", stop);
    if (upstream) closeUpstream(upstream);
    upstream = undefined;
  }

  function send(event: VoiceStreamEvent) {
    if (signal.aborted || client.readyState !== WebSocket.OPEN) return;
    const payload = JSON.stringify(event);
    if (client.bufferedAmount + Buffer.byteLength(payload) > MAX_PENDING_CAPTION_BYTES) {
      connection.abort();
      client.terminate();
      return;
    }
    client.send(payload, (error) => {
      if (error) client.terminate();
    });
  }

  function end(code: number) {
    if (signal.aborted) return;
    connection.abort();
    client.close(code);
  }

  function failure() {
    send({ type: "error" });
    end(1011);
  }

  function sessionExpired() {
    end(1000);
  }

  function readyToReceive() {
    if (signal.aborted || !upstream || !providerReady || ready) return;
    ready = true;
    setup.dispose();
    setup.signal.removeEventListener("abort", failure);
    send({ type: "ready" });
  }

  function transcript(type: "partial" | "final", id: string, text: string) {
    if (!ready || signal.aborted) return;
    const parsed = VoiceStreamEventSchema.safeParse({ type, id, text });
    if (parsed.success) send(parsed.data);
  }

  signal.addEventListener("abort", stop, { once: true });
  setup.signal.addEventListener("abort", failure, { once: true });
  sessionLimit.addEventListener("abort", sessionExpired, { once: true });
  client.on("error", () => client.terminate());
  client.on("close", () => connection.abort());
  client.on("message", (message, binary) => {
    if (signal.aborted) return;
    if (!binary || !Buffer.isBuffer(message) || !message.length || message.length % 2 !== 0) {
      end(1003);
      return;
    }
    if (!audioBudget(message.length)) {
      end(1008);
      return;
    }
    if (!ready || !upstream) return;
    try {
      upstream.pushAudio(message);
    } catch {
      failure();
    }
  });

  if (signal.aborted) {
    stop();
    client.terminate();
    return;
  }
  void start();
  async function start() {
    try {
      const session = await open(
        {
          ready: () => {
            providerReady = true;
            readyToReceive();
          },
          partial: (id, text) => transcript("partial", id, text),
          final: (id, text) => transcript("final", id, text),
          error: failure,
        },
        signal,
      );
      if (signal.aborted) {
        closeUpstream(session);
        return;
      }
      upstream = session;
      readyToReceive();
    } catch {
      if (!signal.aborted) failure();
    }
  }
}

function closeUpstream(session: VoiceStreamSession) {
  try {
    session.close();
  } catch {
    getLogger().warn("voice.stream.upstream_close_failed");
  }
}

function createAudioBudget() {
  let available = BURST_BYTES;
  let updatedAt = performance.now();
  return (bytes: number) => {
    const now = performance.now();
    available = Math.min(
      BURST_BYTES,
      available + ((now - updatedAt) * PCM_RATE_BYTES_PER_SECOND) / 1_000,
    );
    updatedAt = now;
    // Small frames also cost time to parse and forward.
    available -= Math.max(bytes, 128);
    return available >= 0;
  };
}
