import * as z from "zod";
import { Id } from "../ids.js";

export { VOICE_STREAM_PATH } from "./voice-stream-path.js";
export const VOICE_STREAM_SAMPLE_RATE = 16_000;
export const VOICE_STREAM_MAX_FRAME_BYTES = 8_192;

export const VoiceStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("error") }),
  z.object({ type: z.literal("partial"), id: z.string(), text: z.string() }),
  z.object({ type: z.literal("final"), id: z.string(), text: z.string() }),
]);
export type VoiceStreamEvent = z.infer<typeof VoiceStreamEventSchema>;

export const VoiceStreamParametersSchema = z.object({
  callId: Id.max(200),
  botId: Id.max(200),
  spaceId: Id.max(200).optional(),
  language: z.string().max(48).optional(),
});
