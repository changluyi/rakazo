import { afterEach, expect, it, vi } from "vitest";
import { pickUp } from "./call-pickup.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("picks up after one ring tone, leaving microphone access to the recognizer", async () => {
  vi.useFakeTimers();
  const getUserMedia = vi.fn();
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia },
  });
  const pickedUp = vi.fn();
  const pending = pickUp(new AbortController().signal).then(pickedUp);

  await vi.advanceTimersByTimeAsync(1_049);
  expect(pickedUp).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(pickedUp).toHaveBeenCalledOnce();
  await pending;
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("stops ringing immediately on abort", async () => {
  vi.useFakeTimers();
  const stopTone = vi.fn();
  const close = vi.fn(async () => undefined);
  vi.stubGlobal(
    "AudioContext",
    class {
      currentTime = 0;
      destination = {};
      createOscillator() {
        return { frequency: { value: 0 }, connect: vi.fn(), start: vi.fn(), stop: stopTone };
      }
      createGain() {
        return { gain: { value: 0, setValueAtTime: vi.fn() }, connect: vi.fn() };
      }
      close = close;
    },
  );
  const controller = new AbortController();
  const pending = pickUp(controller.signal);
  controller.abort();
  expect(stopTone).toHaveBeenCalledOnce();
  await pending;
  expect(close).toHaveBeenCalledOnce();
});
