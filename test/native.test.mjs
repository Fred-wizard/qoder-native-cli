import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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

function fixture(run, userId = auth.uid, stateDir = null, beforeSwitch, transcripts = new Map()) {
  let methodHandlers;
  const state = { starts: 0, prompts: 0, closed: 0, interrupted: 0, modelSwitches: [], launches: [] };
  const sdk = {
    qodercliAuth: () => ({}),
    getSessionInfo: async (id) => transcripts.get(id),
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
      let model = options.model;
      const nativeId = options.resume ?? options.sessionId;
      state.launches.push({ nativeId, resume: options.resume, cwd: options.cwd });
      return {
        accountInfo: async () => ({ userId }),
        getAvailableModels: async () => [
          { value: "qmodel_latest", isEnabled: true },
          { value: "qfmodel", isEnabled: true },
        ],
        setModel: async (next) => {
          await beforeSwitch?.();
          state.modelSwitches.push(next);
          model = next;
        },
        close: async () => {
          state.closed++;
        },
        interrupt: async () => {
          state.interrupted++;
        },
        async *[Symbol.asyncIterator]() {
          if (nativeId) yield { type: "system", subtype: "init", session_id: nativeId };
          for await (const message of prompt) {
            const events = run({
              message,
              turn: ++state.prompts,
              model,
              options,
              list: () => methodHandlers.get(ListToolsRequestSchema)(),
              call: (args) =>
                methodHandlers.get(CallToolRequestSchema)(
                  { params: args },
                  { signal: options.abortController.signal },
                ),
            });
            for await (const event of events) {
              if (nativeId && event.type === "result" && event.subtype === "success") {
                transcripts.set(nativeId, { sessionId: nativeId });
              }
              yield { ...event, ...(nativeId && { session_id: nativeId }) };
            }
          }
        },
      };
    },
  };
  const bridge = createNativeBridge({ sdk, stateDir, cli: () => "fixture-cli" });
  const ask = (
    messages,
    { session = "fixture-session", model = "qmodel_latest", stream = false, includeTools = true, wire = "chat", system, account = auth } = {},
  ) =>
    bridge(
      wire === "messages" ? "https://example.invalid/v1/messages" : url,
      {
        headers: new Headers({ "x-magpie-qoder-session": session }),
        body: JSON.stringify({
          model,
          messages,
          stream,
          ...(system && { system }),
          ...(includeTools && {
            tools: wire === "messages"
              ? [{ name: "read_marker", description: "Read the test result.", input_schema: schema }]
              : [tool],
          }),
        }),
      },
      account,
    );
  return { ask, state, close: bridge.close };
}

test("a pruned active tool round remains bound to its account, chat and original model", async (t) => {
  const { ask, state, close } = fixture(async function* ({ call, model }) {
    assert.equal(model, "qmodel_latest");
    const result = await call({ name: "read_marker", arguments: { name: "sample" } });
    yield { type: "result", subtype: "success", result: result.content[0].text };
  });
  t.after(close);
  const first = await (await ask([initial], { system: "Original context" })).json();
  const assistant = first.choices[0].message;
  const id = assistant.tool_calls[0].id;
  const result = { role: "tool", tool_call_id: id, content: "Pruned result" };
  const pruned = [assistant, result];
  await assert.rejects(ask(pruned, { session: "other-chat", system: "Original context" }), { code: "tool_result_mismatch" });
  await assert.rejects(ask(pruned, { account: { type: "oauth", uid: "other-account" }, system: "Original context" }), { code: "tool_result_mismatch" });
  await assert.rejects(ask([assistant, result, result], { system: "Original context" }), { code: "tool_result_mismatch" });
  await assert.rejects(ask([assistant, result, { role: "tool", tool_call_id: "unknown", content: "mixed" }],
    { system: "Original context" }), { code: "tool_result_mismatch" });
  const reply = await (await ask(pruned, { model: "qfmodel", system: "Updated context", includeTools: false })).json();
  assert.equal(reply.model, "qmodel_latest");
  assert.equal(reply.choices[0].message.content, "Pruned result");
  assert.equal(state.starts, 1);
  assert.deepEqual(state.modelSwitches, []);
});

