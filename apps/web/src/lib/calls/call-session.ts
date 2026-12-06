import { t } from "@lingui/core/macro";
import type { BotAvatarSet, ProductEvent, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import type { CallExchange } from "@rakazo/core";
import {
  CALL_FAREWELL_TIMEOUT_MS,
  callClientNonce,
  callRunStatus,
  callTurn,
  createCallDecisionTracker,
  createCallReplySpeech,
  createCallSendTracker,
  createInterimBargeIn,
  errorStatus,
  isActive,
  isApprovalAskBlock,
  isCallBargeIn,
  isFarewell,
  isRunTerminalEvent,
  isRunWorking,
  isSecretAskBlock,
  isThreadSnapshotEvent,
  newClientId,
  pendingCallSecretAsk,
  progressMessageId,
  reduceThreadSnapshot,
  runThreadSubscription,
  speechFromBlocks,
  spokenMemory,
  withBotSpeech,
} from "@rakazo/core";
import { useSyncExternalStore } from "react";
import {
  newLogoAvatarActivitySource,
  openLogoAvatarActivityFeed,
  webLogoAvatarActivity,
} from "../bots/logo-avatar-activity.js";
import { reportClientError } from "../platform/monitoring";
import { recheckSessionOnUnauthorized, rpc, selectedSpaceId } from "../query/rpc.js";
import { errorText } from "../query/user-error";
import { createCallIdentity } from "./call-identity.js";
import { callAutoLanguage } from "./call-language-preference.js";
import { pickUp } from "./call-pickup.js";
import { createCallStreamingMic } from "./call-streaming-mic.js";
import { dictation, transcriptionLanguage } from "./dictation.js";
import { speaker } from "./tts.js";

/** `ringing` until the call picks up; the rest describe the conversation. */
type CallPhase = "ringing" | "listening" | "thinking" | "speaking";

export interface CallState {
  botId: string;
  botName: string;
  botColor: string;
  botAvatarSet?: BotAvatarSet;
  /** When the call picked up; null while it is still ringing. */
  connectedAt: number | null;
  phase: CallPhase;
  muted: boolean;
  microphoneDenied?: true;
  transcribing?: true;
  /** The call window is tucked away; the call keeps running. */
  minimized: boolean;
  transcriptOpen: boolean;
  caption: string;
  heard: string;
  exchanges: CallExchange[];
}

/**
 * Quiet gap between the last audio frame and opening the microphone.
 * ponytail: one fixed delay for every room and output device; make it adaptive only
 * if a measured tail actually outruns it.
 */
export const ECHO_GUARD_MS = 600;
/** Longest sign-out waits for pending hang-ups while the session still exists. */
export const SIGN_OUT_HANG_UP_MS = 3_000;
let state: CallState | null = null;
const identity = createCallIdentity(endCallSignedOut);
export const { sessionChangedUnderPage, isLeavingSession, syncCallIdentity, forgetSignedInUser } =
  identity;
export { SIGNED_IN_USER_KEY } from "./call-identity.js";

let callId = "";
let callSpaceId: string | null = null;
/** Cancels the ringing of a call that is hung up before it picks up. */
let pickup: AbortController | null = null;
/** The bot's opening is playing: nothing else is spoken and the mic waits for it. */
let openingPending = false;
/** Requests for this call that must persist before its server-side hang-up. */
const callSends = createCallSendTracker();
/** Server-side hang-ups still waiting on sends or in flight. */
const hangUps = new Set<Promise<void>>();
/** Bumped when the session ends: a hang-up still queued then would run signed out or as someone else. */
let sessionEpoch = 0;
let transcribe: boolean | undefined;
let autoLanguage = false;
let streamingMic: ReturnType<typeof createCallStreamingMic> | null = null;
let streamingDraft: { id: string; text: string } | null = null;
let thread: ThreadSnapshot | null = null;
let feed: {
  controller: AbortController;
  load: () => Promise<ThreadSnapshot | null>;
} | null = null;
/** Every bot message already spoken this call: a streaming message updates many times. */
const spokenMessageIds = new Set<string>();
/** The reply's sentences already said while its run was still writing it. */
const replySpeech = createCallReplySpeech();
/** The run whose reply is being said as it is written; null once that reply is whole. */
let streamRunId: string | null = null;
let unsubSpeech: (() => void) | null = null;
let unsubDictation: (() => void) | null = null;
let hangUpAfterReply = false;
/** The bot hung up itself: its farewell is the last thing this call speaks. */
let botEndedCall = false;
let hangUpTimer: ReturnType<typeof setTimeout> | null = null;
/** Pending echo guard between playback ending and returning to idle listening. */
let guardTimer: ReturnType<typeof setTimeout> | null = null;
/** Batch speech captured before a reply can finish processing while the reply plays. */
let pendingTranscript: string | undefined;
/** Whether dictation is running, so playback can leave it open instead of restarting it. */
let micOpen = false;
/** The caller cut the reply off: there is no tail left to wait out before listening. */
let bargedIn = false;
/** A turn is in flight: its reply must be spoken even if the mic reopened meanwhile. */
let awaitingReply = false;
let approvalRunId: string | null = null;
let awaitedRunId: string | null = null;
let conversation = false;
let turnSequence = 0;
const decisions = createCallDecisionTracker();
let speakingConversation = false;
let conversationRunId: string | null = null;
const finishedRunIds = new Set<string>();
/** Counting down an interim phrase heard over the reply, before it counts as cutting in. */
const interim = createInterimBargeIn(() => {
  if (state?.phase !== "speaking") return;
  // Never resume the cut-off message, and keep the idle it emits from reopening the mic.
  bargedIn = true;
  speakingConversation = false;
  speaker.stop();
  sealStream();
  set({ phase: "listening", caption: "" });
});
const watchers = new Set<() => void>();

export function subscribe(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

export function getSnapshot(): CallState | null {
  return state;
}

export function useCallSession(): CallState | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function emit() {
  for (const watcher of [...watchers]) watcher();
}

function set(patch: Partial<CallState>) {
  if (!state) return;
  state = { ...state, ...patch };
  emit();
}

export function startCall(call: {
  botId: string;
  botName: string;
  botColor?: string;
  botAvatarSet?: BotAvatarSet;
  transcribe?: boolean;
  streamingTranscription?: boolean;
  conversation?: boolean;
  spaceId?: string | null;
  autoLanguage?: boolean;
  /** The bot called and the user picked up: no ringing, and the bot speaks first. */
  answered?: { callId: string; opening: string };
}): void {
  if (isLeavingSession()) return;
  endCall();
  prepareCallAudio();
  callId = call.answered?.callId ?? newClientId();
  transcribe = call.transcribe;
  callSpaceId = call.spaceId ?? selectedSpaceId();
  conversation = call.conversation === true;
  autoLanguage = call.autoLanguage ?? callAutoLanguage.get();
  streamingMic = call.streamingTranscription
    ? createCallStreamingMic(
        {
          callId,
          botId: call.botId,
          spaceId: callSpaceId,
          language: autoLanguage ? undefined : transcriptionLanguage(),
        },
        {
          partial: showStreamingTranscript,
          final: finishStreamingTranscript,
          fallback: streamingMicUnavailable,
          consentError: (error) => set({ caption: errorText(error, t`Microphone failed`) }),
        },
      )
    : null;
  spokenMemory.clear();
  replySpeech.clear();
  streamRunId = null;
  interim.clear();
  micOpen = false;
  bargedIn = false;
  awaitingReply = false;
  approvalRunId = null;
  awaitedRunId = null;
  finishedRunIds.clear();
  state = {
    botId: call.botId,
    botName: call.botName,
    botColor: call.botColor ?? "",
    botAvatarSet: call.botAvatarSet,
    connectedAt: null,
    phase: "ringing",
    muted: false,
    minimized: false,
    transcriptOpen: false,
    caption: "",
    heard: "",
    exchanges: [],
  };
  unsubSpeech = speaker.subscribe((speech) => {
    if (!state || state.phase === "ringing") return;
    if (openingPending && speech.status === "idle") openingPending = false;
    const preparingForBatchDictation =
      autoLanguage && !streamingMic?.active && speech.status === "preparing";
    if (speech.status === "speaking" || preparingForBatchDictation) {
      bargedIn = false;
      set({ phase: "speaking", caption: speech.caption ?? "" });
      void openMic();
    } else if (speech.status === "idle" && state.phase !== "listening" && !bargedIn) {
      speakingConversation = false;
      set({ caption: "" });
      // Everything written so far was said, but the run is still writing: wait for the rest
      // with the microphone as it was while speaking.
      if (replyStillWritten()) set({ phase: "thinking" });
      else guardThenListen();
    }
    if (speech.error) set({ caption: speech.error });
  });
  unsubDictation = dictation.subscribe((heard) => {
    if (!state || streamingMic?.active) return;
    const transcribing = heard.status === "transcribing" || undefined;
    if (heard.status === "listening") {
      set({
        transcribing,
        heard: pendingCallSecretAsk(thread) ? "" : heard.transcript,
        ...(state.microphoneDenied && (dictation.recording || heard.transcript)
          ? { microphoneDenied: undefined }
          : {}),
      });
      watchInterim(heard.transcript);
    } else interim.clear();
    if (heard.error) {
      if (heard.status === "idle") micOpen = false;
      if (heard.microphoneDenied) set({ transcribing, microphoneDenied: true, heard: "" });
      else set({ transcribing, microphoneDenied: undefined, caption: heard.error });
    } else if (state.transcribing !== transcribing) set({ transcribing });
  });
  watchThread(call.botId);
  emit();
  const ringing = new AbortController();
  pickup = ringing;
  const ringingCallId = callId;
  const opening = call.answered?.opening.trim() ?? "";
  void pickUp(ringing.signal, { ring: !call.answered }).then(() => {
    if (ringing.signal.aborted || !state || callId !== ringingCallId) return;
    pickup = null;
    if (!opening) {
      set({ phase: "listening", connectedAt: Date.now() });
      void listen();
      return;
    }
    // The bot opens the call; its speech ending hands the turn to the user.
    set({
      phase: "thinking",
      connectedAt: Date.now(),
      exchanges: [{ role: "bot", text: opening }],
    });
    spokenMemory.remember(opening);
    openingPending = true;
    if (canCaptureMic(state)) streamingMic?.begin();
    void speaker.speak(opening, { botId: call.botId, callId }).catch(() => {
      if (callId !== ringingCallId) return;
      openingPending = false;
      void listen();
    });
  });
}

export function prepareCallAudio(): void {
  speaker.unlock();
}

export function endCall(): void {
  // A caller hang-up closes the call server-side, which files the marker and the wrap-up
  // run. The bot's own end_call already did that, so only tell the server when it did not.
  if (state && !botEndedCall) {
    const { botId, connectedAt } = state;
    const closingCallId = callId;
    const epoch = sessionEpoch;
    const durationSeconds =
      connectedAt === null ? undefined : Math.max(0, Math.round((Date.now() - connectedAt) / 1000));
    const closeServerCall = async () => {
      if (epoch !== sessionEpoch) return;
      await rpc.threads.endCall({
        botId,
        callId: closingCallId,
        ...(durationSeconds === undefined ? {} : { durationSeconds }),
      });
    };
    const closed = callSends.closeAfterSends(closingCallId, closeServerCall);
    hangUps.add(closed);
    void closed.then(() => hangUps.delete(closed));
  }
  dropCall();
}

/** Stops the call on this device only. */
function dropCall(): void {
  pickup?.abort();
  pickup = null;
  openingPending = false;
  feed?.controller.abort();
  feed = null;
  hangUpAfterReply = false;
  botEndedCall = false;
  if (hangUpTimer) clearTimeout(hangUpTimer);
  hangUpTimer = null;
  if (guardTimer) clearTimeout(guardTimer);
  guardTimer = null;
  pendingTranscript = undefined;
  bargedIn = false;
  awaitingReply = false;
  approvalRunId = null;
  awaitedRunId = null;
  decisions.reset();
  speakingConversation = false;
  conversationRunId = null;
  finishedRunIds.clear();
  unsubSpeech?.();
  unsubDictation?.();
  unsubSpeech = null;
  unsubDictation = null;
  pauseMic();
  streamingMic = null;
  speaker.stop();
  thread = null;
  spokenMessageIds.clear();
  spokenMemory.clear();
  replySpeech.clear();
  streamRunId = null;
  if (state) {
    state = null;
    emit();
  }
}

/** The session is already gone: end the call without a hang-up the old user can no longer send. */
function endCallSignedOut(): void {
  sessionEpoch += 1;
  dropCall();
}

/**
 * Hangs up while the session still exists, waiting at most `SIGN_OUT_HANG_UP_MS` for pending
 * sends and hang-ups. Hang-ups still queued after that are dropped: by the time they run, the
 * cookie they send may belong to no one or to another user. The page is left right after.
 */
export async function endCallBeforeSignOut(): Promise<void> {
  identity.beginLeavingSession();
  endCall();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(hangUps),
    new Promise((resolve) => {
      timer = setTimeout(resolve, SIGN_OUT_HANG_UP_MS);
    }),
  ]);
  clearTimeout(timer);
  sessionEpoch += 1;
}

