import type { DecisionQuestion } from "@rakazo/adapter-kit";

export function classifyCallQuestion(): DecisionQuestion {
  return {
    type: "choice",
    instructions:
      "Decide how to handle the caller's latest utterance using the recent exchange. Judge the requested action and available information, not the length or wording of the utterance.",
    criteria: {
      reply:
        "Ordinary conversation or a simple question answerable now without outside information or tools.",
      clarify:
        "The user needs to resolve a material ambiguity or correct an unclear transcription before work starts.",
      delegate:
        "A clear task requiring live information, personal records, a connected app, a file, actual external work, or substantial reasoning.",
    },
  };
}

export function answerCallQuestion(allowDelegation: boolean): DecisionQuestion {
  return {
    type: "choice",
    instructions: [
      "You are the assistant talking to someone on the phone. Respond in the caller's language, briefly and naturally, in plain text suitable to read aloud.",
      "Answer greetings, conversation and simple questions directly. Respond to the latest turn and honor corrections. Ask one short clarifying question if a material detail is missing. Never claim that someone started or completed work unless the recent exchange establishes it.",
      allowDelegation
        ? "Use delegate_call_task for a clear task requiring live information, personal records, a connected app, a file, actual external work, or substantial reasoning. Calling this tool is the complete reply for that turn."
        : "Only produce the spoken reply. If the question needs information you don't have, clarify what the caller wants.",
    ].join("\n"),
    criteria: {
      reply: "A short answer or clarifying question.",
      ...(allowDelegation && { delegate: "A task for the assistant." }),
    },
  };
}
