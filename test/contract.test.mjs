import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createNativeBridge } from "../src/native.mjs";

const auth = { type: "oauth", uid: "contract-account" };
const inputSchema = {
  type: "object",
  properties: { path: { type: "string" } },
  required: ["path"],
};
const callerTool = {
  name: "read_fixture",
  description: "Read a local test fixture",
  input_schema: inputSchema,
};
const budget = 739;
const usage = {
  input_tokens: 14,
  output_tokens: 6,
  cache_read_input_tokens: 8,
  cache_creation_input_tokens: 2,
};

const deferred = () => Promise.withResolvers();
const responseEvent = (type, value, index = 0) => ({
  type: "stream_event",
  event: {
    type: "content_block_delta",
    index,
    delta: { type: `${type}_delta`, [type]: value },
  },
});

function fixture(run, beforeInput) {
  const inputs = [];
  const launches = [];
  const transcripts = new Map();
  return {
    inputs,
    launches,
    sdk: {
      qodercliAuth: () => ({}),
      getSessionInfo: async (id) =>
        transcripts.has(id) ? { sessionId: id } : undefined,
      getSessionMessages: async (id) => transcripts.get(id) ?? [],
      createSdkMcpServer() {
        const methods = new Map();
        return {
          type: "sdk",
          instance: {
            server: {
              registerCapabilities() {},
              setRequestHandler(method, fn) {
                methods.set(method, fn);
              },
              methods,
            },
          },
        };
      },
      query({ prompt, options }) {
        const nativeId = options.resume ?? options.sessionId;
        let model = options.model;
        launches.push({ nativeId, resume: options.resume });
        const methods = options.mcpServers.client?.instance.server.methods;
        return {
          accountInfo: async () => ({ userId: auth.uid }),
          getAvailableModels: async () =>
            ["qmodel_latest", "qfmodel"].map((value) => ({
              value,
              isEnabled: true,
              reasoningEfforts: ["medium"],
            })),
          setModel: async (value) => {
            model = value;
          },
          close: async () => {},
          interrupt: async () => {},
          async *[Symbol.asyncIterator]() {
            if (nativeId)
              yield { type: "system", subtype: "init", session_id: nativeId };
            let delivered = 0;
            const incoming = prompt[Symbol.asyncIterator]();
            for (;;) {
              await beforeInput?.({ nativeId, delivered });
              const { value: message, done } = await incoming.next();
              if (done) return;
              delivered++;
              const text = message.message.content
                .map((block) => block.text)
                .join("\n");
              const modelPolicy = options.resolveModel?.({ purpose: "main" });
              inputs.push({
                text,
                uuid: message.uuid,
                nativeId,
                model: modelPolicy?.model ?? model,
              });
              const transcript = transcripts.get(nativeId) ?? [];
              transcript.push({ ...message, session_id: nativeId });
              if (nativeId) transcripts.set(nativeId, transcript);
              for await (const event of run({
                text,
                model,
                modelPolicy,
                options,
                nativeId,
                record: (entry) =>
                  transcript.push({ ...entry, session_id: nativeId }),
                listTools: () => methods.get(ListToolsRequestSchema)(),
                callTool: (name, args) =>
                  methods.get(CallToolRequestSchema)(
                    { params: { name, arguments: args } },
                    { signal: options.abortController.signal },
                  ),
              })) {
                yield { ...event, ...(nativeId && { session_id: nativeId }) };
              }
            }
          },
        };
      },
    },
  };
}

async function stateDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), "qoder-contract-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function ask(
  bridge,
  messages,
  {
    wire = "chat",
    budgetField = "max_completion_tokens",
    scope = "contract-chat",
    model = "qmodel_latest",
    operation,
    recovery,
    recoveryMessageId,
    recoveryGeneration,
    tools = false,
    stream = true,
  } = {},
) {
  const headers = new Headers({ "x-magpie-qoder-session": scope });
  if (operation) headers.set("Idempotency-Key", operation);
  if (recovery) headers.set("x-qoder-recovery", recovery);
  if (recoveryMessageId) headers.set("x-qoder-recovery-message-id", recoveryMessageId);
  if (recoveryGeneration) headers.set("x-qoder-recovery-generation", recoveryGeneration);
  const path = wire === "messages" ? "/v1/messages" : "/v1/chat/completions";
  const controls =
    wire === "messages"
      ? { max_tokens: budget, output_config: { effort: "medium" } }
      : {
          [budgetField]: budget,
          reasoning_effort: "medium",
          stream_options: { include_usage: true },
        };
  const advertised =
    wire === "messages"
      ? [callerTool]
      : [
          {
            type: "function",
            function: {
              name: callerTool.name,
              description: callerTool.description,
              parameters: inputSchema,
            },
          },
        ];
  return bridge(
    `https://example.invalid${path}`,
    {
      headers,
      body: JSON.stringify({
        model,
        messages,
        stream,
        ...controls,
        ...(tools && { tools: advertised }),
      }),
    },
    auth,
  );
}

