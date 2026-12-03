import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../integrations/dsh-magpie-session.mjs";

test("DSH sends a stable Magpie session ID for each new chat and continued turn", () => {
  let prepare;
  apply({ on(event, handler) {
    assert.equal(event, "llm-pi-ai/request-headers");
    prepare = handler;
  }});
  for (const sessionId of ["old-chat", "new-chat", "old-chat"]) {
    for (const purpose of ["main", "compaction"]) {
      const headers = new Headers({ "user-agent": "dsh-fixture", "x-existing": "kept" });
      const result = prepare({ baseURL: "http://127.0.0.1:3425/v1", sessionId, purpose }, headers, () => headers);
      assert.equal(result.get("x-deepseek-harness-session-id"),
        purpose === "compaction" ? `dsh-compaction:${sessionId}` : sessionId);
      assert.equal(result.get("x-existing"), "kept");
      assert.equal(result.get("user-agent"), "dsh-fixture");
    }
  }
  for (const baseURL of ["https://example.com/v1", "http://127.0.0.1:18878/v1", "https://example.com:3425/v1", "not a URL"]) {
    const headers = new Headers();
    prepare({ baseURL, sessionId: "chat" }, headers, () => headers);
    assert.equal(headers.get("x-deepseek-harness-session-id"), null);
  }
});

test("DSH rejects missing or invalid session identities", () => {
  let prepare;
  apply({ on(_event, handler) { prepare = handler; }});
  for (const sessionId of [undefined, null, "", 123, "a\r\nb", "x".repeat(257)]) {
    const headers = new Headers();
    prepare({ baseURL: "http://127.0.0.1:3425/v1", sessionId }, headers, () => headers);
    assert.equal(headers.get("x-deepseek-harness-session-id"), null);
  }
});
