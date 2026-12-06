import { ConnectionSetupError } from "../integrations/connection-setup-error.js";
import { normalizeOpenAiCompatibleBaseUrl } from "./openai-compatible-ui.js";
import type { VoiceCatalogEntry, VoiceCredential } from "./voice.js";
import { MIN_VOICE_API_KEY_LENGTH } from "./voice.js";

const CONNECTION_FIELDS = [
  "speechModel",
  "baseUrl",
  "ttsModel",
  "sttModel",
  "conversationModel",
  "sttBaseUrl",
  "streamingEndpoint",
  "transcriptionVocabulary",
] as const;

export type VoiceDraftField = "voiceId" | (typeof CONNECTION_FIELDS)[number];
type VoiceConnectionDraft = Record<
  | Exclude<(typeof CONNECTION_FIELDS)[number], "conversationModel">
  | "apiKey"
  | "sttApiKey"
  | "streamingApiKey",
  string | undefined
> & { conversationModel?: string };

export function remainingVoiceDraftEdits(
  edited: ReadonlySet<VoiceDraftField>,
  sent: VoiceConnectionDraft,
  current: VoiceConnectionDraft,
): Set<VoiceDraftField> {
  const remaining = new Set(edited);
  for (const field of CONNECTION_FIELDS) {
    if (current[field] === sent[field]) remaining.delete(field);
  }
  // Keep new keys and vocabulary with the endpoints they were entered for.
  const vocabularyChanged = current.transcriptionVocabulary !== sent.transcriptionVocabulary;
  if (
    vocabularyChanged ||
    current.apiKey !== sent.apiKey ||
    current.conversationModel !== sent.conversationModel
  )
    remaining.add("baseUrl");
  if (vocabularyChanged || current.sttApiKey !== sent.sttApiKey) remaining.add("sttBaseUrl");
  if (current.streamingApiKey !== sent.streamingApiKey) remaining.add("streamingEndpoint");
  return remaining;
}

/** An untouched realtime connection stays saved, while an erased address clears it. */
export function streamingVoiceConnectionInput(
  edited: ReadonlySet<VoiceDraftField>,
  endpoint: string,
  apiKey: string,
): { streamingEndpoint?: string; streamingApiKey?: string } {
  if (!edited.has("streamingEndpoint")) return {};
  const streamingEndpoint = endpoint.trim();
  const streamingApiKey = apiKey.trim();
  return {
    streamingEndpoint,
    ...(streamingEndpoint && streamingApiKey ? { streamingApiKey } : {}),
  };
}

/** Offers a Models connection or sign-in and omits the connection that already serves voice. */
export function voiceConnectionForm(input: {
  entry:
    | Pick<
        VoiceCatalogEntry,
        "id" | "keyless" | "serverEndpoint" | "modelConnections" | "modelSignIn"
      >
    | undefined;
  credential:
    | (Pick<VoiceCredential, "hasKey" | "modelCredentialId"> &
        Partial<Pick<VoiceCredential, "endpoint">>)
    | undefined;
  apiKey: string;
  baseUrl: string;
}): {
  linked: boolean;
  /** The key form can be sent. */
  canConnect: boolean;
  serverEndpoint: boolean;
  minKeyLength: number;
  modelConnections: { id: string; label: string }[];
  modelSignIn: string | undefined;
} {
  const typedKey = input.apiKey.trim();
  const serverEndpoint = input.entry?.serverEndpoint ?? Boolean(input.credential?.endpoint);
  const minKeyLength = input.entry?.keyless || serverEndpoint ? 0 : MIN_VOICE_API_KEY_LENGTH;
  const canConnect =
    Boolean(input.entry?.keyless) ||
    (serverEndpoint ? Boolean(input.baseUrl.trim()) : typedKey.length >= minKeyLength);
  const choices = input.entry?.modelConnections ?? [];
  const bound = input.credential?.modelCredentialId;
  const linked =
    input.credential?.hasKey === false &&
    (bound ? choices.some((choice) => choice.id === bound) : choices.length > 0);
  let modelConnections = choices;
  if (linked && bound) modelConnections = choices.filter((choice) => choice.id !== bound);
  // A legacy link uses the preferred connection, so offer explicit choices if there are several.
  if (linked && !bound && choices.length === 1) modelConnections = [];
  return {
    linked,
    canConnect,
    serverEndpoint,
    minKeyLength,
    modelConnections,
    modelSignIn: choices.length ? undefined : input.entry?.modelSignIn,
  };
}

/** The saved vocabulary belongs to the server that receives the recording. */
export function savedVoiceTranscriptionVocabulary(
  credential:
    | Pick<VoiceCredential, "endpoint" | "sttEndpoint" | "transcriptionVocabulary">
    | undefined,
  baseUrl: string,
  sttBaseUrl: string,
): string {
  if (!credential?.transcriptionVocabulary) return "";
  const savedEndpoint = credential.sttEndpoint || credential.endpoint;
  try {
    return normalizeOpenAiCompatibleBaseUrl(sttBaseUrl.trim() || baseUrl) === savedEndpoint
      ? credential.transcriptionVocabulary
      : "";
  } catch (error) {
    // The user may still be typing the address.
    if (error instanceof ConnectionSetupError) return "";
    throw error;
  }
}

export function selectVoiceProvider(
  catalog: VoiceCatalogEntry[],
  ...preferred: (string | null | undefined)[]
): string {
  return preferred.find((id) => catalog.some((entry) => entry.id === id)) ?? catalog[0]?.id ?? "";
}

/** Open Voice settings can be refreshed again before a previous read has settled. */
export function observeVoiceSettingsRead(
  read: Promise<void>,
  options: {
    isCurrent: () => boolean;
    isCancelled: (error: unknown) => boolean;
    bestEffort: (label: string, attempt: Promise<unknown>) => Promise<unknown>;
    onError: (error: unknown) => void;
    onSettled: () => void;
  },
): void {
  void read
    .catch((error: unknown) => {
      if (options.isCancelled(error)) return;
      if (options.isCurrent()) options.onError(error);
      else return options.bestEffort("read superseded voice settings", Promise.reject(error));
    })
    .finally(() => {
      if (options.isCurrent()) options.onSettled();
    });
}
