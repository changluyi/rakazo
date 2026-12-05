import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  createQwenRealtimeAsrSession,
  validateQwenRealtimeAsrEndpoint,
} from "./qwen-realtime-asr.js";

class FixtureSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];

  send(value: string) {
    this.sent.push(JSON.parse(value));
  }

  receive(event: Record<string, unknown>) {
    this.emit("message", Buffer.from(JSON.stringify(event)), false);
  }

  terminate() {
    this.close();
  }

  close() {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
}

function connection(signal?: AbortSignal) {
  const socket = new FixtureSocket();
  const handlers = { ready: vi.fn(), partial: vi.fn(), final: vi.fn(), error: vi.fn() };
  const session = createQwenRealtimeAsrSession(
    socket as unknown as WebSocket,
    "zh-CN",
    handlers,
    signal,
  );
  function start() {
    socket.receive({ type: "session.created" });
    socket.receive({ type: "session.updated" });
  }
  return { socket, handlers, session, start };
}

it("defaults the model on a regional connection and preserves a supported workspace snapshot", () => {
  expect(validateQwenRealtimeAsrEndpoint("wss://dashscope.aliyuncs.com/api-ws/v1/realtime")).toBe(
    "wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime",
  );
  const snapshot =
    "wss://test.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime-2026-02-10";
  expect(validateQwenRealtimeAsrEndpoint(snapshot)).toBe(snapshot);
});

it("refuses sibling and deceptive hosts instead of sending the stored API key there", () => {
  expect(() =>
    validateQwenRealtimeAsrEndpoint("wss://dashscope.aliyuncs.com.example.test/api-ws/v1/realtime"),
  ).toThrow("supported Qwen realtime transcription WebSocket URL");
});

it("refuses options beyond the one supported model on the exact endpoint path", () => {
  const url = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime";
  expect(() => validateQwenRealtimeAsrEndpoint(`${url}?model=qwen3-asr-flash`)).toThrow();
  expect(() => validateQwenRealtimeAsrEndpoint(`${url}#fragment`)).toThrow();
  expect(() =>
    validateQwenRealtimeAsrEndpoint("wss://dashscope.aliyuncs.com:443/api-ws/v1/realtime"),
  ).toThrow();
});

it("forwards editable previews and one finalized result while accepting live PCM", () => {
  const { socket, handlers, session, start } = connection();
  start();
  expect(socket.sent[0]).toMatchObject({
    type: "session.update",
    session: {
      modalities: ["text"],
      input_audio_format: "pcm",
      sample_rate: 16_000,
      input_audio_transcription: { language: "zh" },
      turn_detection: { type: "server_vad", silence_duration_ms: 400 },
    },
  });
  expect(handlers.ready).toHaveBeenCalledOnce();
  session.pushAudio(Uint8Array.from([6, 13, 29, 38]).subarray(1, 3));
  expect(socket.sent[1]).toMatchObject({
    type: "input_audio_buffer.append",
    audio: Buffer.from([13, 29]).toString("base64"),
  });

  socket.receive({
    type: "conversation.item.input_audio_transcription.text",
    item_id: "turn-1",
    text: "明天",
    stash: "中午",
  });
  socket.receive({
    type: "conversation.item.input_audio_transcription.text",
    item_id: "turn-1",
    text: "明天",
    stash: "上午",
  });
  expect(handlers.partial.mock.calls).toEqual([
    ["turn-1", "明天中午"],
    ["turn-1", "明天上午"],
  ]);
  expect(handlers.final).not.toHaveBeenCalled();
  socket.receive({
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "turn-1",
    transcript: "明天上午。",
  });
  expect(handlers.final).toHaveBeenCalledExactlyOnceWith("turn-1", "明天上午。");
  session.close();
  expect(socket.sent.at(-1)).toMatchObject({ type: "session.finish" });
  socket.receive({ type: "session.finished" });
  expect(socket.readyState).toBe(WebSocket.CLOSED);
  expect(handlers.error).not.toHaveBeenCalled();
});

it("aborts silently when the caller ends the session", () => {
  const abort = new AbortController();
  const { socket, handlers, start } = connection(abort.signal);
  start();
  abort.abort();
  expect(socket.readyState).toBe(WebSocket.CLOSED);
  expect(handlers.error).not.toHaveBeenCalled();
});

it("drops excess pending audio and reports one safe connection failure", () => {
  const { socket, handlers, session, start } = connection();
  start();
  socket.bufferedAmount = 128 * 1024;
  session.pushAudio(new Uint8Array(640));
  expect(socket.sent).toHaveLength(1);
  expect(socket.readyState).toBe(WebSocket.CLOSED);
  expect(handlers.error).toHaveBeenCalledOnce();
});
