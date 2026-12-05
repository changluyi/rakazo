import { once } from "node:events";
import { createServer } from "node:http";
import { VOICE_STREAM_PATH } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import type { VoiceStreamHandlers, VoiceStreamSession } from "./voice-stream-socket.js";
import { createVoiceStreamSocket } from "./voice-stream-socket.js";

async function listen(options: Parameters<typeof createVoiceStreamSocket>[0]) {
  const transport = createVoiceStreamSocket(options);
  const server = createServer();
  server.on("upgrade", transport.handleUpgrade);
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  onTestFinished(async () => {
    const closed = once(server, "close");
    transport.close();
    server.close();
    await closed;
  });
  return `ws://127.0.0.1:${address.port}${VOICE_STREAM_PATH}`;
}

function provider() {
  const handlers = deferred<VoiceStreamHandlers>();
  const pushAudio = vi.fn();
  const close = vi.fn();
  const open = vi.fn((callbacks: VoiceStreamHandlers) => {
    callbacks.ready();
    handlers.resolve(callbacks);
    return { pushAudio, close };
  });
  return { handlers: handlers.promise, open, pushAudio, close };
}

it("refuses access before opening an upstream recognizer", async () => {
  const open = vi.fn();
  const authorize = vi.fn(async (_request, parameters: URLSearchParams) =>
    parameters.get("callId") === "permitted" ? open : (401 as const),
  );
  const endpoint = await listen({ authorize });
  const client = new WebSocket(`${endpoint}?callId=denied`);
  const [error] = await once(client, "error");
  expect(error).toMatchObject({ message: "Unexpected server response: 401" });
  expect(authorize).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
});

it("relays PCM and provisional and final captions on the authorized socket", async () => {
  const { handlers, open, close, pushAudio } = provider();
  const endpoint = await listen({ authorize: async () => open });
  const client = new WebSocket(endpoint);
  const events: unknown[] = [];
  client.on("message", (data) => events.push(JSON.parse(data.toString())));
  const callbacks = await handlers;
  await vi.waitFor(() => expect(events).toEqual([{ type: "ready" }]));

  const pcm = Buffer.from([130, 24, 112, 200]);
  client.send(pcm);
  await vi.waitFor(() => expect(pushAudio).toHaveBeenCalledExactlyOnceWith(pcm));
  callbacks.partial("turn", "明天");
  callbacks.final("turn", "明天下午。");
  await vi.waitFor(() =>
    expect(events.slice(1)).toEqual([
      { type: "partial", id: "turn", text: "明天" },
      { type: "final", id: "turn", text: "明天下午。" },
    ]),
  );

  const closed = once(client, "close");
  client.close();
  await closed;
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
});

it("releases a provider session returned after the browser has disconnected", async () => {
  const opening = deferred<{ authSignal: AbortSignal; connectionSignal: AbortSignal }>();
  const delayed = deferred<VoiceStreamSession>();
  const endpoint = await listen({
    authorize:
      async (_request, _parameters, authSignal, connectionSignal) => (_handlers, signal) => {
        expect(signal).toBe(connectionSignal);
        opening.resolve({ authSignal, connectionSignal });
        return delayed.promise;
      },
  });
  const client = new WebSocket(endpoint);
  await once(client, "open");
  const { authSignal, connectionSignal } = await opening.promise;
  const closed = once(client, "close");
  client.close();
  await closed;
  await vi.waitFor(() => expect(connectionSignal.aborted).toBe(true));
  expect(authSignal.aborted).toBe(false);
  const close = vi.fn();
  delayed.resolve({ pushAudio: vi.fn(), close });
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
});

it("limits accumulated valid audio by bytes", async () => {
  const { open, pushAudio } = provider();
  const endpoint = await listen({ authorize: async () => open });
  const client = new WebSocket(endpoint);
  await once(client, "message");
  const closed = once(client, "close");
  for (let index = 0; index < 12; index += 1) client.send(Buffer.alloc(8_192));
  const [code] = await closed;
  expect(code).toBe(1008);
  expect(pushAudio.mock.calls.length).toBeGreaterThan(0);
  expect(pushAudio.mock.calls.length).toBeLessThan(12);
});
