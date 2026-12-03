import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  readFile,
  writeFile,
  unlink,
  rm,
  mkdir,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createReliabilityStore, fingerprint } from "../src/reliability.mjs";

async function receipt(t) {
  const root = await mkdtemp(join(tmpdir(), "qoder-result-bytes-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const key = "c".repeat(64),
    store = createReliabilityStore(root),
    lease = await store.acquire(key);
  t.after(() => lease.release());
  const operationId = randomUUID(),
    id = "call_result_bytes";
  await lease.offer(operationId, randomUUID(), [
    { id, name: "read_marker", args: {} },
  ]);
  const value = {
    content: [{ type: "text", text: "AUTHORITATIVE_RESULT" }],
    isError: false,
  };
  const input = { id, ...value };
  const [recorded] = await lease.recordResults([input]);
  return {
    store,
    key,
    lease,
    operationId,
    id,
    value,
    input,
    path: join(
      root,
      "reliability",
      key,
      "results",
      recorded.resultDigest + ".json",
    ),
    digest: recorded.resultDigest,
  };
}

test("equal authoritative result retransmission rebuilds missing payload bytes", async (t) => {
  const r = await receipt(t);
  await unlink(r.path);
  await r.lease.recordResults([r.input]);
  const stored = JSON.parse(await readFile(r.path, "utf8"));
  assert.deepEqual(stored, r.value);
  assert.equal(fingerprint(stored), r.digest);
  assert.equal(
    (await r.store.inspect(r.key, { includeResults: true })).receipts[0]
      .resultEvidence.status,
    "verified",
  );
});

test("equal retransmission rejects corrupt payload bytes and retains the corrupt evidence", async (t) => {
  const r = await receipt(t);
  const corrupted = JSON.stringify({
    content: [{ type: "text", text: "CORRUPTED_RESULT" }],
    isError: false,
  });
  await writeFile(r.path, corrupted);
  await assert.rejects(r.lease.recordResults([r.input]), {
    code: "qoder_tool_receipt_corrupt",
  });
  assert.equal(await readFile(r.path, "utf8"), corrupted);
  await writeFile(r.path, "{incomplete-json");
  await assert.rejects(r.lease.recordResults([r.input]), {
    code: "qoder_tool_receipt_corrupt",
  });
  assert.equal(await readFile(r.path, "utf8"), "{incomplete-json");
  const report = await r.store.inspect(r.key, { includeResults: true });
  assert.equal(report.receipts[0].resultEvidence.status, "corrupt");
  assert.equal(report.receipts[0].result, null);
});

test("unavailable result bytes remain explicit without losing a local forwarding fact", async (t) => {
  const r = await receipt(t);
  await unlink(r.path);
  await mkdir(r.path);
  await assert.rejects(r.lease.recordResults([r.input]));
  const fact = await r.lease.forwarded(r.id);
  assert.equal(fact.phase, "forwarded");
  assert.equal(fact.resultEvidence.status, "unavailable");
  const report = await r.store.inspect(r.key, { includeResults: true });
  assert.equal(report.receipts[0].phase, "forwarded");
  assert.equal(report.receipts[0].resultEvidence.status, "unavailable");
  assert.equal(report.receipts[0].result, null);
});

test("missing payload does not erase forwarded or acknowledged delivery facts", async (t) => {
  const r = await receipt(t);
  await r.lease.forwarded(r.id);
  await unlink(r.path);
  const forwarded = await r.lease.forwarded(r.id);
  assert.equal(forwarded.resultEvidence.status, "missing");
  let report = await r.store.inspect(r.key, { includeResults: true });
  assert.equal(report.receipts[0].phase, "forwarded");
  assert.equal(report.receipts[0].resultEvidence.status, "missing");
  assert.equal(report.receipts[0].result, null);
  await r.lease.recordResults([r.input]);
  assert.equal((await r.store.inspect(r.key)).receipts[0].phase, "forwarded");
  const evidence = { kind: "native_turn_completed", sessionId: randomUUID() };
  await r.lease.confirm(r.operationId, evidence);
  await unlink(r.path);
  report = await r.store.inspect(r.key, { includeResults: true });
  assert.equal(report.receipts[0].phase, "acknowledged");
  assert.deepEqual(report.receipts[0].nativeAck, evidence);
  assert.equal(report.receipts[0].resultEvidence.status, "missing");
  await r.lease.recordResults([r.input]);
  report = await r.store.inspect(r.key, { includeResults: true });
  assert.equal(report.receipts[0].phase, "acknowledged");
  assert.equal(report.receipts[0].resultEvidence.status, "verified");
});