test("new chat, follow-up, model switch and tool result keep the original SDK query", async (t) => {
  const { ask, state, close } = fixture(async function* ({ turn, message, model, call }) {
    const input = message.message.content.map((part) => part.text).join("");
    const expected = ["Read the marker.", "Continue.", "Read the marker with the new model.", "Use the original model again."];
    assert.equal(input, expected[turn - 1], "Only the next user message should go to the CLI");
    assert.equal(model, turn === 3 ? "qfmodel" : "qmodel_latest");
    if (turn === 3) {
      const result = await call({ name: "read_marker", arguments: { name: "sample" } });
      yield { type: "result", subtype: "success", result: result.content[0].text };
    } else {
      yield { type: "result", subtype: "success", result: `Turn ${turn}` };
    }
  });
  t.after(close);
  const history = [initial];
  async function request(model) {
    return (await (await ask(history, { model })).json());
  }
  for (const next of ["Continue.", "Read the marker with the new model."]) {
    const response = await request("qmodel_latest");
    history.push(response.choices[0].message, { role: "user", content: next });
  }
  const pending = await request("qfmodel");
  const assistant = pending.choices[0].message;
  assert.equal(pending.model, "qfmodel");
  assert.equal(pending.choices[0].finish_reason, "tool_calls");
  const call = assistant.tool_calls[0];
  history.push(assistant, { role: "tool", tool_call_id: call.id, content: "verified after switch" });
  const result = await request("qmodel_latest");
  assert.equal(result.model, "qfmodel", "A pending tool round keeps its original model");
  assert.equal(result.choices[0].message.content, "verified after switch");
  history.push(result.choices[0].message, { role: "user", content: "Use the original model again." });
  assert.equal((await request("qmodel_latest")).model, "qmodel_latest");
  assert.deepEqual(state.modelSwitches, ["qfmodel", "qmodel_latest"]);
  assert.equal(state.starts, 1);
  assert.equal(state.prompts, 4);
});

test("unavailable switch target leaves the original session usable", async (t) => {
  const { ask, state, close } = fixture(async function* ({ model }) {
    assert.equal(model, "qmodel_latest");
    yield { type: "result", subtype: "success", result: "Original model" };
  });
  t.after(close);
  const history = [initial];
  const first = await (await ask(history)).json();
  history.push(first.choices[0].message, { role: "user", content: "Continue." });
  await assert.rejects(ask(history, { model: "unavailable" }), { code: "qoder_model_unavailable" });
  assert.equal((await (await ask(history)).json()).choices[0].message.content, "Original model");
  assert.equal(state.starts, 1);
  assert.equal(state.prompts, 2);
  assert.deepEqual(state.modelSwitches, []);
});

test("switching reserves only the original chat until its next turn starts", async (t) => {
  let finishSwitch;
  let notifySwitch;
  const switching = new Promise((resolve) => { notifySwitch = resolve; });
  const gate = new Promise((resolve) => { finishSwitch = resolve; });
  const { ask, state, close } = fixture(async function* ({ model }) {
    yield { type: "result", subtype: "success", result: model };
  }, auth.uid, undefined, async () => { notifySwitch(); await gate; });
  t.after(() => { finishSwitch(); close(); });
  const history = [initial];
  const first = await (await ask(history, { includeTools: false })).json();
  history.push(first.choices[0].message, { role: "user", content: "Continue." });
  const next = ask(history, { model: "qfmodel", includeTools: false });
  await switching;
  await assert.rejects(ask(history, { includeTools: false }), { code: "qoder_session_busy" });
  const independent = await (await ask([initial], { session: "independent", includeTools: false })).json();
  assert.equal(independent.choices[0].message.content, "qmodel_latest");
  finishSwitch();
  assert.equal((await (await next).json()).choices[0].message.content, "qfmodel");
  assert.equal(state.starts, 2);
  assert.deepEqual(state.modelSwitches, ["qfmodel"]);
});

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
      assert.equal(result.content[0].text, "verified result");
      assert.deepEqual(
        result.content.slice(-2).map((part) => part.text),
        ["Workspace notice", "Context after the tool result"],
      );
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
  const toolHistory = [...history, first.message, result];
  await assert.rejects(ask(toolHistory, { session: "other-session" }), {
    code: "tool_result_mismatch",
  });
  await assert.rejects(ask([...toolHistory, result]), {
    code: "tool_result_mismatch",
  });
  history.push(
    first.message,
    { role: "user", content: "Workspace notice" },
    result,
    { role: "user", content: "Context after the tool result" },
  );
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

