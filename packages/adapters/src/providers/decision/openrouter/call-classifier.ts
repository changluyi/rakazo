import {
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../../../models/model-provider-allowlist.js";
import { openRouterDecisionModel } from "./decision-model.js";

/** A compatible voice credential can call Decisions on its own gateway only. */
export function openRouterCallClassifier(
  endpoint: URL,
  apiKey: string | undefined,
  fetch?: typeof globalThis.fetch,
) {
  if (endpoint.origin !== "https://openrouter.ai" || endpoint.pathname !== "/api/v1" || !apiKey)
    return;
  if (!modelProviderAllowed(modelProviderAllowlist(), openRouterDecisionModel.provider)) return;
  return {
    model: openRouterDecisionModel.id,
    provider: openRouterDecisionModel.create({ apiKey, fetch }),
  };
}
