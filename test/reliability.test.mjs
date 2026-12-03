import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdtemp,
  access,
  readFile,
  writeFile,
  readdir,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createReliabilityStore } from "../src/reliability.mjs";
import { fingerprint } from "../src/reliability.mjs";
import { parseRequest } from "../src/wire.mjs";
import { randomUUID } from "node:crypto";
import { reliabilityFixture } from "../fixtures/reliability-sdk.mjs";
const user = { role: "user", content: "Read the marker." };
const result = (assistant, text) => ({
  role: "tool",
  tool_call_id: assistant.tool_calls[0].id,
  content: text,
});
const body = async (response) => (await response.json()).choices[0].message;
async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "qoder-ledger-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test("inspect is read-only even before any workspace or state exists", async (t) => {
  const root = join(await directory(t), "missing");
  const f = reliabilityFixture(
    async function* () {
      throw Error("Inspect dispatched to SDK");
    },
    { stateDir: root },
  );
  t.after(f.bridge.close);
  const report = await (
    await f.ask([user], { headers: { "x-qoder-recovery": "inspect" } })
  ).json();
  assert.equal(report.inFlight, null);
  assert.equal(f.launches.length, 0);
  await assert.rejects(access(root), { code: "ENOENT" });
});

test("tool results survive history pruning and reject conflicting replays without SDK delivery", async (t) => {
  const root = await directory(t);
  let deliveries = 0;
  const f = reliabilityFixture(
    async function* ({ call }) {
      const value = await call({ name: "read_marker", arguments: {} });
      deliveries++;
      yield {
        type: "result",
        subtype: "success",
        result: value.content[0].text,
      };
    },
    { stateDir: root },
  );
  t.after(f.bridge.close);
  const assistant = await body(await f.ask([user]));
  const pruned = [assistant, result(assistant, "DURABLE_RESULT")];
  const final = await body(await f.ask(pruned));
  assert.equal(final.content, "DURABLE_RESULT");
  assert.equal(deliveries, 1);
  await assert.rejects(f.ask([assistant, result(assistant, "DIFFERENT")]), {
    code: "qoder_tool_receipt_conflict",
  });
  await assert.rejects(f.ask(pruned), { code: "tool_result_already_consumed" });
  const report = await (
    await f.ask([user], { headers: { "x-qoder-recovery": "inspect" } })
  ).json();
  const [receipt] = report.ledger.receipts;
  assert.equal(receipt.toolId, assistant.tool_calls[0].id);
  assert.match(receipt.resultDigest, /^[a-f0-9]{64}$/);
  assert.equal(receipt.phase, "acknowledged");
  assert.equal(receipt.nativeAck.kind, "native_turn_completed");
  assert.equal(receipt.args, undefined);
  assert.equal(deliveries, 1);
});