async function streamFrames(response) {
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  return (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => {
      const value = line.slice(6);
      return value === "[DONE]" ? value : JSON.parse(value);
    });
}

const chatDeltas = (frames) =>
  frames.flatMap((frame) => frame.choices?.map((choice) => choice.delta) ?? []);
const messageDeltas = (frames) =>
  frames
    .filter((frame) => frame.type === "content_block_delta")
    .map((frame) => frame.delta);

async function assistant(bridge, messages, options) {
  const response = await ask(bridge, messages, { ...options, stream: false });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body.error ?? {}));
  return body.choices[0].message;
}

async function inspect(bridge, messages, options) {
  const response = await ask(bridge, messages, {
    ...options,
    recovery: "inspect",
    stream: false,
  });
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.object, "qoder.recovery");
  return report;
}

for (const { wire, budgetField, label } of [
  { wire: "chat", label: "Codex gateway-translated Chat contract" },
  { wire: "chat", budgetField: "max_tokens", label: "DSH Chat bridge contract" },
  { wire: "messages", label: "Alternate Messages bridge contract" },
]) {
  test(
    `${label} keeps reasoning, text, permissions, budgets and tool identity`,
    { timeout: 5000 },
    async (t) => {
      const backend = fixture(async function* ({
        listTools,
        callTool,
        options,
        modelPolicy,
      }) {
        assert.equal(options.extraArgs["max-output-tokens"], String(budget));
        assert.equal(modelPolicy.parameters.reasoningEffort, "medium");
        assert.equal(options.permissionMode, "default");
        assert.deepEqual(options.tools, []);
        assert.equal((await options.canUseTool("Bash", {})).behavior, "deny");
        const args = { path: "examples/fixture.txt" };
        assert.deepEqual(
          await options.canUseTool("mcp__client__read_fixture", args),
          { behavior: "allow", updatedInput: args },
        );
        assert.deepEqual((await listTools()).tools[0].inputSchema, inputSchema);
        yield responseEvent("thinking", "Consider the fixture.");
        yield responseEvent("text", "Reading it.", 1);
        const result = await callTool("read_fixture", args);
        assert.deepEqual(result.content, [
          { type: "text", text: "external fixture content" },
        ]);
        yield responseEvent("text", "Read complete.", 2);
        yield {
          type: "result",
          subtype: "success",
          result: "Read complete.",
          stop_reason: "max_tokens",
          usage,
        };
      });
      const bridge = createNativeBridge({
        sdk: backend.sdk,
        stateDir: null,
        cli: () => "fixture-cli",
      });
      t.after(bridge.close);
      const initial = { role: "user", content: "Read the fixture." };
      const initialFrames = await streamFrames(
        await ask(bridge, [initial], { wire, budgetField, tools: true }),
      );
      let assistant;
      let returned;
      if (wire === "chat") {
        const deltas = chatDeltas(initialFrames);
        assert.ok(
          deltas.some(
            (delta) => delta.reasoning_content === "Consider the fixture.",
          ),
        );
        assert.ok(deltas.some((delta) => delta.content === "Reading it."));
        assert.ok(
          initialFrames.some(
            (frame) => frame.choices?.[0]?.finish_reason === "tool_calls",
          ),
        );
        const [tool] = deltas.flatMap((delta) => delta.tool_calls ?? []);
        assert.ok(tool.id);
        assert.equal(tool.function.name, callerTool.name);
        assert.deepEqual(JSON.parse(tool.function.arguments), {
          path: "examples/fixture.txt",
        });
        assistant = {
          role: "assistant",
          content: "Reading it.",
          tool_calls: [tool],
        };
        returned = {
          role: "tool",
          tool_call_id: tool.id,
          content: "external fixture content",
        };
      } else {
        assert.equal(initialFrames[0].type, "message_start");
        assert.ok(
          messageDeltas(initialFrames).some(
            (delta) => delta.thinking === "Consider the fixture.",
          ),
        );
        assert.ok(
          messageDeltas(initialFrames).some(
            (delta) => delta.text === "Reading it.",
          ),
        );
        assert.ok(
          initialFrames.some(
            (frame) => frame.delta?.stop_reason === "tool_use",
          ),
        );
        const block = initialFrames.find(
          (frame) => frame.content_block?.type === "tool_use",
        );
        const delta = initialFrames.find(
          (frame) =>
            frame.index === block.index &&
            frame.delta?.type === "input_json_delta",
        );
        const tool = {
          ...block.content_block,
          input: JSON.parse(delta.delta.partial_json),
        };
        assert.ok(tool.id);
        assert.deepEqual(tool.input, { path: "examples/fixture.txt" });
        assert.equal(tool.name, callerTool.name);
        assistant = {
          role: "assistant",
          content: [{ type: "text", text: "Reading it." }, tool],
        };
        returned = {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: tool.id,
              content: "external fixture content",
            },
          ],
        };
      }
      const frames = await streamFrames(
        await ask(bridge, [initial, assistant, returned], {
          wire,
          budgetField,
          tools: true,
          model: "qfmodel",
        }),
      );
      assert.equal(
        backend.inputs.length,
        1,
        "tool continuation must not submit a new user prompt",
      );
      if (wire === "chat") {
        assert.ok(
          chatDeltas(frames).some(
            (delta) => delta.content === "Read complete.",
          ),
        );
        assert.ok(
          frames.some(
            (frame) =>
              frame.model === "qmodel_latest" &&
              frame.choices?.[0]?.finish_reason === "length",
          ),
        );
        assert.ok(
          frames.some(
            (frame) =>
              frame.usage?.completion_tokens === 6 &&
              frame.usage.prompt_tokens === 24,
          ),
        );
        assert.equal(frames.at(-1), "[DONE]");
      } else {
        assert.equal(frames[0].message.model, "qmodel_latest");
        assert.ok(
          messageDeltas(frames).some(
            (delta) => delta.text === "Read complete.",
          ),
        );
        assert.ok(
          frames.some(
            (frame) =>
              frame.delta?.stop_reason === "max_tokens" &&
              frame.usage?.output_tokens === 6,
          ),
        );
        assert.equal(frames.at(-1).type, "message_stop");
      }
    },
  );
}

