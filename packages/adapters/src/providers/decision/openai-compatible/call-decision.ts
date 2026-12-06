import type {
  AdapterContext,
  DecisionProvider,
  DecisionRequest,
  DecisionResult,
} from "@rakazo/adapter-kit";
import { DecisionProviderError } from "@rakazo/adapter-kit";
import { normalizeOpenAiCompatibleBaseUrl } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { createOpenAiCompatibleFetch } from "../../../runtime/pi/models/pi-openai-compatible-provider.js";
import { readBodyCapped } from "../../../web/web-ssrf.js";
import { callDelegationTool } from "./call-decision.tool-definition.js";

const callState = z.object({
  history: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() })),
  utterance: z.string(),
});

const completion = z.object({
  model: z.string().optional(),
  choices: z.tuple([
    z.object({
      finish_reason: z.string(),
      message: z.object({
        content: z.string().nullish(),
        tool_calls: z
          .array(
            z.object({
              type: z.literal("function"),
              function: z.object({ name: z.string(), arguments: z.string() }),
            }),
          )
          .nullish(),
      }),
    }),
  ]),
});

/** SiliconFlow's hybrid Qwen3 models can opt out of reasoning on the conversational path. */
export function callModelParameters(endpoint: URL, model: string) {
  const hybridQwen3 = /^(?:Pro\/)?Qwen\/Qwen3-(?:0\.6B|1\.7B|4B|8B|14B|32B|30B-A3B|235B-A22B)$/;
  return endpoint.origin === "https://api.siliconflow.cn" &&
    endpoint.pathname === "/v1" &&
    hybridQwen3.test(model)
    ? { enable_thinking: false as const }
    : {};
}

export class OpenAiCompatibleCallDecisionProvider implements DecisionProvider {
  private readonly fetch: typeof globalThis.fetch;

  constructor(
    private readonly options: {
      baseUrl: string;
      apiKey?: string;
      allowPrivateEndpoint?: boolean;
      allowDelegation: boolean;
      fetch?: typeof globalThis.fetch;
    },
  ) {
    this.fetch = createOpenAiCompatibleFetch(options.fetch, undefined, {
      allowPrivate: options.allowPrivateEndpoint,
    });
  }

  async decide(
    request: DecisionRequest,
    context: AdapterContext,
  ): Promise<DecisionResult & { spokenReply?: string }> {
    const state = callState.parse(request.state);
    const question = request.questions.call;
    if (!question) throw new DecisionProviderError("invalid");
    context.signal.throwIfAborted();
    try {
      const endpoint = new URL(normalizeOpenAiCompatibleBaseUrl(this.options.baseUrl));
      const response = await this.fetch(`${endpoint.href}/chat/completions`, {
        method: "POST",
        signal: context.signal,
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: request.model,
          messages: [
            { role: "system", content: question.instructions },
            ...state.history,
            { role: "user", content: state.utterance },
          ],
          max_tokens: 180,
          ...callModelParameters(endpoint, request.model),
          ...(this.options.allowDelegation
            ? { tools: [callDelegationTool], tool_choice: "auto" }
            : {}),
        }),
      });
      if (!response.ok) {
        const body = response.body;
        if (body) void bestEffort("close call model response", body.cancel());
        throw new DecisionProviderError("unavailable");
      }
      const body = await readBodyCapped(response, 64_000, context.signal);
      const parsed = completion.safeParse(JSON.parse(new TextDecoder().decode(body)));
      if (!parsed.success) throw new DecisionProviderError("invalid_response");
      const [choice] = parsed.data.choices;
      const tools = choice.message.tool_calls ?? [];
      const tool = tools[0];
      const model = parsed.data.model ?? request.model;
      if (
        this.options.allowDelegation &&
        (choice.finish_reason === "tool_calls" || choice.finish_reason === "stop") &&
        tools.length === 1 &&
        tool?.function.name === callDelegationTool.function.name &&
        /^\{\s*\}$/.test(tool.function.arguments.trim()) &&
        Object.hasOwn(question.criteria, "delegate")
      ) {
        return { model, answers: { call: { type: "choice", choice: "delegate" } } };
      }
      const spokenReply = choice.message.content?.trim();
      if (
        tools.length === 0 &&
        choice.finish_reason === "stop" &&
        spokenReply &&
        Object.hasOwn(question.criteria, "reply")
      ) {
        return { model, answers: { call: { type: "choice", choice: "reply" } }, spokenReply };
      }
      throw new DecisionProviderError("invalid_response");
    } catch (error) {
      if (error instanceof DecisionProviderError) throw error;
      context.signal.throwIfAborted();
      throw new DecisionProviderError("unavailable");
    }
  }
}
