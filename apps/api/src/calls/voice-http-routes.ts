import { MAX_TRANSCRIBE_BYTES } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { SettingsScopeSchema } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import { runAsTenant } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import { readBoundedBody } from "../http/http-body.js";
import { crossSiteCookieRequest } from "../http/rpc-route.js";
import {
  decodeAudioBase64,
  optionalString,
  parseVoiceRequestBody,
} from "../voice/http-audio-input.js";
import { voiceHttpError } from "../voice/http-errors.js";
import type { VoiceDeps } from "./voice.js";
import { synthesizeVoice, transcribeVoice } from "./voice.js";

const SPEAK_TIMEOUT_MS = 60_000;
export const MAX_SPEAK_REQUEST_BYTES = 16 * 1024;
export const MAX_TRANSCRIBE_REQUEST_BYTES = 4 * Math.ceil(MAX_TRANSCRIBE_BYTES / 3) + 1024;

export function mountVoiceHttpRoutes(
  app: Hono,
  deps: VoiceDeps,
  authenticate: (c: Context) => Promise<Actor | null>,
  env: Parameters<typeof isTrustedOrigin>[1],
) {
  app.use("/api/voice/*", async (c, next) => {
    if (crossSiteCookieRequest(c.req.raw, env)) {
      return c.json({ error: "Request origin is not allowed." }, 403);
    }
    return next();
  });

  app.post("/api/voice/speak", async (c) => {
    const actor = await authenticate(c);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const raw = await readBoundedBody(c.req.raw, MAX_SPEAK_REQUEST_BYTES);
    if (raw === null) return c.json({ error: "Request body is too large." }, 413);
    const body = parseVoiceRequestBody(raw);
    try {
      const clip = await runAsTenant(actor, () =>
        synthesizeVoice(deps, actor, {
          text: String((body as { text?: unknown }).text ?? ""),
          callId: optionalString(body.callId)?.slice(0, 200),
          voiceId: optionalString((body as { voiceId?: unknown }).voiceId),
          botId: optionalString((body as { botId?: unknown }).botId),
          scope: SettingsScopeSchema.safeParse((body as { scope?: unknown }).scope).data,
          signal: deadlineSignal(SPEAK_TIMEOUT_MS, c.req.raw.signal),
        }),
      );
      // Copy into a fresh ArrayBuffer-backed view: DOM-lib BodyInit rejects
      // Uint8Array<ArrayBufferLike> since TS 5.7.
      return new Response(new Uint8Array(clip.bytes), {
        headers: {
          "content-type": clip.mimeType,
          "cache-control": "no-store",
          // Set only when the provider spoke with a voice other than the one asked for.
          ...(clip.voiceId ? { "x-voice-id": clip.voiceId } : {}),
        },
      });
    } catch (error) {
      return voiceHttpError(c, error);
    }
  });

  app.post("/api/voice/transcribe", async (c) => {
    const actor = await authenticate(c);
    if (!actor) return c.json({ error: "Unauthorized" }, 401);
    const raw = await readBoundedBody(c.req.raw, MAX_TRANSCRIBE_REQUEST_BYTES);
    if (raw === null) return c.json({ error: "Request body is too large." }, 413);
    const body = parseVoiceRequestBody(raw);
    const audioBase64 = String((body as { audioBase64?: unknown }).audioBase64 ?? "");
    const language = optionalString((body as { language?: unknown }).language);
    try {
      const audio = decodeAudioBase64(audioBase64);
      const result = await runAsTenant(actor, () =>
        transcribeVoice(deps, actor, {
          audio,
          mimeType: String((body as { mimeType?: unknown }).mimeType ?? "audio/webm"),
          language,
          callId: optionalString(body.callId)?.slice(0, 200),
          signal: c.req.raw.signal,
        }),
      );
      // A silent or unusable clip reaches the client as no words, with no error to report.
      if (!result.text.trim())
        getLogger().info("voice transcript empty", { bytes: audio.byteLength });
      return c.json({ text: result.text });
    } catch (error) {
      return voiceHttpError(c, error);
    }
  });
}