test("a recorded result can be recovered after reload without full caller history or repeating a tool", async (t) => {
  const root = await directory(t);
  let bridge,
    closeBeforeForward = false,
    sideEffects = 0;
  const transcripts = new Map();
  const run = async function* ({ message, call }) {
    const text = message.message.content
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    if (text.includes("Earlier actions are historical.")) {
      assert.ok(text.includes("RECORDED_ONCE"));
      yield {
        type: "result",
        subtype: "success",
        result: "Recovered as context",
      };
      return;
    }
    if (text === "Next model turn") {
      yield {
        type: "result",
        subtype: "success",
        result: "Next model preserved",
      };
      return;
    }
    const value = await call({ name: "read_marker", arguments: {} });
    yield { type: "result", subtype: "success", result: value.content[0].text };
  };
  const first = reliabilityFixture(run, {
    stateDir: root,
    transcripts,
    trace: (e) => {
      if (closeBeforeForward && e.event === "sdk_tool_results")
        void bridge.close();
    },
  });
  bridge = first.bridge;
  t.after(first.bridge.close);
  const assistant = await body(await first.ask([user]));
  sideEffects++;
  closeBeforeForward = true;
  await assert.rejects(
    first.ask([assistant, result(assistant, "RECORDED_ONCE")]),
    { code: "cancelled" },
  );
  await first.bridge.close();
  const next = reliabilityFixture(run, { stateDir: root, transcripts });
  t.after(next.bridge.close);
  const inspect = await (
    await next.ask([{ role: "user", content: "Continue after checking" }], {
      headers: { "x-qoder-recovery": "inspect" },
    })
  ).json();
  assert.equal(inspect.ledger.receipts[0].phase, "recorded");
  assert.equal(inspect.ledger.receipts[0].nativeAck, null);
  const request = [{ role: "user", content: "Continue after checking" }];
  await assert.rejects(
    next.ask(request, {
      headers: {
        "x-qoder-recovery": "reuse-results",
        "x-qoder-recovery-message-id": inspect.inFlight.messageId,
        "x-qoder-recovery-generation": "wrong",
      },
    }),
    { code: "qoder_recovery_conflict" },
  );
  const recovered = await body(
    await next.ask(request, {
      headers: {
        "x-qoder-recovery": "reuse-results",
        "x-qoder-recovery-message-id": inspect.inFlight.messageId,
        "x-qoder-recovery-generation": inspect.inFlight.generation,
      },
    }),
  );
  assert.equal(recovered.content, "Recovered as context");
  assert.equal(sideEffects, 1);
  assert.equal(next.inputs.length, 1);
  const history = [
    ...request,
    { role: "assistant", content: recovered.content },
    { role: "user", content: "Next model turn" },
  ];
  const after = await body(await next.ask(history, { model: "qfmodel" }));
  assert.equal(after.content, "Next model preserved");
  assert.equal(sideEffects, 1);
});

test("a corrupt independent result never triggers recovery or a new SDK prompt", async (t) => {
  const root = await directory(t);
  let closeBeforeForward = false,
    bridge;
  const first = reliabilityFixture(
    async function* ({ call }) {
      await call({ name: "read_marker", arguments: {} });
      yield { type: "result", subtype: "success", result: "done" };
    },
    {
      stateDir: root,
      trace: (e) => {
        if (closeBeforeForward && e.event === "sdk_tool_results")
          void bridge.close();
      },
    },
  );
  bridge = first.bridge;
  t.after(first.bridge.close);
  const assistant = await body(await first.ask([user]));
  closeBeforeForward = true;
  await assert.rejects(
    first.ask([assistant, result(assistant, "SAFE_RESULT")]),
    { code: "cancelled" },
  );
  await first.bridge.close();
  const [key] = await readdir(join(root, "reliability"));
  const [file] = await readdir(join(root, "reliability", key, "results"));
  await writeFile(
    join(root, "reliability", key, "results", file),
    JSON.stringify({
      content: [{ type: "text", text: "CORRUPTED" }],
      isError: false,
    }),
  );
  const next = reliabilityFixture(
    async function* () {
      throw Error("Corrupt receipt was replayed");
    },
    { stateDir: root },
  );
  t.after(next.bridge.close);
  await assert.rejects(
    next.ask([assistant, result(assistant, "SAFE_RESULT")]),
    { code: "qoder_tool_receipt_corrupt" },
  );
  assert.equal(next.inputs.length, 0);
});

for (const seed of [1, 17, 409, 2026])
  test(`fixed-seed result replay sequence preserves one delivery, seed ${seed}`, async (t) => {
    const root = await directory(t);
    let deliveries = 0;
    const f = reliabilityFixture(
      async function* ({ call }) {
        const value = await call({ name: "read_marker", arguments: {} });
        deliveries++;
        yield {
          type: "result",
          subtype: "success",
          result: value.content[0].text,
        };
      },
      { stateDir: root },
    );
    t.after(f.bridge.close);
    const assistant = await body(await f.ask([user]));
    const history = [assistant, result(assistant, "ONCE")];
    await body(await f.ask(history));
    let value = seed;
    for (let step = 0; step < 6; step++) {
      value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
      if (value % 3 === 0) {
        const report = await (
          await f.ask([user], { headers: { "x-qoder-recovery": "inspect" } })
        ).json();
        assert.equal(report.ledger.receipts[0].phase, "acknowledged");
      } else
        await assert.rejects(
          f.ask(
            value % 3 === 1
              ? history
              : [assistant, result(assistant, "conflict")],
          ),
          {
            code:
              value % 3 === 1
                ? "tool_result_already_consumed"
                : "qoder_tool_receipt_conflict",
          },
        );
      assert.equal(deliveries, 1, `seed=${seed}; step=${step}`);
    }
  });

