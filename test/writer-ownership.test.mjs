import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  readFile,
  symlink,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createReliabilityStore } from "../src/reliability.mjs";
const key = "a".repeat(64);
async function root(t) {
  const p = await mkdtemp(join(tmpdir(), "qoder-owner-"));
  t.after(() => rm(p, { recursive: true, force: true, maxRetries: 5 }));
  return p;
}
async function start(t, dir, runtime = process.execPath) {
  const child = spawn(
    runtime,
    [
      fileURLToPath(new URL("../fixtures/writer-child.mjs", import.meta.url)),
      dir,
      key,
    ],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  t.after(() => child.kill());
  const output = await new Promise((resolve, reject) => {
    child.stdout.once("data", (b) => resolve(JSON.parse(String(b))));
    child.once("error", reject);
  });
  return { child, output };
}
test("a second process cannot own a live writer; a dead writer can be reclaimed", async (t) => {
  const dir = await root(t);
  const first = await start(t, dir);
  assert.equal(first.output.ready, true);
  await assert.rejects(createReliabilityStore(dir).acquire(key), {
    code: "qoder_session_busy",
  });
  const exited = once(first.child, "exit");
  first.child.kill();
  await exited;
  const recovered = await createReliabilityStore(dir).acquire(key);
  assert.notEqual(recovered.generation, first.output.generation);
  await recovered.release();
});

test(
  "Windows production writer gates exclude Node and Magpie Bun across runtimes",
  { skip: process.platform !== "win32" || !process.env.QODER_TEST_BUN },
  async (t) => {
    for (const [owner, contender] of [
      [process.execPath, process.env.QODER_TEST_BUN],
      [process.env.QODER_TEST_BUN, process.execPath],
    ]) {
      const dir = await root(t);
      const first = await start(t, dir, owner);
      assert.equal(first.output.ready, true);
      const other = await start(t, dir, contender);
      assert.equal(other.output.ready, false);
      assert.equal(other.output.code, "qoder_session_busy");
      const gone = once(first.child, "exit");
      first.child.kill();
      await gone;
      const lease = await createReliabilityStore(dir).acquire(key);
      await lease.release();
    }
  },
);
test("late operations from a released generation cannot overwrite the new writer", async (t) => {
  const dir = await root(t);
  const store = createReliabilityStore(dir),
    old = await store.acquire(key);
  await old.release();
  const current = await store.acquire(key);
  await assert.rejects(old.round("old-operation", "native_finished"), {
    code: "qoder_stale_generation",
  });
  await current.round("new-operation", "prepared");
  assert.equal(
    (await store.inspect(key)).binding.generation,
    current.generation,
  );
  await current.release();
});
test("compound failure leaves exact cleanup evidence and conditional repair retains data", async (t) => {
  const dir = await root(t);
  const first = await start(t, dir);
  const gone = once(first.child, "exit");
  first.child.kill();
  await gone;
  const state = join(dir, "reliability", key);
  await writeFile(
    join(state, "reaper.json"),
    JSON.stringify({
      version: 1,
      pid: first.output.pid,
      generation: "dead-cleanup",
      nonce: "cleanup-evidence",
    }),
  );
  const store = createReliabilityStore(dir),
    status = await store.inspect(key);
  assert.equal(status.cleanup.alive, false);
  assert.equal(status.cleanup.nonce, "cleanup-evidence");
  if (!status.storageRecoverySupported) return;
  await assert.rejects(
    store.recoverStorage(key, {
      writerFingerprint: "stale",
      cleanupFingerprint: status.cleanup.fingerprint,
    }),
    { code: "qoder_recovery_conflict" },
  );
  const proof = await store.recoverStorage(key, {
    writerFingerprint: status.writer.fingerprint,
    cleanupFingerprint: status.cleanup.fingerprint,
  });
  assert.equal(proof.receiptsRetained, true);
  assert.equal((await store.inspect(key)).cleanup, null);
  const next = await store.acquire(key);
  await next.release();
});
test(
  "Windows junction and case aliases share one physical writer gate",
  { skip: process.platform !== "win32" },
  async (t) => {
    const dir = await root(t),
      alias = dir + "-junction";
    await symlink(dir, alias, "junction");
    t.after(() => rm(alias, { force: true }));
    const first = await start(t, dir);
    await assert.rejects(createReliabilityStore(alias).acquire(key), {
      code: "qoder_session_busy",
    });
    await assert.rejects(
      createReliabilityStore(dir.toUpperCase()).acquire(key),
      { code: "qoder_session_busy" },
    );
    const gone = once(first.child, "exit");
    first.child.kill();
    await gone;
    const next = await createReliabilityStore(alias).acquire(key);
    await next.release();
  },
);
