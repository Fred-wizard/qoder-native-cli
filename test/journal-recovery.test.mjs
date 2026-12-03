import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { reliabilityFixture } from "../fixtures/reliability-sdk.mjs";

async function state(t) {
  const root = await mkdtemp(join(tmpdir(), "qoder-journal-window-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}
async function restorePending(root, saved) {
  const record = JSON.parse(saved.raw);
  for (const key of [saved.key, ...record.legacyKeys])
    await writeFile(join(root, "index", key + ".json"), saved.raw);
}
for (const terminal of ["failure", "success"])
  test(`durable ${terminal} evidence settles a crash before index cleanup`, async (t) => {
    const root = await state(t),
      transcripts = new Map();
    let saved;
    const first = reliabilityFixture(
      async function* () {
        if (terminal === "failure")
          yield {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            error_code: "429",
            error_message: "Known terminal failure",
          };
        else
          yield {
            type: "result",
            subtype: "success",
            result: "Known terminal reply",
          };
      },
      {
        stateDir: root,
        transcripts,
        trace: (event) => {
          if (event.event === "sdk_user_message")
            saved = {
              key: event.chatKey,
              raw: readFileSync(
                join(root, "index", event.chatKey + ".json"),
                "utf8",
              ),
            };
        },
      },
    );
    const initial = { role: "user", content: "Initial request" };
    const response = await (await first.ask([initial])).json();
    await first.bridge.close();
    assert.ok(saved);
    await restorePending(root, saved);
    const next = reliabilityFixture(
      async function* ({ message }) {
        assert.deepEqual(message.message.content, [
          { type: "text", text: "Continue after terminal evidence" },
        ]);
        yield {
          type: "result",
          subtype: "success",
          result: "Continued safely",
        };
      },
      { stateDir: root, transcripts },
    );
    t.after(next.bridge.close);
    const history =
      terminal === "success"
        ? [
            initial,
            response.choices[0].message,
            { role: "user", content: "Continue after terminal evidence" },
          ]
        : [{ role: "user", content: "Continue after terminal evidence" }];
    const actual = await (await next.ask(history)).json();
    assert.equal(actual.choices[0].message.content, "Continued safely");
    assert.equal(next.inputs.length, 1);
    if (terminal === "success")
      assert.equal(next.launches[0].resume, first.launches[0].nativeId);
  });

for (const wrong of ["operation", "generation"])
  test(`rejected conditional recovery does not publish a generation for wrong ${wrong}`, async (t) => {
    const root = await state(t);
    const first = reliabilityFixture(
      async function* ({ call }) {
        await call({ name: "read_marker", arguments: {} });
      },
      { stateDir: root },
    );
    await first.ask([{ role: "user", content: "Read the marker" }]);
    await first.bridge.close();
    const next = reliabilityFixture(
      async function* () {
        throw Error("Stale recovery dispatched");
      },
      { stateDir: root },
    );
    t.after(next.bridge.close);
    const report = await (
      await next.ask([{ role: "user", content: "Inspect" }], {
        headers: { "x-qoder-recovery": "inspect" },
      })
    ).json();
    const path = join(root, "reliability", report.ledger.key, "binding.json");
    const before = await readFile(path, "utf8");
    await assert.rejects(
      next.ask([{ role: "user", content: "Continue" }], {
        headers: {
          "x-qoder-recovery": "reuse-results",
          "x-qoder-recovery-message-id":
            wrong === "operation" ? "wrong" : report.inFlight.messageId,
          "x-qoder-recovery-generation":
            wrong === "generation" ? "wrong" : report.inFlight.generation,
        },
      }),
      { code: "qoder_recovery_conflict" },
    );
    assert.equal(await readFile(path, "utf8"), before);
    assert.equal(next.inputs.length, 0);
  });
