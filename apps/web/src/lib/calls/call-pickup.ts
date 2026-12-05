/** Ringback while the call connects: one tone, then a pause, like a phone line. */
const RINGBACK_HZ = 425;
const TONE_START_MS = 50;
const TONE_MS = 1_000;
const PAUSE_MS = 4_000;
const TONE_GAIN = 0.08;
/** Even an instant pickup rings once, so the call reads as a call and not a glitch. */
const MIN_RING_MS = TONE_START_MS + TONE_MS;

/** Ring once on outgoing calls. The recognizer opens the microphone when it starts listening. */
export async function pickUp(signal: AbortSignal, options: { ring?: boolean } = {}): Promise<void> {
  if (signal.aborted || options.ring === false) return;
  const tone = startRingback();
  signal.addEventListener("abort", tone.stop, { once: true });
  if (signal.aborted) tone.stop();
  try {
    await delay(MIN_RING_MS, signal);
  } finally {
    signal.removeEventListener("abort", tone.stop);
    tone.stop();
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function startRingback(): { stop: () => void } {
  const Context =
    globalThis.AudioContext ??
    (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Context) return { stop: () => undefined };
  let context: AudioContext;
  try {
    context = new Context();
  } catch {
    return { stop: () => undefined };
  }
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.frequency.value = RINGBACK_HZ;
  gain.gain.value = 0;
  oscillator.connect(gain);
  gain.connect(context.destination);
  const period = (TONE_MS + PAUSE_MS) / 1000;
  const start = context.currentTime + TONE_START_MS / 1000;
  // Scheduled ahead on the audio clock; a ring longer than this falls silent, not stuck.
  for (let index = 0; index < 12; index += 1) {
    gain.gain.setValueAtTime(TONE_GAIN, start + index * period);
    gain.gain.setValueAtTime(0, start + index * period + TONE_MS / 1000);
  }
  oscillator.start();
  let stopped = false;
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      try {
        oscillator.stop();
      } catch {
        // Already stopped.
      }
      void context.close().catch(() => undefined);
    },
  };
}
