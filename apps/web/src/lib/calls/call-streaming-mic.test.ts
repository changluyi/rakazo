import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCallStreamingMic } from "./call-streaming-mic.js";
import { ensureVoiceConsent } from "./voice-consent.js";

vi.mock("./voice-consent.js", () => ({ ensureVoiceConsent: vi.fn(async () => undefined) }));

class Socket {
  static CLOSING = 2;
  static opened: Socket[] = [];
  readyState = 1;
  bufferedAmount = 0;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn();

  constructor(readonly url: URL) {
    Socket.opened.push(this);
  }

  receive(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

class AudioContextStub {
  state = "running";
  audioWorklet = { addModule: vi.fn(async () => undefined) };
  destination = {};
  source = { connect: vi.fn(), disconnect: vi.fn() };
  createMediaStreamSource = () => this.source;
  close = vi.fn(async () => undefined);
  resume = vi.fn(async () => undefined);
}

class WorkletStub {
  static nodes: WorkletStub[] = [];
  onprocessorerror: (() => void) | null = null;
  port = {
    onmessage: null as ((event: { data: ArrayBuffer }) => void) | null,
    close: vi.fn(),
  };
  connect = vi.fn();
  disconnect = vi.fn();

  constructor() {
    WorkletStub.nodes.push(this);
  }
}

const track = { stop: vi.fn() };
const media = { getTracks: () => [track] };
const getUserMedia = vi.fn(async () => media);
let mic: ReturnType<typeof createCallStreamingMic> | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  Socket.opened = [];
  WorkletStub.nodes = [];
  vi.stubGlobal("location", { origin: "https://rakazo.test" });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("AudioContext", AudioContextStub);
  vi.stubGlobal("AudioWorkletNode", WorkletStub);
});

afterEach(() => {
  mic?.pause();
  mic = undefined;
  vi.unstubAllGlobals();
});

function begin() {
  const handlers = {
    partial: vi.fn(),
    final: vi.fn(async (_id: string, _text: string) => undefined),
    fallback: vi.fn(),
    consentError: vi.fn(),
  };
  mic = createCallStreamingMic(
    { callId: "call", botId: "bot", spaceId: "space", language: "zh" },
    handlers,
  );
  expect(mic.begin()).toBe(true);
  return handlers;
}

it("sends captured PCM only when disclosure and the scoped recognizer are ready", async () => {
  const disclosure = deferred<void>();
  vi.mocked(ensureVoiceConsent).mockReturnValueOnce(disclosure.promise);
  begin();
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(Socket.opened).toHaveLength(0);

  disclosure.resolve();
  await vi.waitFor(() => expect(WorkletStub.nodes).toHaveLength(1));
  const socket = Socket.opened[0]!;
  expect(socket.url.href).toBe(
    "wss://rakazo.test/api/voice/transcribe/live?callId=call&botId=bot&spaceId=space&language=zh",
  );
  const buffer = new ArrayBuffer(640);
  WorkletStub.nodes[0]?.port.onmessage?.({ data: buffer });
  expect(socket.send).not.toHaveBeenCalled();

  socket.receive({ type: "ready" });
  expect(socket.send).toHaveBeenCalledExactlyOnceWith(buffer);
});

it("delivers final turns in order without re-delivering a repeated final", async () => {
  const handlers = begin();
  const first = deferred<undefined>();
  handlers.final.mockReturnValueOnce(first.promise);
  await vi.waitFor(() => expect(WorkletStub.nodes).toHaveLength(1));
  const socket = Socket.opened[0]!;
  socket.receive({ type: "ready" });
  socket.receive({ type: "partial", id: "first", text: "明天" });
  expect(handlers.partial).toHaveBeenCalledExactlyOnceWith("first", "明天");
  expect(handlers.final).not.toHaveBeenCalled();

  socket.receive({ type: "final", id: "first", text: "明天出发" });
  socket.receive({ type: "final", id: "first", text: "明天出发" });
  socket.receive({ type: "final", id: "next", text: "从这里走" });
  expect(handlers.final).toHaveBeenCalledExactlyOnceWith("first", "明天出发");

  first.resolve(undefined);
  await vi.waitFor(() => expect(handlers.final).toHaveBeenCalledTimes(2));
  expect(handlers.final).toHaveBeenLastCalledWith("next", "从这里走");
});

it("stops a microphone granted after its capture was paused", async () => {
  const grant = deferred<typeof media>();
  getUserMedia.mockReturnValueOnce(grant.promise);
  const handlers = begin();
  await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
  const socket = Socket.opened[0]!;
  mic?.pause();
  grant.resolve(media);

  await vi.waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
  expect(socket.close).toHaveBeenCalledOnce();
  expect(WorkletStub.nodes).toHaveLength(0);
  expect(handlers.fallback).not.toHaveBeenCalled();
});

it("produces 20 ms of mono little-endian PCM from 44.1 kHz audio", async () => {
  type Processor = { process(inputs: Float32Array[][]): void };
  const frames: ArrayBuffer[] = [];
  let capture: Processor | undefined;
  const source = await readFile(new URL("./call-pcm16-worklet.js", import.meta.url), "utf8");
  runInNewContext(source, {
    sampleRate: 44_100,
    AudioWorkletProcessor: class {
      port = { postMessage: (frame: ArrayBuffer) => frames.push(frame) };
    },
    registerProcessor: (_name: string, Ctor: new () => Processor) => {
      capture = new Ctor();
    },
  });
  for (const size of [128, 128, 128, 128, 128, 128, 114]) {
    capture?.process([[new Float32Array(size).fill(-0.5)]]);
  }
  expect(frames).toHaveLength(1);
  const pcm = new DataView(frames[0]!);
  expect(pcm.byteLength).toBe(640);
  expect(pcm.getInt16(0, true)).toBe(-16_384);
  expect(pcm.getInt16(638, true)).toBe(-16_384);
});