test(
  "two distinct caller chats can dispatch concurrently",
  { timeout: 5000 },
  async (t) => {
    const bothStarted = deferred();
    const finish = deferred();
    let running = 0;
    const backend = fixture(async function* ({ text }) {
      if (++running === 2) bothStarted.resolve();
      await finish.promise;
      yield { type: "result", subtype: "success", result: text };
    });
    const bridge = createNativeBridge({
      sdk: backend.sdk,
      stateDir: await stateDirectory(t),
      cli: () => "fixture-cli",
    });
    t.after(() => {
      finish.resolve();
      return bridge.close();
    });
    const one = ask(bridge, [{ role: "user", content: "First chat" }], {
      scope: "one",
    });
    const two = ask(bridge, [{ role: "user", content: "Second chat" }], {
      scope: "two",
    });
    await Promise.race([
      bothStarted.promise,
      Promise.all([one, two]).then(() => bothStarted.promise),
    ]);
    finish.resolve();
    const [first, second] = await Promise.all([
      one.then(streamFrames),
      two.then(streamFrames),
    ]);
    assert.ok(
      chatDeltas(first).some((delta) => delta.content === "First chat"),
    );
    assert.ok(
      chatDeltas(second).some((delta) => delta.content === "Second chat"),
    );
    assert.equal(
      new Set(backend.inputs.map((input) => input.nativeId)).size,
      2,
    );
  },
);

