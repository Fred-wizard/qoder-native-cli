import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reliabilityFixture } from "../fixtures/reliability-sdk.mjs";

const stateDir = await mkdtemp(join(tmpdir(), "qoder-reliability-measure-"));
const events = [];
const transcripts = new Map();
let executions = 0,
  clientRequests = 0,
  clientInspections = 0;
function track(fixture) {
  const original = fixture.ask;
  fixture.ask = (messages, options) => {
    clientRequests++;
    if (options?.headers?.["x-qoder-recovery"] === "inspect")
      clientInspections++;
    return original(messages, options);
  };
  return fixture;
}
const initial = reliabilityFixture(
  async function* ({ call }) {
    const value = await call({ name: "read_marker", arguments: {} });
    yield { type: "result", subtype: "success", result: value.content[0].text };
  },
  { stateDir, transcripts, trace: (event) => events.push(event) },
);
track(initial);
let resumed;
try {
  const image = (data) => ({
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
  });
  const history = [
    { role: "user", content: [image("AAAA")] },
    { role: "assistant", content: "Earlier reply" },
    {
      role: "user",
      content: [image("BBBB"), { type: "text", text: "Read the marker" }],
    },
  ];
  const assistant = (await (await initial.ask(history)).json()).choices[0]
    .message;
  executions++;
  const pruned = [
    assistant,
    {
      role: "tool",
      tool_call_id: assistant.tool_calls[0].id,
      content: "MEASURED_ONCE",
    },
  ];
  const complete = (await (await initial.ask(pruned)).json()).choices[0]
    .message;
  await assert.rejects(initial.ask(pruned), {
    code: "tool_result_already_consumed",
  });
  await assert.rejects(
    initial.ask([assistant, { ...pruned[1], content: "CONFLICT" }]),
    { code: "qoder_tool_receipt_conflict" },
  );
  const status = await (
    await initial.ask(history, { headers: { "x-qoder-recovery": "inspect" } })
  ).json();
  assert.equal(status.ledger.receipts[0].phase, "acknowledged");
  await initial.bridge.close();
  resumed = reliabilityFixture(
    async function* ({ message }) {
      assert.deepEqual(message.message.content, [
        { type: "text", text: "Next turn" },
      ]);
      yield { type: "result", subtype: "success", result: "Continued" };
    },
    { stateDir, transcripts, trace: (event) => events.push(event) },
  );
  track(resumed);
  await resumed.ask(
    [...pruned, complete, { role: "user", content: "Next turn" }],
    { model: "qfmodel" },
  );
  assert.equal(resumed.launches[0].resume, initial.launches[0].nativeId);
  const submissions = events.filter((e) => e.event === "sdk_user_message");
  const report = {
    surface: "offline public SDK contract",
    clientRequests,
    clientInspections,
    sdkUserSubmissions: submissions.length,
    sdkToolCallbackBatches: events.filter((e) => e.event === "sdk_tool_results")
      .length,
    callerFixtureExecutions: executions,
    duplicateSdkSubmissions: submissions.length - 2,
    historicalImports: submissions.filter((e) => e.replayedMessages > 0).length,
    incrementalSubmissions: submissions.filter(
      (e) => e.newMessages === 1 && e.replayedMessages === 0,
    ).length,
    nativeResumes: events.filter((e) => e.event === "resume").length,
    nativeImageBlocks: initial.inputs[0].message.message.content.filter(
      (p) => p.type === "image",
    ).length,
    nativeHttpRequests: null,
    nativeHttpRequestsReason:
      "The SDK interface does not expose the CLI's complete HTTP request count.",
    stateDir,
  };
  assert.equal(report.sdkUserSubmissions, 2);
  assert.equal(report.callerFixtureExecutions, 1);
  assert.equal(report.nativeImageBlocks, 2);
  console.log(JSON.stringify(report));
} finally {
  await initial.bridge.close();
  await resumed?.bridge.close();
}