export function toggleMute(): void {
  if (!state) return;
  const muted = !state.muted;
  set({ muted });
  if (muted) {
    pendingTranscript = undefined;
    pauseMic();
    set({ heard: "" });
    return;
  }
  if (state.phase === "listening") void listen();
  else if (state.phase === "speaking" || (state.phase === "thinking" && streamingMic))
    void openMic();
}

export function retryCallMicrophone(): void {
  if (state?.microphoneDenied) void openMic(true);
}

export function toggleTranscript(): void {
  if (!state) return;
  set({ transcriptOpen: !state.transcriptOpen });
}

export function setCallMinimized(minimized: boolean): void {
  if (!state) return;
  set({ minimized });
}

/** Live feed for the bot on the call, independent of whichever thread is on screen. */
function watchThread(botId: string) {
  const controller = new AbortController();
  const avatarSource = newLogoAvatarActivitySource();
  const feedCallId = callId;
  let requestEpoch = 0;
  let acceptedEpoch = 0;
  const isCurrent = () =>
    feed?.controller === controller &&
    !controller.signal.aborted &&
    callId === feedCallId &&
    state?.botId === botId;
  const load = async () => {
    if (!isCurrent()) return null;
    const request = ++requestEpoch;
    const next = await rpc.threads.get({ botId }, { signal: controller.signal });
    if (!isCurrent()) return null;
    if (request < acceptedEpoch) return thread;
    if (thread?.threadId === next.threadId && thread.cursor > next.cursor) return thread;
    acceptedEpoch = request;
    webLogoAvatarActivity.reconcile(next);
    return commit(next);
  };
  // The subscription stops retrying on a 401 and a stalled session lookup may never route to
  // sign-in, so the call ends on any refused request. A session that expires mid-stream arrives
  // as an error inside an HTTP 200, which the response hook never sees: recheck it here too.
  const endOnUnauthorized = (error: unknown): never => {
    if (errorStatus(error) === 401 && isCurrent()) {
      recheckSessionOnUnauthorized(401);
      endCallSignedOut();
    }
    throw error;
  };
  const loadOrEnd = () => load().catch(endOnUnauthorized);
  feed = { controller, load: loadOrEnd };
  async function* endOnUnauthorizedEvents(events: AsyncIterable<ProductEvent>) {
    try {
      yield* events;
    } catch (error) {
      endOnUnauthorized(error);
    }
  }
  void runThreadSubscription({
    signal: controller.signal,
    loadInitial: loadOrEnd,
    loadHead: () =>
      rpc.threads.head({ botId }, { signal: controller.signal }).catch(endOnUnauthorized),
    refresh: loadOrEnd,
    currentSnapshot: () => thread,
    subscribe: async (cursor, signal) =>
      endOnUnauthorizedEvents(
        await openLogoAvatarActivityFeed(avatarSource, thread, cursor, signal, () =>
          rpc.threads.subscribe({ botId, cursor }, { signal }),
        ).catch(endOnUnauthorized),
      ),
    beforeEvent: (event) => webLogoAvatarActivity.apply(avatarSource, event),
    applyEvent: (event) => {
      if (event.runId && isRunTerminalEvent(event)) finishedRunIds.add(event.runId);
      if (isThreadSnapshotEvent(event)) commit(reduceThreadSnapshot(thread, event));
    },
    onEvent: (event) => {
      // The bot hung up: speak the farewell it wrote and stop there — the rest of its
      // work lands in the thread as chat, which the caller is no longer listening to.
      if (event.type !== "thread.call.ended" || event.payload.callId !== callId) return;
      if (botEndedCall) return;
      hangUpAfterReply = true;
      botEndedCall = true;
      pauseMic();
      if (hangUpTimer) clearTimeout(hangUpTimer);
      hangUpTimer = setTimeout(endCall, CALL_FAREWELL_TIMEOUT_MS);
      speakFarewell(event.payload);
    },
  });
}