test(
  "a restart before SDK dispatch keeps the last checkpoint and delivers only the retried tail",
  { timeout: 5000 },
  async (t) => {
    const blocked = deferred();
    const allowInput = deferred();
    let holdFirstQuery = true;
    const backend = fixture(
      async function* ({ text }) {
        yield {
          type: "result",
          subtype: "success",
          result: `Accepted ${text}`,
        };
      },
      async ({ delivered }) => {
        if (!holdFirstQuery || delivered !== 1) return;
        blocked.resolve();
        await allowInput.promise;
      },
    );
    const directory = await stateDirectory(t);
    const open = () =>
      createNativeBridge({
        sdk: backend.sdk,
        stateDir: directory,
        cli: () => "fixture-cli",
      });
    const before = open();
    t.after(async () => {
      allowInput.resolve();
      await before.close();
    });
    const initial = { role: "user", content: "Store the initial note." };
    const first = await assistant(before, [initial], {
      operation: "before-dispatch-first",
    });
    await blocked.promise;
    const history = [
      initial,
      first,
      { role: "user", content: "Approve the queued note." },
    ];
    await ask(before, history, { operation: "before-dispatch-next" });
    await assert.rejects(
      ask(before, history, { operation: "before-dispatch-next" }),
      { code: "qoder_turn_in_progress" },
    );
    await before.close();
    holdFirstQuery = false;
    allowInput.resolve();

    const after = open();
    t.after(after.close);
    const report = await inspect(after, history);
    assert.equal(report.completed.sessionId, backend.inputs[0].nativeId);
    assert.equal(report.inFlight.phase, "prepared");
    assert.equal(report.native.promptRecorded, false);
    assert.equal(backend.inputs.length, 1);
    const reply = await streamFrames(
      await ask(after, history, { operation: "before-dispatch-next" }),
    );
    assert.ok(
      chatDeltas(reply).some(
        (delta) => delta.content === "Accepted Approve the queued note.",
      ),
    );
    assert.deepEqual(
      backend.inputs.map((input) => input.text),
      ["Store the initial note.", "Approve the queued note."],
    );
    assert.equal(backend.inputs[1].nativeId, backend.inputs[0].nativeId);
  },
);

test(
  "a caller-side tool action remains identifiable after restart before result delivery",
  { timeout: 5000 },
  async (t) => {
    let toolRequests = 0;
    const directory = await stateDirectory(t);
    const backend = fixture(async function* ({ text, callTool }) {
      if (text.includes("Locally verified receipt")) {
        yield {
          type: "result",
          subtype: "success",
          result: "Accepted the receipt",
        };
        return;
      }
      toolRequests++;
      await callTool("read_fixture", { path: "caller-fixture.txt" });
    });
    const open = () =>
      createNativeBridge({
        sdk: backend.sdk,
        stateDir: directory,
        cli: () => "fixture-cli",
      });
    const before = open();
    t.after(before.close);
    const initial = { role: "user", content: "Use the caller tool." };
    const offered = await assistant(before, [initial], {
      tools: true,
      operation: "tool-interrupted",
    });
    const [call] = offered.tool_calls;
    const completedOutsideBridge = {
      role: "tool",
      tool_call_id: call.id,
      content: "Locally verified receipt",
    };
    await before.close();

    const after = open();
    t.after(after.close);
    const report = await inspect(after, [initial], { tools: true });
    assert.equal(report.inFlight.phase, "awaiting_tools");
    assert.deepEqual(report.inFlight.toolCallIds, [
      completedOutsideBridge.tool_call_id,
    ]);
    assert.ok(!JSON.stringify(report).includes(completedOutsideBridge.content));
    await assert.rejects(
      ask(after, [initial], {
        tools: true,
        operation: "tool-interrupted",
        stream: false,
      }),
      { code: "qoder_turn_already_completed" },
    );
    assert.equal(toolRequests, 1);
    assert.equal(backend.inputs.length, 1);
    await assert.rejects(
      ask(
        after,
        [
          initial,
          { ...offered, tool_calls: offered.tool_calls.map(call => ({ ...call, function: { ...call.function, arguments: JSON.stringify({ path: "different-input.txt" }) } })) },
          completedOutsideBridge,
        ],
        { tools: true, operation: "edited-result-delivery", stream: false },
      ),
      { code: "qoder_tool_receipt_conflict" },
    );
    const resumed = await assistant(
      after,
      [initial, offered, completedOutsideBridge],
      { tools: true, operation: "external-result-delivery" },
    );
    assert.equal(resumed.content, "Accepted the receipt");
    assert.equal(
      toolRequests,
      1,
      "recovering with a proven tool receipt must not offer the tool again",
    );
    assert.equal(backend.inputs.length, 2);
  },
);

