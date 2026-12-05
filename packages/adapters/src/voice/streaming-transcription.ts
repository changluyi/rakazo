import { parseOpenAiCompatibleVoiceSecret } from "../providers/voice/openai-compatible/openai-compatible-voice.js";
import { knownVoiceProvider } from "./voice-providers.js";
import type { VoiceStreamHandlers } from "./voice-stream-socket.js";

export async function normalizeStreamingTranscriptionEndpoint(endpoint: string) {
  if (!endpoint.trim()) return "";
  const { validateQwenRealtimeAsrEndpoint } = await import(
    "../providers/voice/qwen-realtime-asr/qwen-realtime-asr.js"
  );
  return validateQwenRealtimeAsrEndpoint(endpoint);
}

export function savedStreamingTranscription(provider: string, plaintext: string) {
  if (!knownVoiceProvider(provider)?.customEndpoints) return undefined;
  const { streamingEndpoint, streamingApiKey } = parseOpenAiCompatibleVoiceSecret(plaintext);
  if (streamingEndpoint && streamingApiKey) {
    return { endpoint: streamingEndpoint, apiKey: streamingApiKey };
  }
  return undefined;
}

export async function openStreamingTranscription(
  input: { endpoint: string; apiKey: string; language?: string },
  handlers: VoiceStreamHandlers,
  signal: AbortSignal,
) {
  const { openQwenRealtimeAsr } = await import(
    "../providers/voice/qwen-realtime-asr/qwen-realtime-asr.js"
  );
  return openQwenRealtimeAsr(input, handlers, signal);
}
