export const topicResourceRelayClientModule = {
  id: "topic-resource-relay-client",
  requires: ["rpc", "shared"],
  provides: ["topic-resource-relay-client"],
  publicEntrypoints: ["contract.ts", "../topicResourceRelayClient.ts"],
} as const;