/** The bot's own goodbye: the last thing this call says before the speaker goes idle. */
function speakFarewell(payload: Record<string, unknown>) {
  if (!state) return;
  const farewell = typeof payload.farewell === "string" ? payload.farewell.trim() : "";
  const messageId = typeof payload.messageId === "string" ? payload.messageId : undefined;
  if (messageId) spokenMessageIds.add(messageId);
  // A reply still being said, as it is written or after it landed, ends before the goodbye.
  const afterReply = streamRunId !== null || speaker.isSpeaking();
  sealStream();
  // Nothing to say: hang up instead of waiting out the fallback.
  if (!farewell) {
    endCall();
    return;
  }
  awaitingReply = false;
  set({ exchanges: [...state.exchanges, { role: "bot", text: farewell }], heard: "" });
  spokenMemory.remember(farewell);
  const options = { botId: state.botId, messageId, callId };
  void (afterReply ? speaker.queue(farewell, options) : speaker.speak(farewell, options));
}

function commit(next: ThreadSnapshot | null) {
  if (!next) return null;
  const nextRuns = [...(next.activeRuns ?? []), ...(next.run ? [next.run] : [])];
  for (const run of [...(thread?.activeRuns ?? []), ...(thread?.run ? [thread.run] : [])]) {
    if (
      isActive(run.status) &&
      !nextRuns.some((nextRun) => nextRun.id === run.id && isActive(nextRun.status))
    ) {
      finishedRunIds.add(run.id);
    }
  }
  for (const run of nextRuns) {
    if (isActive(run.status)) finishedRunIds.delete(run.id);
    else finishedRunIds.add(run.id);
  }
  thread = next;
  reactToThread();
  return next;
}

