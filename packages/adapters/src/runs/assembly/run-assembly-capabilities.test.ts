import { describe, expect, it } from "vitest";
import { PHONE_APP_USAGE_TOOL } from "../../devices/tools/phone-app-usage.tool-definition.js";
import { resolveRunCapabilities } from "./run-assembly-capabilities.js";

async function mainModelFor({
  voice = true,
  trigger = "user",
  startedAt = null,
  thinkingLevel = null,
  connectionThinkingLevel = null,
}: {
  voice?: boolean;
  trigger?: string;
  startedAt?: Date | null;
  thinkingLevel?: "high" | "off" | null;
  connectionThinkingLevel?: "high" | null;
} = {}) {
  const run = { trigger, userId: "owner", sourceMessageId: "message", startedAt, thinkingLevel };
  const hold = {
    run,
    takeover: { heldForTakeover: false, resumeCheckpoint: null },
    deps: {
      prisma: {
        message: {
          findUnique: async () => ({
            role: "user",
            clientNonce: voice ? "call:one:turn" : "chat",
          }),
        },
      },
      runtime: { describe: () => ({ capabilities: { scripted: false } }) },
    },
  };
  const capabilities = await resolveRunCapabilities(
    {} as Parameters<typeof resolveRunCapabilities>[0],
    hold as unknown as Parameters<typeof resolveRunCapabilities>[1],
    {
      saved: { storedTurnCheckpoint: false },
      records: {
        bot: { disabledBuiltinTools: [PHONE_APP_USAGE_TOOL], userId: "owner" },
        conversationRun: run,
        conversationThread: { groupId: null },
      },
      connected: { cloudAgentPromise: Promise.resolve(null) },
      thread: {},
      model: {
        runModelProvider: "fixture-provider",
        runModelId: "fixture-model",
        thinkingLevel,
        resolved: { thinkingLevel: connectionThinkingLevel },
      },
      computer: {},
    } as unknown as Parameters<typeof resolveRunCapabilities>[2],
  );
  return capabilities.mainRunModel;
}

describe("native call model effort", () => {
  it("uses low effort on the configured model for a new voice turn with no preference", async () => {
    await expect(mainModelFor()).resolves.toMatchObject({
      provider: "fixture-provider",
      id: "fixture-model",
      thinkingLevel: "low",
    });
  });

  it("keeps an explicit model-connection effort", async () => {
    await expect(mainModelFor({ connectionThinkingLevel: "high" })).resolves.toMatchObject({
      thinkingLevel: "high",
    });
  });

  it("keeps an explicit run effort", async () => {
    await expect(mainModelFor({ thinkingLevel: "off" })).resolves.toMatchObject({
      thinkingLevel: "off",
    });
  });

  it.each([
    ["a text turn", { voice: false }],
    ["a call-ended turn", { trigger: "call_end" }],
    ["a resumed voice turn", { startedAt: new Date("2026-12-05T00:00:00Z") }],
  ] as const)("keeps the default on %s", async (_name, options) => {
    await expect(mainModelFor(options)).resolves.toMatchObject({ thinkingLevel: null });
  });
});