test("active SDK tools retain their original permissions, effort and budget until the next configuration epoch", async (t) => {
  const root = await directory(t);
  let observed = 0;
  const changed = [
    {
      type: "function",
      function: {
        name: "write_marker",
        parameters: { type: "object", properties: {} },
      },
    },
  ];
  const f = reliabilityFixture(
    async function* ({ call, options, message }) {
      observed++;
      if (observed === 1) {
        assert.equal(options.systemPrompt, "Original policy");
        assert.equal(options.extraArgs["max-output-tokens"], "111");
        const value = await call({ name: "read_marker", arguments: {} });
        assert.deepEqual(options.resolveModel({ purpose: "main" }), {
          model: "qmodel_latest",
          parameters: { reasoningEffort: "high" },
        });
        assert.deepEqual(options.allowedTools, ["mcp__client__read_marker"]);
        assert.equal(
          (await options.canUseTool("mcp__client__write_marker", {})).behavior,
          "deny",
        );
        yield {
          type: "result",
          subtype: "success",
          result: value.content[0].text,
        };
      } else {
        assert.equal(options.systemPrompt, "Updated policy");
        assert.equal(options.extraArgs["max-output-tokens"], "999");
        assert.deepEqual(options.resolveModel({ purpose: "main" }), {
          model: "qfmodel",
          parameters: { reasoningEffort: "low" },
        });
        assert.deepEqual(options.allowedTools, ["mcp__client__write_marker"]);
        yield {
          type: "result",
          subtype: "success",
          result: "new configuration",
        };
      }
    },
    { stateDir: root },
  );
  t.after(f.bridge.close);
  const offered = await body(
    await f.ask([user], {
      system: "Original policy",
      max_tokens: 111,
      reasoning_effort: "high",
    }),
  );
  await assert.rejects(
    f.ask([
      {
        ...offered,
        tool_calls: offered.tool_calls.map((call) => ({
          ...call,
          function: { ...call.function, arguments: '{"changed":true}' },
        })),
      },
      result(offered, "done"),
    ]),
    { code: "qoder_tool_receipt_conflict" },
  );
  await assert.rejects(
    f.ask([offered, result(offered, "done")], {
      auth: {
        type: "oauth",
        uid: "reliability-account",
        domain: "foreign-region",
      },
    }),
    { code: "tool_result_mismatch" },
  );
  await assert.rejects(
    f.ask([offered, result(offered, "done")], {
      auth: {
        type: "oauth",
        uid: "reliability-account",
        enterpriseId: "foreign-tenant",
      },
    }),
    { code: "tool_result_mismatch" },
  );
  const completed = await body(
    await f.ask([offered, result(offered, "done")], {
      model: "qfmodel",
      system: "Updated policy",
      max_tokens: 999,
      reasoning_effort: "low",
      tools: changed,
    }),
  );
  assert.equal(completed.model, undefined);
  const next = await body(
    await f.ask(
      [
        offered,
        result(offered, "done"),
        completed,
        { role: "user", content: "Apply the new configuration" },
      ],
      {
        model: "qfmodel",
        system: "Updated policy",
        max_tokens: 999,
        reasoning_effort: "low",
        tools: changed,
      },
    ),
  );
  assert.equal(next.content, "new configuration");
  const later = await body(
    await f.ask(
      [
        offered,
        result(offered, "done"),
        completed,
        { role: "user", content: "Apply the new configuration" },
        next,
        { role: "user", content: "Continue under that configuration" },
      ],
      {
        model: "qfmodel",
        system: "Updated policy",
        max_tokens: 999,
        reasoning_effort: "low",
        tools: changed,
      },
    ),
  );
  assert.equal(later.content, "new configuration");
  assert.equal(f.launches.length, 2);
  assert.notEqual(f.launches[0].nativeId, f.launches[1].nativeId);
});

