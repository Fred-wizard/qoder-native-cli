import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { reliabilityFixture } from "../fixtures/reliability-sdk.mjs";

const decode = async (response) => (await response.json()).choices[0].message;
for (const seed of [11, 42, 409]) {
  test(
    `generated continuous lifecycle sequence seed ${seed}`,
    { timeout: 20000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "qoder-model-sequence-"));
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
      const oracle = {
        externalEffects: 0,
        model: "qmodel_latest",
        resultsRecorded: false,
      };
      const commands = [];
      const recordedThenCrash = seed % 2 === 0;
      const keepDescriptor = seed % 3 === 0;
      const marker = `MODEL_RESULT_${seed}`;
      let firstBridge,
        cut = false;
      const first = reliabilityFixture(
        async function* ({ call }) {
          const result = await call({ name: "read_marker", arguments: {} });
          yield {
            type: "result",
            subtype: "success",
            result: result.content[0].text,
          };
        },
        {
          stateDir: root,
          trace: (event) => {
            if (cut && event.event === "sdk_tool_results")
              void firstBridge.close();
          },
        },
      );
      firstBridge = first.bridge;
      t.after(first.bridge.close);
      const original = {
        system: "Original model-check policy",
        reasoning_effort: "low",
        max_tokens: 256,
      };
      const initial = {
        role: "user",
        content: "Read the marker for this long conversation.",
      };
      commands.push("new-chat", "dispatch-caller-tool");
      const offered = await decode(await first.ask([initial], original));
      oracle.externalEffects++;
      const result = {
        role: "tool",
        tool_call_id: offered.tool_calls[0].id,
        content: marker,
      };
      const summary = {
        role: "user",
        content: [
          { type: "text", text: "The earlier context was compacted." },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "U0VFRF9JTUc=",
            },
          },
        ],
      };
      commands.push("compact-history", "complete-external-action-once");
      if (recordedThenCrash) {
        cut = true;
        commands.push("persist-result", "disconnect-before-forward");
        await assert.rejects(first.ask([offered, result], original), {
          code: "cancelled",
        });
        oracle.resultsRecorded = true;
      } else commands.push("disconnect-before-delivery");
      await first.bridge.close();
      let step = 0;
      const next = reliabilityFixture(
        async function* ({ model, message }) {
          step++;
          if (step === 1) {
            assert.equal(
              model,
              oracle.model,
              JSON.stringify({ seed, commands }),
            );
            const text = message.message.content
              .filter((p) => p.type === "text")
              .map((p) => p.text)
              .join("");
            assert.ok(text.includes(marker));
            assert.ok(message.message.content.some((p) => p.type === "image"));
          } else assert.equal(model, "qfmodel");
          yield {
            type: "result",
            subtype: "success",
            result:
              step === 1
                ? "Recovered the original round"
                : "Applied the next model",
          };
        },
        { stateDir: root },
      );
      t.after(next.bridge.close);
      commands.push("reload", "inspect");
      const status = await (
        await next.ask([summary], {
          headers: { "x-qoder-recovery": "inspect" },
        })
      ).json();
      assert.equal(
        status.ledger.receipts[0].resultDigest !== null,
        oracle.resultsRecorded,
      );
      commands.push("recover-recorded-result-under-original-snapshot");
      const incoming = recordedThenCrash
        ? [summary]
        : keepDescriptor
          ? [summary, offered, result]
          : [summary, result];
      const headers = recordedThenCrash
        ? {
            "x-qoder-recovery": "reuse-results",
            "x-qoder-recovery-message-id": status.inFlight.messageId,
            "x-qoder-recovery-generation": status.inFlight.generation,
          }
        : {};
      const completed = await decode(
        await next.ask(incoming, {
          model: "qfmodel",
          system: "New policy is deferred",
          reasoning_effort: "high",
          max_tokens: 1024,
          headers,
        }),
      );
      assert.equal(oracle.externalEffects, 1);
      commands.push(
        "next-round-model-and-config",
        "same-account-credential-refresh",
      );
      const visible = incoming;
      await next.ask(
        [
          ...visible,
          completed,
          { role: "user", content: "Now use the next model" },
        ],
        {
          model: "qfmodel",
          system: "New policy is deferred",
          reasoning_effort: "high",
          max_tokens: 1024,
          auth: {
            type: "oauth",
            uid: "reliability-account",
            access: "refreshed-same-account",
          },
        },
      );
      assert.equal(next.inputs.length, 2);
      assert.equal(oracle.externalEffects, 1);
      assert.equal(step, 2);
      assert.ok(commands.includes("compact-history"));
    },
  );
}
