import assert from "node:assert/strict";
import test from "node:test";
import { reliabilityFixture } from "../fixtures/reliability-sdk.mjs";
const a = Buffer.from("old image contents").toString("base64"),
  b = Buffer.from("new image contents").toString("base64");
const image = (data) => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data },
});
for (const mode of ["cold", "completed-tool-history"])
  test(`SDK dispatch preserves historical native images for ${mode}`, async (t) => {
    const f = reliabilityFixture(async function* ({ message }) {
      yield { type: "result", subtype: "success", result: "captured" };
    });
    t.after(f.bridge.close);
    const first = {
      role: "user",
      content: [{ type: "text", text: "Old context" }, image(a)],
    };
    const history =
      mode === "cold"
        ? [
            first,
            { role: "assistant", content: "Earlier reply" },
            {
              role: "user",
              content: [
                image(b),
                { type: "text", text: "Keep literal base64 QUJD in text" },
              ],
            },
          ]
        : [
            first,
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "old-read",
                  type: "function",
                  function: { name: "read_marker", arguments: "{}" },
                },
              ],
            },
            {
              role: "tool",
              tool_call_id: "old-read",
              content: [{ type: "text", text: "Already executed" }, image(b)],
            },
          ];
    await f.ask(history);
    const parts = f.inputs[0].message.message.content;
    assert.deepEqual(
      parts.filter((p) => p.type === "image").map((p) => p.source.data),
      [a, b],
    );
    const text = parts
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    assert.ok(!text.includes(a) && !text.includes(b));
    if (mode === "cold") assert.ok(text.includes("literal base64 QUJD"));
    else
      assert.ok(text.includes("old-read") && text.includes("Already executed"));
  });