test(
  "a saved terminal response repairs a lost checkpoint when the caller supplies identical history",
  { timeout: 5000 },
  async (t) => {
    const persisted = deferred();
    const release = deferred();
    const directory = await stateDirectory(t);
    const savedText = "SDK already wrote this answer";
    const backend = fixture(async function* ({ record, text }) {
      if (text === "Continue after the saved answer.") {
        yield {
          type: "result",
          subtype: "success",
          result: "Only the new turn was sent",
        };
        return;
      }
      record({
        type: "assistant",
        uuid: randomUUID(),
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: savedText }],
        },
      });
      persisted.resolve();
      await release.promise;
    });
    const open = () =>
      createNativeBridge({
        sdk: backend.sdk,
        stateDir: directory,
        cli: () => "fixture-cli",
      });
    const before = open();
    t.after(async () => {
      release.resolve();
      await before.close();
    });
    const initial = { role: "user", content: "Answer once only." };
    await ask(before, [initial], { operation: "native-persisted" });
    await persisted.promise;
    await before.close();
    release.resolve();

    const after = open();
    t.after(after.close);
    const report = await inspect(after, [initial]);
    assert.equal(report.completed, null);
    assert.equal(report.inFlight.phase, "submitted");
    assert.equal(report.native.status, "present");
    assert.equal(report.native.promptRecorded, true);
    assert.equal(report.native.terminalRecorded, true);
    assert.ok(!JSON.stringify(report).includes(savedText));
    await assert.rejects(
      ask(after, [initial], { operation: "native-persisted" }),
      { code: "qoder_turn_outcome_unknown" },
    );
    await assert.rejects(
      ask(after, [{ role: "user", content: "A different question" }], {
        operation: "native-persisted",
      }),
      { code: "qoder_operation_conflict" },
    );
    assert.equal(backend.inputs.length, 1);
    assert.ok(backend.inputs[0].uuid);
    const next = { role: "user", content: "Continue after the saved answer." };
    await assert.rejects(
      ask(
        after,
        [initial, { role: "assistant", content: "Edited answer" }, next],
        { operation: "checkpoint-mismatch" },
      ),
      { code: "qoder_turn_outcome_unknown" },
    );
    const result = await assistant(
      after,
      [initial, { role: "assistant", content: savedText }, next],
      { operation: "checkpoint-proven" },
    );
    assert.equal(result.content, "Only the new turn was sent");
    assert.deepEqual(
      backend.inputs.map((input) => input.text),
      [initial.content, next.content],
    );
    assert.equal(backend.launches[1].resume, backend.inputs[0].nativeId);
  },
);

test("closing a bridge during its initial index read prevents native dispatch", async (t) => {
  const backend = fixture(async function* () {
    yield { type: "result", subtype: "success", result: "unexpected" };
  });
  const bridge = createNativeBridge({ sdk: backend.sdk, stateDir: await stateDirectory(t), cli: () => "fixture-cli" });
  const request = ask(bridge, [{ role: "user", content: "Close before dispatch" }]);
  await bridge.close();
  await assert.rejects(request, { code: "cancelled" });
  assert.equal(backend.inputs.length, 0);
  assert.equal(backend.launches.length, 0);
});

test("explicit recovery can restart an unresolved chat after verifying its message ID", async (t) => {
  const started = deferred();
  const finish = deferred();
  const directory = await stateDirectory(t);
  const backend = fixture(async function* ({ text }) {
    if (text === "Initial request") { started.resolve(); await finish.promise; return; }
    assert.equal(text, "New request after checking");
    yield { type: "result", subtype: "success", result: "Recovered" };
  });
  const open = () => createNativeBridge({ sdk: backend.sdk, stateDir: directory, cli: () => "fixture-cli" });
  let bridge = open();
  t.after(() => { finish.resolve(); return bridge.close(); });
  await ask(bridge, [{ role: "user", content: "Initial request" }], { operation: "first" });
  await started.promise;
  await bridge.close();
  bridge = open();
  const next = [{ role: "user", content: "New request after checking" }];
  await assert.rejects(ask(bridge, next), { code: "qoder_turn_outcome_unknown" });
  const status = await (await ask(bridge, next, { recovery: "inspect" })).json();
  await assert.rejects(ask(bridge, next, { recovery: "restart", recoveryMessageId: "wrong" }), { code: "qoder_recovery_conflict" });
  const response = await ask(bridge, next, { recovery: "restart", recoveryMessageId: status.inFlight.messageId, recoveryGeneration: status.inFlight.generation,
    operation: "new", stream: false });
  assert.equal((await response.json()).choices[0].message.content, "Recovered");
  assert.deepEqual(backend.inputs.map(({ text }) => text), ["Initial request", "New request after checking"]);
});