/** The tail of playback reaches the microphone after the audio element ends. */
function guardThenListen() {
  // Device recognition can run through playback. Automatic transcription may still be
  // flushing a closed recorder, so micOpen does not let it skip the quiet gap.
  if (micOpen && !autoLanguage) {
    void listen();
    return;
  }
  if (guardTimer) clearTimeout(guardTimer);
  guardTimer = setTimeout(() => {
    guardTimer = null;
    void listen();
  }, ECHO_GUARD_MS);
}

async function listen() {
  if (!state) return;
  // A reply still preparing or playing owns the audio session, including the farewell.
  if (speaker.isSpeaking()) return;
  // The caller said goodbye: every path back to listening hangs up instead.
  if (hangUpAfterReply) {
    endCall();
    return;
  }
  // A guard is already counting down the quiet gap; it calls back here when it ends.
  if (guardTimer || (autoLanguage && replyStillWritten())) return;
  const final = pendingTranscript;
  pendingTranscript = undefined;
  const midSentence = conversation && micOpen && state.phase === "speaking" ? state.heard : "";
  set({ phase: "listening", heard: streamingDraft?.text ?? midSentence });
  speaker.stop();
  if (state.muted || pendingCallSecretAsk(thread)) {
    pauseMic();
    return;
  }
  if (final !== undefined) {
    await handleTranscript(final, {});
    return;
  }
  await openMic();
  if (conversation || conversationRunId) reactToThread();
}

