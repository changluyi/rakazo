import type { Actor } from "@rakazo/contracts";
import {
  CALL_CLIENT_NONCE_PREFIX,
  ClientError,
  callRequestClientNonce,
  isSecretAskBlock,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  loadMessageAuthor,
  SpaceDeletionInProgressError,
  spaceTakesWork,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "@rakazo/db";
import type { RouterDeps } from "../router.js";
import { loadWaitingAskMessages } from "../threads/thread-message-pages.js";

export function callMarkerClientNonce(callId: string): string {
  return `${CALL_CLIENT_NONCE_PREFIX}${callId}:marker`;
}

export function routedCallNoncePrefix(callId: string): string {
  return `${CALL_CLIENT_NONCE_PREFIX}${callId}:routed-`;
}

/** Prisma prefix filters use LIKE, including for ids allowed by older phone clients. */
export function callNonceStartsWith(prefix: string) {
  return { startsWith: prefix.replace(/[\\%_]/g, "\\$&") };
}

export class CallChiefBusyError extends ClientError {
  constructor() {
    super("CONFLICT", "The assistant is already working in this chat.");
  }
}

export async function callerUtterance(
  tx: Prisma.TransactionClient,
  threadId: string,
  callId: string,
  userId: string,
) {
  const first = await tx.message.findFirst({
    where: {
      threadId,
      role: "user",
      clientNonce: callNonceStartsWith(`${CALL_CLIENT_NONCE_PREFIX}${callId}:`),
    },
    orderBy: { seq: "asc" },
    select: { authorUserId: true },
  });
  if (first && first.authorUserId !== userId) {
    throw new ClientError("CONFLICT", "This call belongs to a different caller.");
  }
  return first;
}

export async function assertCallOpen(
  tx: Prisma.TransactionClient,
  threadId: string,
  callId: string,
  userId: string,
) {
  const closed = await tx.message.findUnique({
    where: { threadId_clientNonce: { threadId, clientNonce: callMarkerClientNonce(callId) } },
    select: { id: true },
  });
  if (closed) throw new ClientError("CONFLICT", "This call has ended.");
  const first = await callerUtterance(tx, threadId, callId, userId);
  if (first) return;
  // An incoming call already names its recipient before that person speaks.
  const request = await tx.message.findUnique({
    where: { threadId_clientNonce: { threadId, clientNonce: callRequestClientNonce(callId) } },
    select: { thread: { select: { userId: true } } },
  });
  if (request && request.thread.userId !== userId) {
    throw new ClientError("CONFLICT", "This call belongs to a different caller.");
  }
}

type CallResult =
  | { kind: "delegated"; runId: string }
  | { kind: "reply"; text: string; messageId: string }
  | { kind: "busy" };
type CallTurn = { botId: string; threadId: string; callId: string; turnId: string; text: string };

async function savedTurn(
  tx: Prisma.TransactionClient,
  actor: Actor,
  threadId: string,
  nonce: string,
): Promise<CallResult | undefined> {
  const messages = await tx.message.findMany({
    where: { threadId, clientNonce: { in: [nonce, `${nonce}-reply`] } },
    select: {
      id: true,
      clientNonce: true,
      runId: true,
      role: true,
      authorUserId: true,
      blocks: true,
    },
  });
  const user = messages.find((message) => message.clientNonce === nonce);
  if (!user) return;
  if (user.role !== "user" || user.authorUserId !== actor.userId) {
    throw new ClientError("CONFLICT", "This voice turn belongs to a different caller.");
  }
  if (user.runId) return { kind: "delegated", runId: user.runId };
  const reply = messages.find(
    (message) => message.role === "bot" && message.clientNonce === `${nonce}-reply`,
  );
  if (!reply) return { kind: "busy" };
  const block = storedMessageBlocks(reply).find((entry) => entry.kind === "text");
  if (!block) throw new ClientError("CONFLICT", "This voice reply is no longer available.");
  return { kind: "reply", messageId: reply.id, text: block.text };
}

export async function routedCallTurn(
  deps: RouterDeps,
  actor: Actor,
  input: CallTurn,
  {
    decide,
    delegate,
    signal,
  }: {
    decide: () => Promise<
      { kind: "legacy" } | { kind: "reply"; text: string } | { kind: "delegate" }
    >;
    delegate: (nonce: string) => Promise<{ runId: string }>;
    signal?: AbortSignal;
  },
) {
  const { threadId, callId, botId } = input;
  const nonce = `${routedCallNoncePrefix(callId)}${input.turnId}`;
  const existing = await savedTurn(deps.prisma, actor, threadId, nonce);
  if (existing) return existing;
  await assertCallOpen(deps.prisma, threadId, callId, actor.userId);
  const asks = await loadWaitingAskMessages(deps.prisma, threadId);
  if (
    asks.some((message) =>
      message.blocks.some(
        (block) => block.kind === "ask" && block.status !== "answered" && isSecretAskBlock(block),
      ),
    )
  ) {
    throw new ClientError("CONFLICT", "Hang up, then enter the code on screen.");
  }
  const decision = await decide();
  if (decision.kind === "legacy") return decision;
  signal?.throwIfAborted();
  if (decision.kind === "delegate") {
    try {
      const { runId } = await delegate(nonce);
      return { kind: "delegated", runId } as const;
    } catch (error) {
      // A concurrent replay may have committed a different model decision.
      const winner = await savedTurn(deps.prisma, actor, threadId, nonce);
      if (winner) return winner;
      if (!(error instanceof CallChiefBusyError)) throw error;
    }
  }
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(async (tx) => {
      if (!(await spaceTakesWork(tx, actor.spaceId))) throw new SpaceDeletionInProgressError();
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
      const replay = await savedTurn(tx, actor, threadId, nonce);
      if (replay) return { result: replay };
      await assertCallOpen(tx, threadId, callId, actor.userId);
      signal?.throwIfAborted();
      const blocks = [{ kind: "text" as const, text: input.text }];
      const user = await createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        authorUserId: actor.userId,
        clientNonce: nonce,
        blocks,
      });
      const author = await loadMessageAuthor(tx, actor.userId);
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        botId,
        threadId,
        type: "thread.message.created",
        payload: { messageId: user.id, role: "user", seq: user.seq, author, callId, blocks },
      });
      if (decision.kind !== "reply") return { result: { kind: "busy" } as const, seq: event.seq };
      const replyBlocks = [{ kind: "text" as const, text: decision.text }];
      const message = await createThreadMessageInTransaction(tx, {
        threadId,
        botId,
        role: "bot",
        clientNonce: `${nonce}-reply`,
        blocks: replyBlocks,
      });
      const replyEvent = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        botId,
        threadId,
        type: "thread.message.created",
        payload: {
          messageId: message.id,
          role: "bot",
          seq: message.seq,
          callId,
          blocks: replyBlocks,
        },
      });
      return {
        result: { kind: "reply", text: decision.text, messageId: message.id } as const,
        seq: replyEvent.seq,
      };
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
  if (committed.seq !== undefined) await deps.events.notify(threadId, committed.seq);
  return committed.result;
}
