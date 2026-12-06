import { randomUUID } from "node:crypto";
import type { AdapterContext, DecisionResult } from "@rakazo/adapter-kit";
import {
  assertAllowedOpenAiCompatibleUrl,
  OPENAI_COMPATIBLE_VOICE_PROVIDER_ID,
  OpenAiCompatibleCallDecisionProvider,
  openRouterCallClassifier,
  parseOpenAiCompatibleVoiceSecret,
  VoiceProviderUnavailableError,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { AI_CONSENT_REQUIRED } from "@rakazo/contracts";
import {
  CALL_CLIENT_NONCE_PREFIX,
  ClientError,
  deadlineSignal,
  redactSecrets,
  speakable,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { hasVoiceEndpointConsent } from "../voice/credential-consent.js";
import type { VoiceDeps } from "./voice.js";
import { loadDefaultVoiceCredential } from "./voice.js";
import { answerCallQuestion, classifyCallQuestion } from "./voice-conversation.prompt.js";

const CALL_MODEL_TIMEOUT_MS = 5_000;
const CLASSIFIER_TIMEOUT_MS = 900;
const ROUTE_CONFIDENCE_FLOOR = 0.5;
const RECENT_MESSAGES = 8;
const HISTORY_MESSAGE_CHARS = 500;

type CallInput = { botId: string; threadId: string; callId: string; text: string };
type CallDecision = { kind: "legacy" } | { kind: "reply"; text: string } | { kind: "delegate" };

async function historyInCall(prisma: PrismaClient, actor: Actor, input: CallInput) {
  const prefix = `${CALL_CLIENT_NONCE_PREFIX}${input.callId}:`;
  const thread = { spaceId: actor.spaceId, botId: input.botId };
  const onCall = { threadId: input.threadId, thread, clientNonce: { startsWith: prefix } };
  const first = await prisma.message.findFirst({
    where: { ...onCall, role: "user" },
    orderBy: { seq: "asc" },
    select: { authorUserId: true },
  });
  if (!first) return [];
  if (first.authorUserId !== actor.userId) {
    throw new ClientError("CONFLICT", "This call belongs to a different caller.");
  }
  const ownInCall = { ...onCall, role: "user", authorUserId: actor.userId };
  const [routedTurns, runs] = await Promise.all([
    prisma.message.findMany({
      where: { ...ownInCall, clientNonce: { startsWith: `${prefix}routed-` } },
      orderBy: { seq: "desc" },
      take: RECENT_MESSAGES,
      select: { clientNonce: true },
    }),
    prisma.run.findMany({
      where: {
        spaceId: actor.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        userId: actor.userId,
        sourceMessage: ownInCall,
      },
      orderBy: { startedAt: "desc" },
      take: RECENT_MESSAGES,
      select: { id: true },
    }),
  ]);
  const messages = await prisma.message.findMany({
    where: {
      threadId: input.threadId,
      thread,
      OR: [
        { role: "user", authorUserId: actor.userId, clientNonce: { startsWith: prefix } },
        {
          role: "bot",
          botId: input.botId,
          OR: [
            { clientNonce: { in: routedTurns.map((turn) => `${turn.clientNonce}-reply`) } },
            { runId: { in: runs.map((run) => run.id) } },
          ],
        },
      ],
    },
    orderBy: { seq: "desc" },
    take: RECENT_MESSAGES,
    select: { id: true, role: true, blocks: true },
  });
  return messages.reverse().flatMap((message) => {
    const content = storedMessageBlocks(message)
      .flatMap((block) => (block.kind === "text" ? [block.text] : []))
      .join("\n")
      .trim()
      .slice(0, HISTORY_MESSAGE_CHARS);
    const role = message.role === "user" ? ("user" as const) : ("assistant" as const);
    return content ? [{ role, content }] : [];
  });
}

async function classifyWithOpenRouter(
  url: URL,
  key: string | undefined,
  state: { history: Awaited<ReturnType<typeof historyInCall>>; utterance: string },
  context: AdapterContext,
  fetch?: typeof globalThis.fetch,
): Promise<DecisionResult["answers"][string] | undefined> {
  const classifier = openRouterCallClassifier(url, key, fetch);
  if (!classifier) return;
  try {
    const result = await classifier.provider.decide(
      { model: classifier.model, state, questions: { call: classifyCallQuestion() } },
      { ...context, signal: deadlineSignal(CLASSIFIER_TIMEOUT_MS, context.signal) },
    );
    const answer = result.answers.call;
    return (answer?.confidence ?? 0) >= ROUTE_CONFIDENCE_FLOOR ? answer : undefined;
  } catch {
    context.signal.throwIfAborted();
  }
}

export async function decideCallConversation(
  deps: VoiceDeps & { modelConnectionFetch?: typeof globalThis.fetch },
  actor: Actor,
  input: CallInput,
  signal?: AbortSignal,
): Promise<CallDecision> {
  const active = deadlineSignal(CALL_MODEL_TIMEOUT_MS, signal);
  const voice = await loadDefaultVoiceCredential(deps, actor, undefined, active);
  if (!voice || voice.deployment || voice.cred.provider !== OPENAI_COMPATIBLE_VOICE_PROVIDER_ID) {
    return { kind: "legacy" };
  }
  const selected = parseOpenAiCompatibleVoiceSecret(voice.apiKey);
  if (!selected.conversationModel) return { kind: "legacy" };

  const allowPrivate = deps.env?.mcpAllowPrivateEndpoint === true;
  const endpoint = assertAllowedOpenAiCompatibleUrl(selected.baseUrl, { allowPrivate });
  if (!(await hasVoiceEndpointConsent(deps.prisma, actor, voice.cred.provider, endpoint.href))) {
    throw new ClientError("FORBIDDEN", AI_CONSENT_REQUIRED, "AI_CONSENT_REQUIRED");
  }
  const state = { history: await historyInCall(deps.prisma, actor, input), utterance: input.text };
  const operationId = `voice-conversation:${randomUUID()}`;
  const context: AdapterContext = {
    userId: actor.userId,
    spaceId: actor.spaceId,
    botId: input.botId,
    operationId,
    traceId: operationId,
    signal: active,
  };
  try {
    const classification = await classifyWithOpenRouter(
      endpoint,
      selected.apiKey,
      state,
      context,
      deps.modelConnectionFetch,
    );
    active.throwIfAborted();
    if (classification?.choice === "delegate") return { kind: "delegate" };

    const allowDelegation = !classification;
    const provider = new OpenAiCompatibleCallDecisionProvider({
      baseUrl: selected.baseUrl,
      apiKey: selected.apiKey,
      allowPrivateEndpoint: allowPrivate,
      allowDelegation,
      fetch: deps.modelConnectionFetch,
    });
    const result = await provider.decide(
      {
        model: selected.conversationModel,
        state,
        questions: { call: answerCallQuestion(allowDelegation) },
      },
      context,
    );
    active.throwIfAborted();
    if (result.answers.call?.choice === "delegate") return { kind: "delegate" };
    const text = speakable(
      redactSecrets(result.spokenReply ?? "", selected.apiKey ? [selected.apiKey] : []),
    );
    if (text) return { kind: "reply", text };
  } catch {
    signal?.throwIfAborted();
  }
  throw new VoiceProviderUnavailableError();
}