test("an unresolved old runtime alias is retained when a stable different configuration already completed", async (t) => {
  const root = await directory(t);
  const f = reliabilityFixture(
    async function* () {
      yield { type: "result", subtype: "success", result: "A complete" };
    },
    { stateDir: root },
  );
  const first = await body(
    await f.ask([user], { tools: [], system: "configuration-A" }),
  );
  await f.bridge.close();
  const request = {
    model: "qmodel_latest",
    messages: [user],
    tools: [],
    system: "configuration-B",
  };
  const spec = parseRequest(
    "https://example.invalid/v1/chat/completions",
    JSON.stringify(request),
  );
  const alias = fingerprint([
    "reliability-account",
    "reliability-chat",
    spec.system,
    spec.effort,
    spec.maxTokens,
    spec.tools,
  ]);
  const hash = fingerprint("legacy-op"),
    messageId = randomUUID();
  const legacy = {
    version: 2,
    completed: null,
    inFlight: {
      sessionId: randomUUID(),
      messageId,
      phase: "awaiting_tools",
      toolCallIds: ["old-unknown-tool"],
      fingerprint: hash,
      operation: { fingerprint: hash },
      requestPrefix: { length: 1, digest: fingerprint([user]) },
      toolPrefix: { length: 2, digest: hash },
    },
    receipts: [],
  };
  const path = join(root, "index", alias + ".json"),
    raw = JSON.stringify(legacy);
  await writeFile(path, raw);
  const next = reliabilityFixture(
    async function* () {
      throw Error("A legacy conflict was sent to SDK");
    },
    { stateDir: root },
  );
  t.after(next.bridge.close);
  const messages = [user, first, { role: "user", content: "Continue" }];
  await assert.rejects(
    next.ask(messages, { tools: [], system: "configuration-B" }),
    { code: "qoder_legacy_state_conflict" },
  );
  assert.equal(await readFile(path, "utf8"), raw);
  assert.equal(next.inputs.length, 0);
  const report = await (
    await next.ask(messages, {
      tools: [],
      system: "configuration-B",
      headers: { "x-qoder-recovery": "inspect" },
    })
  ).json();
  assert.equal(report.legacyConflict.inFlight.messageId, messageId);
  assert.ok(report.missingEvidence.length);
  assert.deepEqual(report.actions, []);
});

for (const changed of ["model-only", "all-controls"])
  test(`reload recovery finishes the original snapshot before applying ${changed}`, async (t) => {
    const root = await directory(t);
    let bridge,
      closeBeforeForward = false;
    const first = reliabilityFixture(
      async function* ({ call }) {
        await call({ name: "read_marker", arguments: {} });
        yield {
          type: "result",
          subtype: "success",
          result: "not returned after close",
        };
      },
      {
        stateDir: root,
        trace: (e) => {
          if (closeBeforeForward && e.event === "sdk_tool_results")
            void bridge.close();
        },
      },
    );
    bridge = first.bridge;
    t.after(first.bridge.close);
    const original = {
      system: "Original recovery policy",
      max_tokens: 256,
      reasoning_effort: "low",
    };
    const offered = await body(await first.ask([user], original));
    closeBeforeForward = true;
    await assert.rejects(
      first.ask([offered, result(offered, "RECOVERED_RESULT")], original),
      { code: "cancelled" },
    );
    await first.bridge.close();
    let step = 0;
    const next = reliabilityFixture(
      async function* ({ options, model }) {
        step++;
        if (step === 1) {
          assert.equal(options.model, "qmodel_latest");
          assert.equal(options.systemPrompt, original.system);
          assert.equal(options.extraArgs["max-output-tokens"], "256");
          assert.deepEqual(options.resolveModel({ purpose: "main" }), {
            model: "qmodel_latest",
            parameters: { reasoningEffort: "low" },
          });
          assert.deepEqual(options.allowedTools, ["mcp__client__read_marker"]);
          assert.equal(
            (await options.canUseTool("mcp__client__new_marker", {})).behavior,
            "deny",
          );
        } else assert.equal(model, "qfmodel");
        yield {
          type: "result",
          subtype: "success",
          result:
            step === 1 ? "Original round finished" : "Next settings applied",
        };
      },
      { stateDir: root },
    );
    t.after(next.bridge.close);
    const inspect = await (
      await next.ask([user], { headers: { "x-qoder-recovery": "inspect" } })
    ).json();
    const requested =
      changed === "all-controls"
        ? {
            system: "New recovery policy",
            max_tokens: 4096,
            reasoning_effort: "max",
            tools: [
              {
                type: "function",
                function: {
                  name: "new_marker",
                  parameters: { type: "object", properties: {} },
                },
              },
            ],
          }
        : original;
    const messages = [
      { role: "user", content: "Continue using the recorded result" },
    ];
    const old = await body(
      await next.ask(messages, {
        ...requested,
        model: "qfmodel",
        headers: {
          "x-qoder-recovery": "reuse-results",
          "x-qoder-recovery-message-id": inspect.inFlight.messageId,
          "x-qoder-recovery-generation": inspect.inFlight.generation,
        },
      }),
    );
    assert.equal(old.content, "Original round finished");
    assert.equal(next.inputs[0].model, "qmodel_latest");
    await body(
      await next.ask(
        [
          ...messages,
          old,
          { role: "user", content: "Now apply the new settings" },
        ],
        { ...requested, model: "qfmodel" },
      ),
    );
    assert.equal(next.inputs[1].model, "qfmodel");
  });