/** Starts dictation unless it is already running, muted, or waiting on a typed secret. */
async function openMic(retryDenied = false) {
  if (!canCaptureMic(state) || micOpen || pendingTranscript) return;
  if ((state.microphoneDenied && !retryDenied) || streamingMic?.begin()) return;
  micOpen = true;
  try {
    await dictation.listen({
      mode: "endpoint",
      callId,
      transcribe,
      ...(autoLanguage ? { autoLanguage } : {}),
      // Keep the overlap even if the reply ends before the provider returns the text.
      replyPlaying: () => state?.phase === "speaking" || speaker.isSpeaking(),
      onFinal: (text, capturedOverReply) => void handleTranscript(text, { capturedOverReply }),
    });
  } catch (error) {
    micOpen = false;
    reportClientError(error, "voice.microphone");
    set({ caption: errorText(error, t`Microphone failed`) });
  }
}

function canCaptureMic(call: CallState | null): call is CallState {
  return call !== null && !call.muted && !hangUpAfterReply && !pendingCallSecretAsk(thread);
}

function pauseMic() {
  streamingMic?.pause();
  streamingDraft = null;
  interim.clear();
  dictation.stop("cancel");
  micOpen = false;
}

function showStreamingTranscript(id: string, text: string) {
  if (!canCaptureMic(state)) return;
  const heard = state.phase === "speaking" && spokenMemory.isEcho(text) ? "" : text;
  streamingDraft = { id, text: heard };
  set({ heard });
  watchInterim(heard);
}

function streamingMicUnavailable() {
  streamingDraft = null;
  interim.clear();
  set({ heard: "", caption: t`Live transcription paused. Switching to regular transcription.` });
  void openMic();
}

function finishStreamingTranscript(id: string, text: string) {
  if (!streamingDraft || streamingDraft.id === id) {
    streamingDraft = null;
    interim.clear();
  }
  return handleTranscript(text, { streaming: true });
}

function resumeAfterUnclearAudio() {
  if ((state?.phase === "speaking" && !guardTimer) || replyStillWritten()) void openMic();
  else void listen();
}

