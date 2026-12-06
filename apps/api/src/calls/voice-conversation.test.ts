import type { Actor } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decideCallConversation } from "./voice-conversation.js";

const actor = { userId: "caller", spaceId: "space" } as Actor;
const input = { threadId: "chat", botId: "bot", callId: "call", text: "换一个话题。" };

function setup({
  model = "small-chat",
  caller = actor.userId,
  consent = true,
  baseUrl = "http://127.0.0.1:4123/v1",
  response = () =>
    Response.json({ choices: [{ finish_reason: "stop", message: { content: "好。" } }] }),
}: {
  model?: string;
  caller?: string;
  consent?: boolean;
  baseUrl?: string;
  response?: () => Response;
} = {}) {
  const fetcher = vi.fn<typeof fetch>(async () => response());
  const locateCall = vi.fn().mockResolvedValue({ authorUserId: caller });
  const storedVoice = {
    kind: "openai_compatible",
    baseUrl,
    apiKey: "fixture-key",
    conversationModel: model,
  };
  const deps = {
    env: { mcpAllowPrivateEndpoint: true },
    modelConnectionFetch: fetcher,
    prisma: {
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      userVoicePreference: {
        findFirst: vi.fn().mockResolvedValue({
          credential: {
            secretId: "voice-secret",
            provider: "openai-compatible",
            userId: actor.userId,
          },
        }),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({ id: "voice-secret", ciphertext: "encrypted" }),
      },
      aiDataConsent: {
        findFirst: vi.fn().mockResolvedValue(consent ? { recipientKey: "granted" } : null),
      },
      message: { findFirst: locateCall, findMany: vi.fn().mockResolvedValue([]) },
      run: { findMany: vi.fn().mockResolvedValue([]) },
    },
    secrets: { load: vi.fn().mockResolvedValue(JSON.stringify(storedVoice)) },
  } as unknown as Parameters<typeof decideCallConversation>[0];
  return { deps, fetcher, locateCall };
}

afterEach(() => vi.unstubAllEnvs());

describe("deciding a call turn", () => {
  it("preserves the original phone behavior only when a conversation model was omitted", async () => {
    const { deps, fetcher } = setup({ model: "" });
    await expect(decideCallConversation(deps, actor, input)).resolves.toEqual({ kind: "legacy" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("checks recipient consent before reading call history or sending it", async () => {
    const { deps, fetcher, locateCall } = setup({ consent: false });
    await expect(decideCallConversation(deps, actor, input)).rejects.toMatchObject({
      code: "AI_CONSENT_REQUIRED",
    });
    expect(locateCall).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not disclose a call opened by a different user", async () => {
    const { deps, fetcher } = setup({ caller: "other-member" });
    await expect(decideCallConversation(deps, actor, input)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("returns a direct answer using the selected phone model", async () => {
    const { deps, fetcher } = setup();
    await expect(decideCallConversation(deps, actor, input)).resolves.toEqual({
      kind: "reply",
      text: "好。",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("surfaces a provider outage without implicitly delegating", async () => {
    const { deps, fetcher } = setup({
      response: () => new Response("unavailable", { status: 503 }),
    });
    await expect(decideCallConversation(deps, actor, input)).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("uses Decisions when the selected connection is OpenRouter's official endpoint", async () => {
    vi.stubEnv("RAKAZO_MODEL_PROVIDER_ALLOWLIST", "");
    vi.stubEnv("RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC", "1");
    const { deps, fetcher } = setup({
      baseUrl: "https://openrouter.ai/api/v1",
      response: () =>
        Response.json({
          answers: { call: { type: "choice", choice: "delegate", confidence: 0.9 } },
        }),
    });
    await expect(decideCallConversation(deps, actor, input)).resolves.toEqual({ kind: "delegate" });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      "https://openrouter.ai/api/alpha/decisions",
      expect.objectContaining({ redirect: "error" }),
    );
  });
});
