import { createSessionId, type Model, type ModelRequest } from "@zcode/contracts";
import { describe, expect, it } from "vitest";
import type { AgentRuntimeConfig } from "../src/runtime/types.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

async function cacheTtls(input: {
  taskType: AgentRuntimeConfig["taskType"];
  automationId?: string;
}): Promise<Array<string | undefined>> {
  const requests: ModelRequest[] = [];
  const modelFactory = createTestModelFactory({
    async generateText(request) {
      requests.push(request);
      return { text: "done", finishReason: "stop", usage: {} } as never;
    },
  });
  const wrap = (model: Model): Model => ({
    ...model,
    requestCapabilities: { longPromptCacheTtl: true },
    bind: (options) => wrap(model.bind(options)),
  });
  const runtime = createTestAgentRuntime(
    createSessionId("runtime-long-cache-ttl"),
    {
      mode: "build",
      modelStreaming: "off",
      taskType: input.taskType,
      titleGeneration: { enabled: false },
    },
    {
      eventStore: createTestSessionEventStore(),
      modelFactory: (factoryInput) => wrap(modelFactory(factoryInput)),
    },
  );
  await runtime.executeTurn(
    "hello",
    undefined,
    input.automationId ? { automationId: input.automationId } : undefined,
  );
  expect(requests).toHaveLength(1);
  const marked = requests[0]!.messages.filter((message) => message.cacheControl);
  // system 与最后一条消息都要有断点，否则下面的时长断言没有意义。
  expect(marked.length).toBeGreaterThan(1);
  return [...new Set(marked.map((message) => message.cacheControl?.ttl))];
}

describe("main-loop prompt cache ttl", () => {
  it("keeps the cache for one hour in an interactive main session", async () => {
    expect(await cacheTtls({ taskType: "interactive" })).toEqual(["1h"]);
  });

  it("keeps the provider default for subagents and automation turns", async () => {
    expect(await cacheTtls({ taskType: "subagent_child" })).toEqual([undefined]);
    expect(await cacheTtls({ taskType: "interactive", automationId: "automation-1" })).toEqual([
      undefined,
    ]);
  });
});
