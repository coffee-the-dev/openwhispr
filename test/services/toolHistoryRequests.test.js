const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Earlier tool calls replayed as tool messages, as a self-hosted OpenAI-compatible
// server's request carries them: every call paired with its result by an id the
// server takes.

const EARLIER_TURN = [
  { id: "u1", role: "user", content: "Save a note about the green build", isStreaming: false },
  {
    id: "a1",
    role: "assistant",
    content: "Saved it.",
    isStreaming: false,
    toolCalls: [
      {
        id: "call:note/1",
        name: "create_note",
        arguments: JSON.stringify({ title: "Build", content: "The build is green" }),
        status: "completed",
      },
    ],
  },
  { id: "u2", role: "user", content: "Did that save?", isStreaming: false },
];
const CALL_ID = "callnote1";
const RESULT = '{"status":"done"}';

async function requestBody(t) {
  installBrowserGlobals(t, { window: { electronAPI: {} } });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-tool-history-requests-" });
  const reasoningService = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  const { ToolRegistry } = await vite.ssrLoadModule("/services/tools/ToolRegistry.ts");
  const { toHistoryMessages } = await vite.ssrLoadModule("/components/chat/historyMessages.ts");
  t.after(() => reasoningService.destroy());

  const registry = new ToolRegistry();
  registry.register({
    name: "create_note",
    description: "Create a note",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    readOnly: false,
    execute: async () => ({ success: true, data: null, displayText: "" }),
  });

  const bodies = [];
  const originalFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = originalFetch));
  // The request is all this checks; refusing it ends the stream at once.
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ error: { message: "stop here" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  };

  const history = toHistoryMessages(EARLIER_TURN, { toolHistory: "parts" });
  const stream = reasoningService.processTextStreamingAI(
    history,
    "qwen3-32b",
    "lan",
    { systemPrompt: "Answer the user.", lanUrl: "https://llm.lan/v1" },
    registry.toAISDKFormat()
  );
  await assert.rejects(async () => {
    for await (const _chunk of stream);
  });
  assert.equal(bodies.length, 1);
  return bodies[0];
}

test("a self-hosted server gets an assistant tool call and a tool message with the same id", async (t) => {
  const body = await requestBody(t);
  const assistant = body.messages.find((message) => message.tool_calls);
  const tool = body.messages.find((message) => message.role === "tool");
  assert.deepEqual(assistant.tool_calls, [
    {
      id: CALL_ID,
      type: "function",
      function: { name: "create_note", arguments: '{"title":"Build"}' },
    },
  ]);
  assert.deepEqual(
    { id: tool.tool_call_id, content: tool.content },
    { id: CALL_ID, content: RESULT }
  );
});