async function handleTranscript(
  text: string,
  { streaming, capturedOverReply }: { streaming?: true; capturedOverReply?: true },
) {
  if (!canCaptureMic(state)) return;
  if (!streaming) {
    // Regular dictation stopped itself to deliver this final.
    micOpen = false;
  }
  if (!text.trim()) {
    resumeAfterUnclearAudio();
    return;
  }
  const replyUnderWay = state.phase === "speaking" || speaker.isSpeaking() || replyStillWritten();
  if (!streaming && autoLanguage && !capturedOverReply && (replyUnderWay || guardTimer)) {
    pendingTranscript = text;
    return;
  }
  const spokenOverReply = replyUnderWay || capturedOverReply;
  // Playback can leak into a recording. Require words that qualify as an interruption.
  if (spokenOverReply ? !isCallBargeIn(text) : spokenMemory.isEcho(text)) {
    set({ heard: streamingDraft?.text ?? "" });
    resumeAfterUnclearAudio();
    return;
  }
  if (replyUnderWay) {
    // The caller talked over the reply: cut the audio, and never resume that message.
    bargedIn = true;
    if (guardTimer) clearTimeout(guardTimer);
    guardTimer = null;
    pendingTranscript = undefined;
    speakingConversation = false;
    speaker.stop();
    sealStream();
    set({ phase: "thinking", caption: "" });
  }
  // The caller's turn: a reply said as it was written ended with it.
  streamRunId = null;
  const turn = callTurn(thread, text);
  if (turn.kind === "enter_code") {
    pauseMic();
    set({ heard: "", caption: t`Hang up, then enter the code on screen.` });
    return;
  }
  const { botId, exchanges } = state;
  // Captured now: a call started while this is in flight must not re-attach the new feed
  // or commit this turn onto it. The same bot can be called again, so the bot id is not enough.
  const callFeed = feed;
  const turnCallId = callId;
  const turnSeq = ++turnSequence;
  const currentCall = () => state?.botId === botId && callId === turnCallId;
  const currentTurn = () => currentCall() && turnSequence === turnSeq && !botEndedCall;
  const closing = isFarewell(text);
  // An approval is only answered on screen, next to its details; a spoken reply would be refused.
  if (turn.kind === "approve_on_screen") {
    // The caption covers a card the call never read; once tapped, it must not pass for the reply.
    spokenMessageIds.add(turn.messageId);
    approvalRunId = turn.runId;
    decisions.abort();
    awaitingReply = true;
    if (closing) {
      hangUpAfterReply = true;
      pauseMic();
    }
    set({ heard: "", caption: t`Approve or deny it on screen.` });
    void listen();
    return;
  }
  if (conversation && closing) return endCall();
  approvalRunId = null;
  const signal = conversation && turn.kind !== "answer" ? decisions.start() : undefined;
  if (!signal) {
    decisions.abort();
    awaitedRunId = turn.kind === "answer" ? turn.runId : null;
    awaitingReply = true;
  }
  set({
    heard: streamingDraft?.text || text,
    phase: "thinking",
    ...(signal ? { caption: "" } : {}),
    exchanges: [...exchanges, { role: "user", text }],
  });
  if (closing) {
    hangUpAfterReply = true;
    pauseMic();
    // A second goodbye replaces this timer. Clear the previous one or it can
    // end the next call after this one has already hung up.
    if (hangUpTimer) clearTimeout(hangUpTimer);
    hangUpTimer = setTimeout(endCall, CALL_FAREWELL_TIMEOUT_MS);
  }
  let releasePendingSend: () => void = () => undefined;
  try {
    if (signal) {
      const decision = rpc.threads.callTurn(
        { botId, callId: turnCallId, turnId: newClientId(), text },
        { context: { spaceId: callSpaceId }, signal },
      );
      releasePendingSend = callSends.track(turnCallId, decision);
      void openMic();
      const result = await decision;
      decisions.finish(signal);
      // A previous utterance may have dispatched the only background job this call can have.
      if (result.kind === "delegated" && currentCall() && !botEndedCall) {
        decisions.remember(result.runId);
        if (currentTurn() || awaitedRunId === null) awaitedRunId = result.runId;
        conversationRunId = result.runId;
        awaitingReply = true;
      }
      if (!state || !currentTurn()) {
        if (currentCall()) reactToThread();
        return;
      }
      if (result.kind !== "legacy") {
        if (result.kind === "reply") {
          spokenMessageIds.add(result.messageId);
          if (!pendingCallSecretAsk(thread)) {
            speakingConversation = true;
            set({
              heard: streamingDraft?.text ?? "",
              exchanges: withBotSpeech(state.exchanges, result.text, false),
            });
            spokenMemory.remember(result.text);
            void speaker.speak(result.text, {
              botId,
              messageId: result.messageId,
              callId,
              spaceId: callSpaceId,
            });
            return;
          }
        }
        await listen();
        if (result.kind === "busy" && currentTurn() && state?.phase === "listening")
          set({ caption: t`The bot is still working on your last request.` });
        return;
      }
      // An explicit legacy response confirms the server did not commit this turn.
      conversation = false;
      awaitedRunId = null;
      awaitingReply = true;
      releasePendingSend();
    }
    const clientNonce = callClientNonce(turnCallId);
    const sendRequest =
      turn.kind === "answer"
        ? rpc.threads.answer({
            botId,
            runId: turn.runId,
            messageId: turn.messageId,
            answer: turn.answer,
            clientNonce,
          })
        : turn.kind === "follow_up"
          ? rpc.threads.followUp({ botId, text, clientNonce })
          : rpc.threads.send({ botId, clientNonce, text });
    releasePendingSend = callSends.track(turnCallId, sendRequest);
    const receipt = await sendRequest;
    if (!currentTurn()) return;
    if ("runId" in receipt) awaitedRunId = receipt.runId;
  } catch (error) {
    if (!currentTurn()) return;
    if (signal) decisions.finish(signal);
    else awaitingReply = false;
    set({ caption: errorText(error, t`Could not send that`) });
    void listen();
    return;
  } finally {
    releasePendingSend();
  }
  if (!currentTurn()) return;
  try {
    await callFeed?.load();
  } catch (error) {
    if (!currentTurn()) return;
    awaitingReply = false;
    set({ caption: errorText(error, t`Could not send that`) });
    void listen();
  }
}

