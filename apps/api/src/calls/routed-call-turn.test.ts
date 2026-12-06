import type { Actor, MessageBlock } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import type { ThreadTarget } from "../threads/thread-target.js";
import { sendThreadMessage } from "../threads/thread-target.js";
import { CallChiefBusyError, routedCallTurn } from "./routed-call-turn.js";

const actor = { userId: "caller", spaceId: "space" } as Actor;
const input = {
  threadId: "thread",
  botId: "bot",
  callId: "call-1",
  turnId: "turn-1",
  text: "Hello",
};

function world() {
  type Row = {
    id: string;
    role: string;
    blocks: MessageBlock[];
    clientNonce: string;
    authorUserId?: string;
  };
  const rows: Row[] = [];
  const tx = {
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 0),
    space: { findUnique: async () => null },
    user: { findMany: async () => [actor] },
    thread: {
      update: async () => ({
        nextMessageSeq: rows.length + 1,
        nextEventSeq: rows.length + 1,
        spaceId: actor.spaceId,
      }),
    },
    run: { findMany: vi.fn().mockResolvedValue([]) },
    event: { create: vi.fn(async () => ({ seq: rows.length })) },
    message: {
      findFirst: vi.fn(async (): Promise<{ authorUserId: string } | null> => null),
      findMany: async ({ where }: { where: { clientNonce: { in: string[] } } }) =>
        rows.filter((row) => where.clientNonce.in.includes(row.clientNonce)),
      findUnique: vi.fn(async (): Promise<{ id: string } | null> => null),
      create: async ({ data }: { data: Omit<Row, "id"> & { seq: number } }) => {
        const row = { ...data, id: `msg-${rows.length + 1}` };
        rows.push(row);
        return row;
      },
    },
  };
  const deps = {
    prisma: { ...tx, $transaction: (write: (client: typeof tx) => unknown) => write(tx) },
    events: { notify: vi.fn(async () => {}) },
  } as unknown as RouterDeps;
  return { deps, tx, rows };
}

describe("routed call receipts", () => {
  it.each(["running", "waiting_input"])(
    "refuses a new delegation while a %s run holds the chat",
    async (status) => {
      const { deps, tx, rows } = world();
      tx.run.findMany.mockResolvedValue([
        { id: "old-run", trigger: "user", status, userId: actor.userId },
      ]);
      const target = {
        kind: "bot",
        botId: input.botId,
        threadId: input.threadId,
        bot: { computer: null },
      } as ThreadTarget;
      await expect(
        sendThreadMessage(deps, actor, target, {
          text: "stop",
          clientNonce: "call:call-1:routed-turn-2",
          routedCall: { callId: input.callId },
        }),
      ).rejects.toBeInstanceOf(CallChiefBusyError);
      expect(rows).toHaveLength(0);
    },
  );

  it("saves and replays the exact exchange without starting a Chief run", async () => {
    const { deps, rows } = world();
    const decide = vi.fn(async () => ({ kind: "reply" as const, text: "Hi!" }));
    const delegate = vi.fn();
    const call = () => routedCallTurn(deps, actor, input, { decide, delegate });
    await expect(call()).resolves.toEqual({ kind: "reply", messageId: "msg-2", text: "Hi!" });
    await expect(call()).resolves.toEqual({ kind: "reply", messageId: "msg-2", text: "Hi!" });
    expect(rows.map((row) => [row.role, row.blocks])).toEqual([
      ["user", [{ kind: "text", text: "Hello" }]],
      ["bot", [{ kind: "text", text: "Hi!" }]],
    ]);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(delegate).not.toHaveBeenCalled();
  });

  it("keeps the original busy receipt when the caller retries after Chief is free", async () => {
    const { deps, rows } = world();
    const decide = vi.fn(async () => ({ kind: "delegate" as const }));
    const delegate = vi
      .fn()
      .mockRejectedValueOnce(new CallChiefBusyError())
      .mockResolvedValue({ runId: "other" });
    const call = () => routedCallTurn(deps, actor, input, { decide, delegate });
    await expect(call()).resolves.toEqual({ kind: "busy" });
    await expect(call()).resolves.toEqual({ kind: "busy" });
    expect(delegate).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
  });

  it("rejects a turn when hang-up committed during model inference", async () => {
    const { deps, tx, rows } = world();
    const decide = async () => {
      tx.message.findUnique.mockResolvedValue({ id: "marker" });
      return { kind: "reply" as const, text: "Hi!" };
    };
    await expect(
      routedCallTurn(deps, actor, input, { decide, delegate: vi.fn() }),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(rows).toHaveLength(0);
  });

  it("rechecks who owns the call under the write lock after inference", async () => {
    const { deps, tx, rows } = world();
    const decide = async () => {
      tx.message.findFirst.mockResolvedValue({ authorUserId: "another-member" });
      return { kind: "reply" as const, text: "Hi!" };
    };
    await expect(routedCallTurn(deps, actor, input, { decide, delegate: vi.fn() })).rejects.toThrow(
      "different caller",
    );
    expect(rows).toHaveLength(0);
  });
});
