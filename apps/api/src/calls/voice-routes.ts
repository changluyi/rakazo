import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { OpenVoiceStream } from "@rakazo/adapters";
import {
  createVoiceStreamSocket,
  openStreamingTranscription,
  savedStreamingTranscription,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { VOICE_STREAM_PATH, VoiceStreamParametersSchema } from "@rakazo/contracts";
import { deadlineSignal, withAbort } from "@rakazo/core";
import { retryWhileDatabaseUnavailable, runAsTenant, SpacePausedError } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { Hono } from "hono";
import { isTrustedOrigin } from "../auth/trusted-origins.js";
import type { AppEnv } from "../env.js";
import { hasVoiceEndpointConsent } from "../voice/credential-consent.js";
import type { VoiceDeps } from "./voice.js";
import { loadDefaultVoiceCredential } from "./voice.js";
import { mountVoiceHttpRoutes } from "./voice-http-routes.js";

type Authenticate = (
  request: Request,
  spaceId?: string | null,
  disableRefresh?: boolean,
) => Promise<Actor | null>;
type Upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
export type VoiceStreamChanges = ReturnType<typeof createVoiceStreamChanges>;

export function createVoiceStreamChanges(realtime: Pick<RealtimeFanout, "publish" | "subscribe">) {
  const topic = (userId: string) => `voice-stream:${userId}`;
  return {
    subscribe: (userId: string, changed: () => void) => realtime.subscribe(topic(userId), changed),
    publish: (userId: string) =>
      bestEffort(
        "publish realtime voice change",
        retryWhileDatabaseUnavailable(() => realtime.publish(topic(userId), "changed"), {
          source: "realtime voice change",
          waitMs: 1_500,
        }),
      ),
  };
}

export function mountVoiceRoutes(
  app: Hono,
  deps: VoiceDeps & { env: AppEnv },
  authenticate: Authenticate,
  {
    signal,
    otherUpgrade,
    changes,
  }: { signal: AbortSignal; otherUpgrade?: Upgrade; changes: VoiceStreamChanges },
): Upgrade | undefined {
  const { env } = deps;
  mountVoiceHttpRoutes(app, deps, (c) => authenticate(c.req.raw), env);
  if (!env.phoneCallsEnabled) return otherUpgrade;

  const live = createVoiceStreamSocket({
    signal,
    async authorize(request, parameters, signal, connectionSignal) {
      const { origin, cookie, "sec-fetch-site": site } = request.headers;
      if (site && site !== "same-origin") return 403;
      if (!origin || !/^https?:\/\//.test(origin) || !isTrustedOrigin(origin, env)) return 403;
      if (!cookie) return 401;
      const query = VoiceStreamParametersSchema.safeParse(Object.fromEntries(parameters));
      if (!query.success) return 400;

      const { botId, spaceId, language } = query.data;
      const authRequest = new Request(new URL(VOICE_STREAM_PATH, origin), {
        headers: { cookie },
        signal,
      });
      const actor = await authenticate(authRequest, spaceId, true).catch((error: unknown) => {
        if (error instanceof SpacePausedError) return 403 as const;
        throw error;
      });
      if (actor === 403) return actor;
      if (!actor) return 401;
      return runAsTenant(actor, async () => {
        const bot = await deps.prisma.bot.findFirst({
          where: { id: botId, spaceId: actor.spaceId, archivedAt: null },
          select: { id: true },
        });
        if (!bot) return 404 as const;
        signal.throwIfAborted();
        return authorizeStreamingVoice(deps, actor, language, changes, signal, connectionSignal);
      });
    },
  });

  return (request, socket, head) => {
    if (request.url?.split("?", 1)[0] === VOICE_STREAM_PATH)
      live.handleUpgrade(request, socket, head);
    else if (otherUpgrade) otherUpgrade(request, socket, head);
    else socket.destroy();
  };
}

async function authorizedVoice(deps: VoiceDeps, actor: Actor, signal: AbortSignal) {
  const voice = await loadDefaultVoiceCredential(deps, actor, undefined, signal, "transcribe");
  if (!voice || voice.deployment) return 404 as const;
  const streaming = savedStreamingTranscription(voice.cred.provider, voice.apiKey);
  if (!streaming) return 404 as const;
  if (
    !(await hasVoiceEndpointConsent(deps.prisma, actor, voice.cred.provider, streaming.endpoint))
  ) {
    return 403 as const;
  }
  return streaming;
}

async function authorizeStreamingVoice(
  deps: VoiceDeps,
  actor: Actor,
  language: string | undefined,
  changes: VoiceStreamChanges,
  authSignal: AbortSignal,
  connectionSignal: AbortSignal,
) {
  let changeCount = 0;
  let recheck: (() => void) | undefined;
  // Subscribe before reading consent so a change during the upgrade cannot go unnoticed.
  const unsubscribe = await changes.subscribe(actor.userId, () => {
    changeCount++;
    recheck?.();
  });
  const lifetime = AbortSignal.any([authSignal, connectionSignal]);
  let watching = true;
  const stopWatching = () => {
    if (!watching) return;
    watching = false;
    lifetime.removeEventListener("abort", stopWatching);
    void bestEffort("stop watching realtime voice changes", unsubscribe());
  };
  lifetime.addEventListener("abort", stopWatching, { once: true });

  let authorized = false;
  try {
    lifetime.throwIfAborted();
    const checkedCount = changeCount;
    const streaming = await authorizedVoice(deps, actor, authSignal);
    if (typeof streaming === "number") return streaming;
    lifetime.throwIfAborted();
    authorized = true;
    const open: OpenVoiceStream = async (handlers, signal) => {
      let forwarding = true;
      const stillAllowed = async () => {
        const deadline = deadlineSignal(3_000, signal);
        const current = await withAbort(
          runAsTenant(actor, () => authorizedVoice(deps, actor, deadline)),
          deadline,
        );
        return (
          typeof current !== "number" &&
          streaming.endpoint === current.endpoint &&
          streaming.apiKey === current.apiKey
        );
      };
      if (checkedCount !== changeCount) {
        const beforeCheck = changeCount;
        if (!(await stillAllowed()) || beforeCheck !== changeCount) {
          throw new Error("Realtime voice authorization changed.");
        }
      }
      recheck = () => {
        // Pause forwarding while the change is checked, including a catch-up after LISTEN reconnects.
        forwarding = false;
        const beforeCheck = changeCount;
        void stillAllowed().then(
          (allowed) => {
            if (signal.aborted || beforeCheck !== changeCount) return;
            if (allowed) forwarding = true;
            else handlers.error();
          },
          () => {
            if (!signal.aborted && beforeCheck === changeCount) handlers.error();
          },
        );
      };
      const session = await openStreamingTranscription(
        { ...streaming, language },
        {
          ...handlers,
          partial(id, text) {
            if (forwarding) handlers.partial(id, text);
          },
          final(id, text) {
            if (forwarding) handlers.final(id, text);
          },
        },
        signal,
      );
      return {
        pushAudio(pcm) {
          if (forwarding) session.pushAudio(pcm);
        },
        close: session.close,
      };
    };
    return open;
  } finally {
    if (!authorized) stopWatching();
  }
}