/**
 * Interim results are the only signal that arrives while the caller is still talking.
 * A qualifying phrase that stands for INTERIM_BARGE_IN_MS stops the audio at once; the
 * dictation session keeps running, so its silence window finishes the utterance and
 * handleTranscript sends it as the next turn.
 */
function watchInterim(text: string) {
  if (state?.phase !== "speaking") return;
  interim.hear(text);
}

/**
 * Speak the bot's reply to the caller's latest turn. A call never speaks tool activity: the
 * card's phase indicator is the only feedback, so nothing talks over the caller.
 */
function reactToThread() {
  // Nothing is spoken before the call picks up, or over the bot's opening.
  if (!state || state.phase === "ringing") return;
  // The bot already said goodbye: neither its marker nor the work it files after it is spoken.
  if (botEndedCall) return;
  if (pendingCallSecretAsk(thread)) {
    pendingTranscript = undefined;
    pauseMic();
    set({ heard: "" });
  }
  const recoveredRunId = conversation && decisions.recoverRun(thread?.messages ?? [], callId);
  if (recoveredRunId) {
    conversationRunId = recoveredRunId;
    awaitedRunId ??= recoveredRunId;
    awaitingReply = true;
  }
  if (openingPending || decisions.pending || speakingConversation) return;
  if (conversationRunId && state.phase === "listening" && state.heard) return;
  // A turn sent back to listening mid-flight must not drop the reply it is waiting for.
  if (state.phase === "listening" && !awaitingReply) return;
  const { botId } = state;
  const messages = thread?.messages ?? [];
  // Only what the bot wrote after the caller's latest turn answers it. A run that stopped on a
  // card keeps its live progress message after the card; that is not a reply.
  const turnIndex = messages.findLastIndex((message) => message.role === "user");
  const replyRunId = approvalRunId ?? awaitedRunId;
  speakAsWritten(replyRunId, messages);
  const lastBot = (
    replyRunId && replyRunId === conversationRunId ? messages : messages.slice(turnIndex + 1)
  ).findLast(
    (message) =>
      message.role === "bot" &&
      !(conversation && message.callId === callId && !message.runId) &&
      !(message.id.startsWith("progress:") && replyFinished(message)) &&
      (!replyRunId || message.runId === replyRunId),
  );
  if (lastBot && !spokenMessageIds.has(lastBot.id) && replyFinished(lastBot)) {
    const text = speechFromBlocks(lastBot.blocks);
    const ask = lastBot.blocks.find((block) => block.kind === "ask" && block.status !== "answered");
    const secretAsk = ask && isSecretAskBlock(ask);
    const approvalAsk = ask && isApprovalAskBlock(ask);
    if (text) {
      // Never spoken again, interrupted or not.
      spokenMessageIds.add(lastBot.id);
      // An approval is answered on screen, which sends no turn: keep waiting for the reply
      // its run writes next.
      approvalRunId = approvalAsk ? (lastBot.runId ?? null) : null;
      awaitingReply = approvalRunId !== null;
      if (!awaitingReply && lastBot.runId === conversationRunId) {
        conversationRunId = null;
        awaitedRunId = null;
      }
      const streamed = Boolean(lastBot.runId && lastBot.runId === streamRunId);
      if (streamed) streamRunId = null;
      const rest = lastBot.runId ? replySpeech.finish(lastBot.runId, text, lastBot.id) : text;
      // What still plays of it is this message now, so tapping the message stops it.
      if (streamed) speaker.relabel(lastBot.id);
      set({
        heard: streamingDraft?.text ?? "",
        ...(rest ? { exchanges: withBotSpeech(state.exchanges, rest, streamed) } : {}),
      });
      spokenMemory.remember(text);
      const instruction = secretAsk
        ? t`Hang up first, then enter the code on screen.`
        : approvalAsk
          ? t`Approve or deny it on screen.`
          : ask
            ? t`Say yes or no, or answer in a sentence.`
            : "";
      const said = instruction ? (rest ? thenSay(rest, instruction) : instruction) : rest;
      const options = { botId, messageId: lastBot.id, callId };
      // The rest follows the sentences still playing; with nothing left, the turn ends once
      // they have played.
      if (!said) {
        if (!speaker.isSpeaking()) guardThenListen();
      } else if (streamed) void speaker.queue(said, options);
      else void speaker.speak(said, options);
      return;
    }
    if (!runActive(thread)) {
      spokenMessageIds.add(lastBot.id);
      awaitingReply = false;
      finishTurnWithoutReply();
    }
  }
  if (awaitingReply && replyRunId && finishedRunIds.has(replyRunId)) {
    awaitingReply = false;
    approvalRunId = null;
    awaitedRunId = null;
    if (replyRunId === conversationRunId) conversationRunId = null;
    set({ caption: errorText(thread?.run?.id === replyRunId ? thread.run.error : undefined) });
    finishTurnWithoutReply();
  }
}