test("completed tool results can continue from history when the SDK query is gone", async (t) => {
  const { ask, state, close } = fixture(async function* ({ message }) {
    const prompt = message.message.content[0].text;
    assert.match(prompt, /Earlier actions are historical/);
    assert.match(prompt, /Historical tool output/);
    yield { type: "result", subtype: "success", result: "Recovered" };
  });
  t.after(close);
  const id = "call_previous";
  const assistant = {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name: "read_marker", arguments: "{}" } }],
  };
  const result = { role: "tool", tool_call_id: id, content: "Historical tool output" };
  await assert.rejects(ask([initial, result]), { code: "tool_result_mismatch" });
  await assert.rejects(ask([initial, assistant, result, result]), { code: "tool_result_mismatch" });
  assert.equal(state.starts, 0);

  const history = [initial, assistant, result];
  const response = (await (await ask(history)).json()).choices[0];
  assert.equal(response.finish_reason, "stop");
  assert.equal(response.message.content, "Recovered");

  const messages = [
    initial,
    { role: "assistant", content: [{ type: "tool_use", id, name: "read_marker", input: {} }] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: id, content: "Historical tool output" },
      { type: "text", text: "Continue with that result." },
    ] },
  ];
  const restored = await (await ask(messages, { wire: "messages", session: "messages-session" })).json();
  assert.equal(restored.stop_reason, "end_turn");
  assert.deepEqual(restored.content, [{ type: "text", text: "Recovered" }]);
  assert.equal(state.starts, 2);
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

test("official queue admission continues in the same SDK query", async (t) => {
  const {ask, state, close} = fixture(async function* () {
    yield {type: "system", subtype: "model_queue_status", status: "queued", queue_type: "p4"};
    yield {type: "system", subtype: "model_queue_status", status: "ready"};
    await delay(55);
    yield {type: "result", subtype: "success", result: "Admitted"};
  });
  t.after(close);
  const text = await (await ask([initial], {stream: true, includeTools: false})).text();
  assert.match(text, /: qoder-cli queue {"status":"ready"}/);
  assert.match(text, /Admitted/);
  assert.doesNotMatch(text, /qoder_p4_wait_timeout/);
  assert.equal(state.interrupted, 0);
  assert.equal(state.prompts, 1);
});

test("a reloaded bridge uses official resume and sends only the new turn", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "qoder-session-test-"));
  const transcripts = new Map();
  const first = fixture(async function* () {
    yield { type: "result", subtype: "success", result: "Remembered" };
  }, auth.uid, stateDir, undefined, transcripts);
  t.after(first.close);
  const result = await (await first.ask([initial])).json();
  const { nativeId, cwd } = first.state.launches[0];
  const [indexName] = await readdir(join(stateDir, "index"));
  const saved = await readFile(join(stateDir, "index", indexName), "utf8");
  assert.equal(JSON.parse(saved).completed.sessionId, nativeId);
  assert.doesNotMatch(saved, /Read the marker|Remembered|fixture-account|fixture-session/);
  await first.close();

  const afterReload = fixture(async function* ({ message }) {
    assert.deepEqual(message.message.content, [{ type: "text", text: "What do you remember?" }]);
    yield { type: "result", subtype: "success", result: "Still remembered" };
  }, auth.uid, stateDir, undefined, transcripts);
  t.after(afterReload.close);
  const history = [initial, result.choices[0].message, { role: "user", content: "What do you remember?" }];
  const answer = await (await afterReload.ask(history, { model: "qfmodel" })).json();
  assert.equal(answer.choices[0].message.content, "Still remembered");
  assert.deepEqual(afterReload.state.launches, [{ nativeId, resume: nativeId, cwd }]);
});

test("an incomplete tool round does not masquerade as a completed native checkpoint", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "qoder-session-test-"));
  const transcripts = new Map();
  const first = fixture(async function* ({ call }) {
    await call({ name: "read_marker", arguments: { name: "sample" } });
  }, auth.uid, stateDir, undefined, transcripts);
  t.after(first.close);
  const offered = (await (await first.ask([initial])).json()).choices[0].message;
  const { nativeId } = first.state.launches[0];
  // Some runtimes already created the transcript even though the turn stopped at a tool request.
  transcripts.set(nativeId, { sessionId: nativeId });
  await first.close();

  const afterReload = fixture(async function* ({ message }) {
    assert.match(message.message.content[0].text, /Verified external tool output/);
    yield { type: "result", subtype: "success", result: "Recovered through transcript" };
  }, auth.uid, stateDir, undefined, transcripts);
  t.after(afterReload.close);
  const history = [initial, offered, { role: "tool", tool_call_id: offered.tool_calls[0].id, content: "Verified external tool output" }];
  const answer = await (await afterReload.ask(history)).json();
  assert.equal(answer.choices[0].message.content, "Recovered through transcript");
  assert.equal(afterReload.state.launches[0].resume, undefined);
  assert.notEqual(afterReload.state.launches[0].nativeId, nativeId);
});
