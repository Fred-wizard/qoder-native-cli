import test from "node:test";
import assert from "node:assert/strict";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createNativeBridge } from "../src/native.mjs";

const auth = { type: "oauth", uid: "fixture-account" };
const url = "https://example.invalid/v1/chat/completions";
const schema = {
  type: "object",
  properties: { name: { type: "string", enum: ["sample"] } },
  required: ["name"],
  additionalProperties: false,
};
const tool = {
  type: "function",
  function: {
    name: "read_marker",
    description: "Read the test result.",
    parameters: schema,
  },
};
const initial = { role: "user", content: "Read the marker." };

function fixture(run, userId = auth.uid) {
  let methodHandlers;
  const state = { starts: 0, prompts: 0, closed: 0 };
  const sdk = {
    qodercliAuth: () => ({}),
    createSdkMcpServer() {
      methodHandlers = new Map();
      return {
        type: "sdk",
        instance: {
          server: {
            registerCapabilities() {},
            setRequestHandler(method, handler) {
              methodHandlers.set(method, handler);
            },
          },
        },
      };
    },
    query({ prompt, options }) {
      state.starts++;
      return {
        accountInfo: async () => ({ userId }),
        getAvailableModels: async () => [
          { value: "qmodel_latest", isEnabled: true },
        ],
        close: async () => {
          state.closed++;
        },
        async *[Symbol.asyncIterator]() {
          for await (const message of prompt) {
            yield* run({
              message,
              turn: ++state.prompts,
              options,
              list: () => methodHandlers.get(ListToolsRequestSchema)(),
              call: (args) =>
                methodHandlers.get(CallToolRequestSchema)(
                  { params: args },
                  { signal: options.abortController.signal },
                ),
            });
          }
        },
      };
    },
  };
  const bridge = createNativeBridge({ sdk, cli: () => "fixture-cli" });
  const ask = (
    messages,
    { session = "fixture-session", stream = false, includeTools = true } = {},
  ) =>
    bridge(
      url,
      {
        headers: new Headers({ "x-magpie-qoder-session": session }),
        body: JSON.stringify({
          model: "qmodel_latest",
          messages,
          stream,
          ...(includeTools ? { tools: [tool] } : {}),
        }),
      },
      auth,
    );
  return { ask, state, close: bridge.close };
}

test("the exact tool schema, caller result and next prompt use one SDK query", async (t) => {
  const { ask, state, close } = fixture(async function* ({
    turn,
    list,
    call,
    options,
  }) {
    assert.equal((await options.canUseTool("Bash", {})).behavior, "deny");
    assert.equal(
      (await options.canUseTool("mcp__client__read_marker", {})).behavior,
      "allow",
    );
    if (turn === 1) {
      const advertised = await list();
      assert.deepEqual(advertised.tools[0].inputSchema, schema);
      yield {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "thinking_delta", thinking: "Native thought" },
        },
      };
      const result = await call({
        name: "read_marker",
        arguments: { name: "sample" },
      });
      yield {
        type: "result",
        subtype: "success",
        result: result.content[0].text,
        usage: { input_tokens: 20, output_tokens: 4 },
      };
    } else {
      yield {
        type: "result",
        subtype: "success",
        result: "Still in the native session",
      };
    }
  });
  t.after(close);
  const history = [initial];
  const first = (await (await ask(history)).json()).choices[0];
  const call = first.message.tool_calls[0];
  assert.equal(first.message.reasoning_content, "Native thought");
  assert.equal(first.finish_reason, "tool_calls");
  assert.equal(call.function.name, "read_marker");
  const result = {
    role: "tool",
    tool_call_id: call.id,
    content: "verified result",
  };
  history.push(first.message, result);
  await assert.rejects(ask(history, { session: "other-session" }), {
    code: "tool_result_mismatch",
  });
  await assert.rejects(ask([...history, result]), {
    code: "tool_result_mismatch",
  });
  const second = await (await ask(history)).json();
  assert.equal(second.choices[0].message.content, "verified result");
  assert.equal(second.usage.total_tokens, 24);
  history.push(second.choices[0].message, {
    role: "user",
    content: "Continue.",
  });
  assert.equal(
    (await (await ask(history)).json()).choices[0].message.content,
    "Still in the native session",
  );
  assert.equal(state.starts, 1);
  assert.equal(state.prompts, 2);
});

test("SDK queue events and error code are preserved without retry or recategorizing", async (t) => {
  const { ask, state, close } = fixture(async function* () {
    yield {
      type: "system",
      subtype: "model_queue_status",
      status: "queued",
      queue_type: "p4",
      queue_count: 1,
      queue_wait_elapsed_ms: 4200,
      queue_max_wait_ms: 60000,
    };
    yield {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      error_code: 10605,
      error_message: "SDK queue wait ended.",
    };
  });
  t.after(close);
  const text = await (
    await ask([initial], { stream: true, includeTools: false })
  ).text();
  assert.match(text, /: qoder-cli queue .*"category":"p4".*"queue_count":1/);
  assert.match(
    text,
    /"type":"error_during_execution","code":"10605","message":"SDK queue wait ended\."/,
  );
  assert.doesNotMatch(text, /"role":"assistant"/);
  assert.doesNotMatch(text, /\[DONE\]/);
  assert.equal(state.prompts, 1);
});

test("different CLI account is rejected before a prompt is sent", async (t) => {
  const { ask, state, close } = fixture(
    async function* () {},
    "another-account",
  );
  t.after(close);
  await assert.rejects(ask([initial]), { code: "qoder_account_mismatch" });
  assert.equal(state.prompts, 0);
  assert.equal(state.closed, 1);
});