test("reload accepts a pure result after the caller prunes its original assistant descriptor", async (t) => {
  const root = await directory(t);
  let effects = 0;
  const first = reliabilityFixture(
    async function* ({ call }) {
      await call({ name: "read_marker", arguments: {} });
    },
    { stateDir: root },
  );
  const offered = await body(await first.ask([user]));
  effects++;
  await first.bridge.close();
  const next = reliabilityFixture(
    async function* ({ message }) {
      const text = message.message.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
      assert.ok(text.includes("RESULT_WITHOUT_DESCRIPTOR"));
      assert.ok(text.includes("read_marker"));
      yield {
        type: "result",
        subtype: "success",
        result: "Recovered without the old descriptor",
      };
    },
    { stateDir: root },
  );
  t.after(next.bridge.close);
  const reply = await body(
    await next.ask([
      { role: "user", content: "A compacted summary" },
      result(offered, "RESULT_WITHOUT_DESCRIPTOR"),
    ]),
  );
  assert.equal(reply.content, "Recovered without the old descriptor");
  assert.equal(effects, 1);
  assert.equal(next.inputs.length, 1);
});

for (const damage of ["missing", "corrupt"])
  test(`recovery never guesses a ${damage} original configuration snapshot`, async (t) => {
    const root = await directory(t);
    const first = reliabilityFixture(
      async function* ({ call }) {
        await call({ name: "read_marker", arguments: {} });
      },
      { stateDir: root },
    );
    const offered = await body(
      await first.ask([user], {
        system: "Private original settings",
        max_tokens: 256,
        reasoning_effort: "low",
      }),
    );
    await first.bridge.close();
    const next = reliabilityFixture(
      async function* () {
        throw Error("An unknown snapshot was dispatched");
      },
      { stateDir: root },
    );
    t.after(next.bridge.close);
    const status = await (
      await next.ask([user], { headers: { "x-qoder-recovery": "inspect" } })
    ).json();
    const round = status.ledger.rounds.find(
      (r) => r.operationId === status.inFlight.messageId,
    );
    assert.match(round.configurationRef, /^[a-f0-9]{64}$/);
    const file = join(
      root,
      "reliability",
      status.ledger.key,
      "configurations",
      round.configurationRef + ".json",
    );
    if (damage === "missing") await rm(file);
    else
      await writeFile(
        file,
        JSON.stringify({ model: "changed-after-recording" }),
      );
    await assert.rejects(
      next.ask([offered, result(offered, "Known result")], {
        model: "qfmodel",
      }),
      {
        code:
          damage === "missing"
            ? "qoder_recovery_snapshot_missing"
            : "qoder_configuration_corrupt",
      },
    );
    assert.equal(next.inputs.length, 0);
    assert.equal(next.launches.length, 0);
  });
