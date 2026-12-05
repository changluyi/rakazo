import { useLingui } from "@lingui/react/macro";
import { useNow } from "@rakazo/chat-ui/hooks";
import { liveCallCaptions } from "@rakazo/core";
import { BotAvatar, Button, cn, defaultBotAvatarValue } from "@rakazo/ui-web";
import { Captions, ChevronDown, Mic, MicOff, PhoneOff, Settings } from "lucide-react";
import { useId } from "react";
import { useNavigate, useParams } from "react-router-dom";
import type { CallState } from "../../lib/calls/call-session";
import {
  endCall,
  retryCallMicrophone,
  setCallMinimized,
  toggleMute,
  toggleTranscript,
  useCallSession,
} from "../../lib/calls/call-session";
import { useEventListener } from "../../lib/use-event-listener";
import { CallWindow } from "./CallWindow";

const BARS = [9, 15, 21, 15, 9];
const TRANSCRIPT_LINES = 4;
const EDITABLE = /^(?:input|textarea|select)$/i;

function callClock(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Whole seconds the call has been connected, ticking while it is. */
function useCallElapsed(call: CallState | null): number {
  const connectedAt = call?.connectedAt ?? null;
  const now = useNow(connectedAt === null ? null : 1000);
  return connectedAt === null ? 0 : Math.max(0, Math.floor((now - connectedAt) / 1000));
}

export function CallCard({ onSettings }: { onSettings: () => void }) {
  const { t } = useLingui();
  const call = useCallSession();
  const microphoneHelpId = useId();
  const elapsed = useCallElapsed(call);
  const navigate = useNavigate();
  const { botId } = useParams();
  const onCall = Boolean(call);
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const target = event.target as HTMLElement | null;
    if (target?.isContentEditable || EDITABLE.test(target?.tagName ?? "")) return;
    event.preventDefault();
    endCall();
  };
  useEventListener(onCall ? window : null, "keydown", onKey);
  if (!call || call.minimized) return null;
  const onBotScreen = botId === call.botId;
  const ringing = call.phase === "ringing";
  const recentExchanges = call.transcriptOpen ? call.exchanges.slice(-TRANSCRIPT_LINES) : [];
  const { caption, heard } = liveCallCaptions(call, recentExchanges.at(-1));
  const isSpeaking = call.phase === "speaking";
  const microphoneDenied = call.microphoneDenied;
  const visibleCaption = microphoneDenied && !isSpeaking ? "" : caption;
  const activity = isSpeaking
    ? t`Speaking`
    : call.phase === "thinking"
      ? t`Thinking`
      : microphoneDenied
        ? t`Microphone failed`
        : call.muted
          ? t`Muted`
          : call.transcribing
            ? t`Transcribing…`
            : t`Listening`;
  return (
    <CallWindow
      onKeyDown={(event) => onKey(event.nativeEvent)}
      data-testid="call-view"
      role="dialog"
      aria-label={t`Call with ${call.botName}`}
      className="fixed inset-0 z-50 flex flex-col bg-background px-5 pt-[max(env(safe-area-inset-top),12px)] pb-[max(env(safe-area-inset-bottom),24px)] md:inset-auto md:end-4 md:top-16 md:w-[360px] md:rounded-[22px] md:border md:border-border md:bg-card md:px-4 md:pt-2 md:pb-5 md:shadow-lg"
    >
      <div className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full text-muted-foreground"
          aria-label={t`Minimize call`}
          onClick={() => setCallMinimized(true)}
        >
          <ChevronDown />
        </Button>
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full text-muted-foreground"
          aria-label={t`Transcript`}
          aria-pressed={call.transcriptOpen}
          onClick={toggleTranscript}
        >
          <Captions />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full text-muted-foreground"
          aria-label={t`Settings`}
          onClick={onSettings}
        >
          <Settings />
        </Button>
      </div>

      <div className="relative flex flex-1 flex-col items-center justify-center gap-4 py-6 md:flex-none">
        <button
          type="button"
          aria-label={t`Open chat with ${call.botName}`}
          onClick={() => {
            if (!onBotScreen) navigate(`/app/${call.botId}`);
          }}
          className="relative grid size-32 place-items-center md:size-24"
        >
          {ringing ? (
            <span
              aria-hidden="true"
              className="absolute inset-0 animate-ping rounded-full border-2"
              style={{ borderColor: defaultBotAvatarValue(call.botColor) }}
            />
          ) : null}
          <BotAvatar
            avatarSet={call.botAvatarSet}
            color={call.botColor}
            identity={call.botId}
            size={96}
          />
        </button>
        <div className="flex flex-col items-center gap-1 text-center">
          <span className="text-heading1 font-semibold text-foreground md:text-heading2" dir="auto">
            {call.botName}
          </span>
          <span className="flex gap-2 text-body tabular-nums text-muted-foreground">
            {!ringing ? <span>{callClock(elapsed)}</span> : null}
            <span aria-live="polite">{ringing ? t`Calling…` : activity}</span>
          </span>
        </div>
        {!ringing && (!microphoneDenied || isSpeaking) ? (
          <div className="flex h-7 items-center gap-[4px]" aria-hidden="true">
            {BARS.map((height, index) => (
              <span
                key={`bar-${index + 1}`}
                className={cn(
                  "w-1 rounded-full",
                  call.phase === "speaking"
                    ? "animate-pulse bg-foreground"
                    : "animate-pulse bg-muted-foreground/50",
                )}
                style={{
                  height,
                  animationDelay: `${index * 90}ms`,
                  animationDuration: call.phase === "speaking" ? "600ms" : "1400ms",
                }}
              />
            ))}
          </div>
        ) : null}
      </div>

      {call.transcriptOpen || visibleCaption || heard || microphoneDenied ? (
        <div
          className={cn(
            "mb-4 flex flex-col gap-1.5 text-body",
            call.transcriptOpen ? "border-t border-border pt-2.5 leading-[1.45]" : "text-center",
          )}
        >
          {recentExchanges.map((exchange, index) => (
            <p
              key={`${exchange.role}-${index + 1}-${exchange.text.slice(0, 24)}`}
              className={cn(
                "truncate",
                exchange.role === "bot" ? "text-foreground" : "text-muted-foreground",
              )}
              dir="auto"
            >
              {exchange.text}
            </p>
          ))}
          {visibleCaption ? (
            <p
              className={cn(
                "wrap-anywhere text-foreground",
                call.phase === "speaking" && "line-clamp-2",
              )}
              dir="auto"
            >
              {visibleCaption}
            </p>
          ) : null}
          {heard ? (
            <p className="line-clamp-2 wrap-anywhere text-muted-foreground" dir="auto">
              {heard}
            </p>
          ) : null}
          {microphoneDenied ? (
            <p id={microphoneHelpId} className="text-muted-foreground">
              {t`Allow microphone access to call a bot.`}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="flex items-center justify-center gap-3">
        <Button
          variant={call.muted ? "default" : "secondary"}
          size="icon-lg"
          className="size-14 rounded-full md:size-12"
          aria-label={microphoneDenied ? t`Retry` : call.muted ? t`Unmute` : t`Mute`}
          aria-describedby={microphoneDenied ? microphoneHelpId : undefined}
          aria-pressed={microphoneDenied ? undefined : call.muted}
          onClick={microphoneDenied ? retryCallMicrophone : toggleMute}
        >
          {call.muted || microphoneDenied ? (
            <MicOff className="size-5" />
          ) : (
            <Mic className="size-5" />
          )}
        </Button>
        <Button
          variant="destructive"
          size="icon-lg"
          className="size-14 rounded-full md:size-12"
          aria-label={t`Hang up`}
          onClick={endCall}
        >
          <PhoneOff className="size-5" />
        </Button>
      </div>
    </CallWindow>
  );
}

/** Shown while the call window is minimized, so the call is never out of reach. */
export function CallReturnBar() {
  const { t } = useLingui();
  const call = useCallSession();
  const elapsed = useCallElapsed(call);
  if (!call?.minimized) return null;
  return (
    <button
      type="button"
      data-testid="call-return-bar"
      onClick={() => setCallMinimized(false)}
      className="app-no-drag flex min-h-10 w-full shrink-0 items-center justify-center gap-1.5 bg-success px-3 text-body font-medium text-background"
    >
      <span dir="auto">{t`Return to call with ${call.botName}`}</span>
      <span className="ms-1 tabular-nums">
        {call.phase === "ringing" ? t`Calling…` : callClock(elapsed)}
      </span>
    </button>
  );
}