test("retransmitting a failed operation preserves its error and does not dispatch again", async (t) => {
  const backend = fixture(async function* () {
    yield { type: "result", subtype: "error_during_execution", is_error: true, error_code: 10605 };
  });
  const dir = await stateDirectory(t);
  const open = () => createNativeBridge({ sdk: backend.sdk, stateDir: dir, cli: () => "fixture-cli" });
  let bridge = open();
  t.after(() => bridge.close());
  const messages = [{ role: "user", content: "First operation" }];
  const options = { operation: "known-failure", stream: false };
  const first = await ask(bridge, messages, options);
  assert.equal((await first.json()).error.code, "10605");
  await bridge.close();
  bridge = open();
  await assert.rejects(ask(bridge, messages, options), (error) => {
    assert.equal(error.code, "qoder_turn_already_failed");
    assert.equal(error.previousErrorCode, "10605");
    return true;
  });
  assert.equal(backend.inputs.length, 1);
});

async function runReplayWorkload(factory, directory) {
  const backend = fixture(async function* () {
    yield { type: "result", subtype: "success", result: "OK" };
  });
  const traces = [];
  const open = () =>
    factory({
      sdk: backend.sdk,
      stateDir: directory,
      trace: (event) => traces.push(event),
      cli: () => "fixture-cli",
    });
  let bridge = open();
  const initial = {
    role: "user",
    content: "HISTORY_MARKER: remember the workspace note.",
  };
  const prompt = {
    role: "user",
    content: "FOLLOWUP_MARKER: confirm it again.",
  };
  const third = { role: "user", content: "Continue with the next item." };
  let duplicateOutcome;
  try {
    const result = async (messages, operation) => {
      const reply = await ask(bridge, messages, { operation, stream: false });
      const body = await reply.json();
      if (!reply.ok)
        throw Object.assign(Error(body.error?.message), {
          code: body.error?.code,
        });
      assert.equal(body.choices[0].message.content, "OK");
      return body.choices[0].message;
    };
    const first = await result([initial], "measure-first");
    const history = [initial, first, prompt];
    const second = await result(history, "measure-followup");
    await bridge.close();
    bridge = open();
    try {
      await result(history, "measure-followup");
      duplicateOutcome = "response";
    } catch (error) {
      assert.equal(error.code, "qoder_turn_already_completed");
      duplicateOutcome = error.code;
    }
    await result([...history, second, third], "measure-third");
    return {
      sdkMessages: backend.inputs.length,
      duplicateDispatches:
        backend.inputs.filter((input) => input.text.includes("FOLLOWUP_MARKER"))
          .length - 1,
      historyResends: backend.inputs.filter(
        (input) =>
          input.text.includes("HISTORY_MARKER") &&
          input.text !== initial.content,
      ).length,
      suppressionEvents: traces.filter(
        (event) => event.event === "duplicate_suppressed",
      ).length,
      duplicateOutcome,
    };
  } finally {
    await bridge.close();
  }
}

test(
  "closed-session retry and continuation expose observable dispatch counts",
  { timeout: 30000 },
  async (t) => {
    const current = await runReplayWorkload(
      createNativeBridge,
      await stateDirectory(t),
    );
    assert.equal(current.sdkMessages, 3);
    assert.equal(current.duplicateDispatches, 0);
    assert.equal(current.historyResends, 0);
    assert.equal(current.suppressionEvents, 1);
    if (process.env.QODER_BASELINE_ENTRY) {
      const { createNativeBridge: baseline } = await import(
        pathToFileURL(resolve(process.env.QODER_BASELINE_ENTRY))
      );
      const before = await runReplayWorkload(baseline, await stateDirectory(t));
      assert.ok(before.sdkMessages > current.sdkMessages);
      assert.ok(before.duplicateDispatches > current.duplicateDispatches);
      assert.ok(before.historyResends > current.historyResends);
      t.diagnostic(JSON.stringify({ baseline: before, current }));
    } else {
      t.diagnostic(JSON.stringify({ current }));
    }
  },
);