function finishTurnWithoutReply() {
  if (!autoLanguage || streamRunId === null) {
    void listen();
    return;
  }
  streamRunId = null;
  if (!speaker.isSpeaking()) guardThenListen();
}

/**
 * Says each finished sentence of the reply while its run is still writing it, when the server
 * marks that text as the reply. Without the mark, the reply is said once it is whole.
 */
function speakAsWritten(runId: string | null, messages: readonly ThreadMessage[]) {
  if (!state || !runId || !awaitingReply || !runWorking(runId)) return;
  const sentences = replySpeech.take(messages, runId);
  if (!sentences) return;
  const continues = streamRunId === runId;
  streamRunId = runId;
  set({
    exchanges: withBotSpeech(state.exchanges, sentences, continues),
    heard: streamingDraft?.text ?? "",
  });
  spokenMemory.remember(sentences);
  // Until the reply lands as a message, the live message on screen is what is being read.
  void speaker
    .queue(sentences, { botId: state.botId, messageId: progressMessageId({ runId }), callId })
    .then(() => {
      // A failed clip may have gone unheard: the finished reply is said whole instead.
      if (speaker.state.error) replySpeech.forget(runId);
    });
}

/** The caller cut in: nothing more of the reply being written is said until it is whole. */
function sealStream() {
  if (streamRunId) replySpeech.seal(thread?.messages ?? [], streamRunId);
  streamRunId = null;
}

/** A reply is being said as it is written, and its run is still writing it. */
function replyStillWritten() {
  return streamRunId !== null && runWorking(streamRunId);
}

function runWorking(runId: string) {
  return !finishedRunIds.has(runId) && isRunWorking(callRunStatus(thread, runId));
}

/**
 * A reply is only whole once its own run stopped. Speaking a message the run is
 * still streaming clips it, and later updates of the same id never get a turn.
 */
function replyFinished(message: ThreadMessage) {
  const run = thread?.activeRuns?.find((run) => run.id === message.runId) ?? thread?.run;
  if (!run) return true;
  if (message.runId && message.runId !== run.id) return true;
  return !isRunWorking(run.status);
}

function runActive(snapshot: ThreadSnapshot | null) {
  return isRunWorking(snapshot?.run?.status);
}

/** One sentence after another, with a full stop only where the first has no ending of its own. */
function thenSay(first: string, next: string): string {
  return /[.!?…]["'”’)\]]*\s*$/.test(first) ? `${first.trimEnd()} ${next}` : `${first}. ${next}`;
}
