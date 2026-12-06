import type { AdapterContext, DecisionRequest } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { callModelParameters, OpenAiCompatibleCallDecisionProvider } from "./call-decision.js";

const request = {
  model: "small-chat",
  state: {
    history: [{ role: "user", content: "刚才聊到上海。" }],
    utterance: "换一个话题。",
  },
  questions: {
    call: {
      type: "choice",
      instructions: "Answer the latest caller, or delegate a clear request for tools.",
      criteria: { reply: "Say a short answer", delegate: "Hand over the task" },
    },
  },
} satisfies DecisionRequest;

function context(): AdapterContext {
  return {
    userId: "user",
    spaceId: "space",
    botId: "bot",
    operationId: "operation",
    traceId: "trace",
    signal: new AbortController().signal,
  };
}

function tool(name = "delegate_call_task", argumentsText = "{}") {
  return { type: "function", function: { name, arguments: argumentsText } };
}

function setup(message: object, reason: string, allowDelegation = true) {
  const fetcher = vi.fn<typeof fetch>(async () => {
    return Response.json({ choices: [{ finish_reason: reason, message }] });
  });
  const provider = new OpenAiCompatibleCallDecisionProvider({
    baseUrl: "http://127.0.0.1:4123/v1",
    apiKey: "fixture-key",
    allowPrivateEndpoint: true,
    allowDelegation,
    fetch: fetcher,
  });
  return { fetcher, provider };
}

describe("compatible call decisions", () => {
  it("opts out of thinking only for the covered hybrid models on SiliconFlow", () => {
    const siliconFlow = new URL("https://api.siliconflow.cn/v1");
    expect(callModelParameters(siliconFlow, "Qwen/Qwen3-8B")).toEqual({ enable_thinking: false });
    expect(callModelParameters(siliconFlow, "Qwen/Qwen3-VL-30B-A3B-Thinking")).toEqual({});
    expect(callModelParameters(new URL("https://speech.example.test/v1"), "Qwen/Qwen3-8B")).toEqual(
      {},
    );
  });

  it("returns direct speech in one model request without a provider-specific reasoning toggle", async () => {
    const { provider, fetcher } = setup({ content: "好，你想聊些什么？" }, "stop");
    await expect(provider.decide(request, context())).resolves.toMatchObject({
      answers: { call: { choice: "reply" } },
      spokenReply: "好，你想聊些什么？",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe("http://127.0.0.1:4123/v1/chat/completions");
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "small-chat",
      messages: [
        { role: "system", content: request.questions.call.instructions },
        ...request.state.history,
        { role: "user", content: request.state.utterance },
      ],
      max_tokens: 180,
      tools: [
        expect.objectContaining({
          function: expect.objectContaining({ name: "delegate_call_task" }),
        }),
      ],
      tool_choice: "auto",
    });
  });

  it("accepts only the named tool without model-written delegation data", async () => {
    const { provider } = setup({ content: null, tool_calls: [tool()] }, "tool_calls");
    await expect(provider.decide(request, context())).resolves.toEqual({
      model: "small-chat",
      answers: { call: { type: "choice", choice: "delegate" } },
    });
  });

  it.each([
    ["unknown tool", [tool("send_message")], "tool_calls"],
    ["model-controlled arguments", [tool(undefined, '{"text":"different request"}')], "tool_calls"],
    ["parallel tool calls", [tool(), tool()], "tool_calls"],
    ["truncated tool output", [tool()], "length"],
  ])("rejects %s instead of dispatching", async (_label, tools, finishReason) => {
    const { provider } = setup({ content: null, tool_calls: tools }, finishReason);
    await expect(provider.decide(request, context())).rejects.toMatchObject({
      kind: "invalid_response",
    });
  });

  it("uses a tool-less request when only a spoken answer is allowed", async () => {
    const { provider, fetcher } = setup({ content: "你是指哪一个？" }, "stop", false);
    await expect(provider.decide(request, context())).resolves.toMatchObject({
      spokenReply: "你是指哪一个？",
    });
    const payload = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(payload).not.toHaveProperty("tools");
    expect(payload).not.toHaveProperty("tool_choice");
  });
});
