export const callDelegationTool = {
  type: "function",
  function: {
    name: "delegate_call_task",
    description:
      "Hand off a clear request that needs tools, connected apps, current information, files, or substantial work. The server sends the caller's actual words.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
} as const;
