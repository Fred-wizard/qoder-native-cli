import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { BridgeError } from "./errors.mjs";

export const fingerprint = (value) =>
  createHash("sha256")
    .update(
      JSON.stringify(value, (_, item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? Object.fromEntries(
              Object.keys(item)
                .sort()
                .map((k) => [k, item[k]]),
            )
          : item,
      ),
    )
    .digest("hex");
const fail = (code, message) => new BridgeError(409, code, message);
async function read(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}
async function readResult(path, digest) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw fail(
      "qoder_tool_receipt_corrupt",
      "A stored result payload is not valid JSON.",
    );
  }
  if (fingerprint(value) !== digest)
    throw fail(
      "qoder_tool_receipt_corrupt",
      "A stored result payload failed its digest check.",
    );
  return value;
}
async function inspectResult(dir, receipt, includeResult) {
  if (!receipt.resultRef) return { resultEvidence: { status: "not_recorded" } };
  const path = join(dir, "results", receipt.resultRef + ".json");
  try {
    if (includeResult) {
      const result = await readResult(path, receipt.resultDigest);
      return {
        result,
        resultEvidence: { status: result === null ? "missing" : "verified" },
      };
    }
    const info = await stat(path);
    if (!info.isFile())
      return { resultEvidence: { status: "unavailable", code: "not_a_file" } };
    return { resultEvidence: { status: "present_unverified" } };
  } catch (error) {
    if (error.code === "ENOENT")
      return { resultEvidence: { status: "missing" } };
    if (error.code === "qoder_tool_receipt_corrupt")
      return {
        ...(includeResult && { result: null }),
        resultEvidence: { status: "corrupt", code: error.code },
      };
    return {
      ...(includeResult && { result: null }),
      resultEvidence: {
        status: "unavailable",
        code: error.code ?? "read_failed",
      },
    };
  }
}
async function replace(path, value) {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}
const alive = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "ESRCH" ? false : null;
  }
};
const resultValue = (result) => ({
  content: result.content,
  isError: result.isError === true,
});
const isDigest = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function checkedReceipt(value, key) {
  if (!value) return null;
  if (
    value.version !== 1 ||
    value.ownerKey !== key ||
    typeof value.toolId !== "string" ||
    !isDigest(value.inputDigest) ||
    !["awaiting_result", "recorded", "forwarded", "acknowledged"].includes(
      value.phase,
    ) ||
    (value.resultDigest !== null && !isDigest(value.resultDigest)) ||
    (value.resultRef !== undefined && value.resultRef !== value.resultDigest)
  )
    throw fail(
      "qoder_tool_receipt_corrupt",
      "A receipt has invalid ownership or payload metadata.",
    );
  return value;
}

export function createReliabilityStore(root) {
  const base = join(root, "reliability");
  const directory = (key) => {
    if (!/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid private session key");
    return join(base, key);
  };
  const kernelSupported =
    process.platform === "win32" || process.platform === "linux";
  async function kernelGate(key) {
    const physical = await realpath(directory(key));
    const canonical =
      process.platform === "win32" ? physical.toLowerCase() : physical;
    const name = "magpie-qoder-" + fingerprint([canonical, key]);
    const address =
      process.platform === "win32" ? "\\\\.\\pipe\\" + name : "\0" + name;
    const gate = createServer();
    try {
      await new Promise((ok, no) => {
        gate.once("error", no);
        gate.listen(address, ok);
      });
    } catch (e) {
      if (e.code === "EADDRINUSE")
        throw fail(
          "qoder_session_busy",
          "Another process owns this Qoder chat.",
        );
      throw e;
    }
    return gate;
  }
  async function inspect(key, { includeResults = false } = {}) {
    const dir = directory(key);
    const writer = await read(join(dir, "writer.json"));
    const cleanup = await read(join(dir, "reaper.json"));
    const binding = await read(join(dir, "binding.json"));
    let names = [];
    try {
      names = await readdir(join(dir, "receipts"));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    const receipts = [];
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const item = checkedReceipt(await read(join(dir, "receipts", name)), key);
      if (!item) continue;
      const { resultRef, args, ...metadata } = item;
      receipts.push({
        ...metadata,
        ...(resultRef && { resultRef }),
        ...(includeResults && { args }),
        ...(await inspectResult(dir, item, includeResults)),
      });
    }
    let roundNames = [];
    try {
      roundNames = await readdir(join(dir, "rounds"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const rounds = [];
    for (const name of roundNames.filter((n) => n.endsWith(".json"))) {
      const round = await read(join(dir, "rounds", name));
      if (round) rounds.push(round);
    }
    return {
      version: 1,
      key,
      binding,
      rounds,
      writer: writer
        ? {
            generation: writer.generation,
            nonce: writer.nonce,
            pid: writer.pid,
            alive: alive(writer.pid),
            fingerprint: fingerprint(writer),
          }
        : null,
      cleanup: cleanup
        ? {
            generation: cleanup.generation,
            nonce: cleanup.nonce,
            pid: cleanup.pid,
            alive: alive(cleanup.pid),
            fingerprint: fingerprint(cleanup),
          }
        : null,
      storageRecoverySupported: kernelSupported,
      receipts,
    };
  }
  async function acquire(key, { beforeClaim } = {}) {
    const dir = directory(key);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const lock = join(dir, "writer.json"),
      reaper = join(dir, "reaper.json");
    const token = {
      version: 1,
      generation: randomUUID(),
      pid: process.pid,
      nonce: randomUUID(),
      guard: kernelSupported ? "kernel" : "file",
    };
    let gate;
    if (kernelSupported) {
      gate = await kernelGate(key);
      try {
        const old = await read(lock);
        if (old && old.guard !== "kernel" && alive(old.pid) !== false)
          throw fail(
            "qoder_writer_recovery_required",
            "A legacy file writer must stop before a kernel-guarded takeover.",
          );
        await replace(lock, token);
      } catch (e) {
        await new Promise((ok) => gate.close(ok));
        throw e;
      }
    } else
      for (let attempt = 0; ; attempt++) {
        let handle;
        try {
          handle = await open(lock, "wx", 0o600);
          await handle.writeFile(JSON.stringify(token));
          await handle.sync();
          await handle.close();
          break;
        } catch (e) {
          await handle?.close().catch(() => {});
          if (e.code !== "EEXIST") throw e;
          let owner;
          try {
            owner = await read(lock);
          } catch {
            throw fail(
              "qoder_writer_recovery_required",
              "The writer record is unreadable; inspect storage before recovery.",
            );
          }
          if (!owner) continue;
          if (
            typeof owner.nonce !== "string" ||
            typeof owner.generation !== "string" ||
            !Number.isSafeInteger(owner.pid)
          )
            throw fail(
              "qoder_writer_recovery_required",
              "The writer record lacks ownership evidence.",
            );
          if (alive(owner.pid) !== false) {
            if (owner.pid === process.pid && attempt < 40) {
              await delay(10);
              continue;
            }
            throw fail(
              "qoder_session_busy",
              "Another process owns this Qoder chat.",
            );
          }
          let cleanup;
          try {
            cleanup = await open(reaper, "wx", 0o600);
            await cleanup.writeFile(JSON.stringify(token));
            await cleanup.sync();
            const current = await read(lock);
            if (current?.nonce === owner.nonce && alive(current.pid) === false)
              await unlink(lock);
          } catch (error) {
            if (error.code === "EEXIST")
              throw fail(
                "qoder_writer_recovery_required",
                "A prior writer cleanup needs inspection; no ownership was stolen.",
              );
            throw error;
          } finally {
            if (cleanup) {
              await cleanup.close();
              await unlink(reaper).catch(() => {});
            }
          }
        }
      }
    try {
      await beforeClaim?.();
      await replace(join(dir, "binding.json"), {
        version: 1,
        generation: token.generation,
        pid: token.pid,
        guard: token.guard,
        claimedAt: new Date().toISOString(),
      });
      await mkdir(join(dir, "receipts"), { recursive: true, mode: 0o700 });
      await mkdir(join(dir, "results"), { recursive: true, mode: 0o700 });
      await mkdir(join(dir, "rounds"), { recursive: true, mode: 0o700 });
      await mkdir(join(dir, "configurations"), {
        recursive: true,
        mode: 0o700,
      });
    } catch (e) {
      const owned = await read(lock).catch(() => null);
      if (owned?.nonce === token.nonce) await unlink(lock).catch(() => {});
      if (gate) await new Promise((ok) => gate.close(ok));
      throw e;
    }
    let queue = Promise.resolve(),
      closing = false,
      releaseTask;
    async function assertOwner() {
      const owner = await read(lock),
        binding = await read(join(dir, "binding.json"));
      if (
        owner?.nonce !== token.nonce ||
        binding?.generation !== token.generation ||
        (gate && !gate.listening)
      )
        throw fail(
          "qoder_stale_generation",
          "The Qoder writer generation no longer owns this chat.",
        );
    }
    const lease = {
      key,
      generation: token.generation,
      run(action) {
        if (closing)
          return Promise.reject(
            fail("qoder_stale_generation", "This Qoder writer is closed."),
          );
        const next = queue
          .catch(() => {})
          .then(async () => {
            await assertOwner();
            return action();
          });
        queue = next;
        return next;
      },
      release() {
        if (releaseTask) return releaseTask;
        closing = true;
        releaseTask = (async () => {
          await queue.catch(() => {});
          try {
            const current = await read(lock);
            if (current?.nonce === token.nonce) await unlink(lock);
          } finally {
            if (gate) await new Promise((ok) => gate.close(ok));
          }
        })();
        return releaseTask;
      },
      async snapshot(configuration) {
        return lease.run(async () => {
          const ref = fingerprint(configuration),
            path = join(dir, "configurations", ref + ".json");
          const old = await read(path);
          if (old && fingerprint(old) !== ref)
            throw fail(
              "qoder_configuration_corrupt",
              "The saved round configuration is corrupt.",
            );
          if (!old) await replace(path, configuration);
          return ref;
        });
      },
      async round(operationId, phase, details = {}) {
        return lease.run(async () => {
          const path = join(dir, "rounds", operationId + ".json");
          const old = await read(path);
          if (old && old.generation !== token.generation)
            throw fail(
              "qoder_stale_generation",
              "A different generation owns this round.",
            );
          await replace(path, {
            ...old,
            version: 1,
            operationId,
            generation: token.generation,
            phase,
            ...details,
            attemptIds: [
              ...new Set([
                ...(old?.attemptIds ?? []),
                ...(details.attemptId ? [details.attemptId] : []),
              ]),
            ],
            updatedAt: new Date().toISOString(),
          });
        });
      },
      async offer(operationId, nativeId, calls) {
        return lease.run(async () => {
          for (const call of calls) {
            const path = join(dir, "receipts", fingerprint(call.id) + ".json");
            const old = await read(path);
            const inputDigest = fingerprint({
              name: call.name,
              args: call.args,
            });
            if (
              old &&
              (old.operationId !== operationId ||
                old.inputDigest !== inputDigest)
            )
              throw fail(
                "qoder_tool_receipt_conflict",
                "This tool ID belongs to another input or round.",
              );
            if (!old)
              await replace(path, {
                version: 1,
                ownerKey: key,
                operationId,
                generation: token.generation,
                nativeId,
                toolId: call.id,
                name: call.name,
                args: call.args,
                inputDigest,
                phase: "awaiting_result",
                resultDigest: null,
                nativeAck: null,
              });
          }
        });
      },
      async recordResults(
        results,
        expected = { generation: token.generation },
      ) {
        return lease.run(async () => {
          const prepared = [];
          for (const result of results) {
            const path = join(
              dir,
              "receipts",
              fingerprint(result.id) + ".json",
            );
            const receipt = checkedReceipt(await read(path), key);
            if (!receipt)
              throw fail(
                "tool_result_mismatch",
                "The tool ID has no owned receipt.",
              );
            if (
              receipt.generation !== expected.generation ||
              (expected.operationId &&
                receipt.operationId !== expected.operationId)
            )
              throw fail(
                "qoder_stale_generation",
                "The result does not belong to the expected tool generation.",
              );
            const value = resultValue(result),
              resultDigest = fingerprint(value);
            if (receipt.resultDigest && receipt.resultDigest !== resultDigest)
              throw fail(
                "qoder_tool_receipt_conflict",
                "The same tool ID was returned with different content.",
              );
            const resultPath = join(dir, "results", resultDigest + ".json");
            const existingResult = await readResult(resultPath, resultDigest);
            prepared.push({
              path,
              receipt,
              value,
              resultDigest,
              resultPath,
              existingResult,
            });
          }
          for (const p of prepared) {
            if (p.existingResult === null) await replace(p.resultPath, p.value);
            if (p.receipt.resultDigest) continue;
            await replace(p.path, {
              ...p.receipt,
              resultDigest: p.resultDigest,
              resultRef: p.resultDigest,
              phase: "recorded",
              recordedAt: new Date().toISOString(),
              nativeAck: null,
            });
          }
          return prepared.map((p) => ({
            toolId: p.receipt.toolId,
            resultDigest: p.resultDigest,
          }));
        });
      },
      async forwarded(id) {
        return lease.run(async () => {
          const path = join(dir, "receipts", fingerprint(id) + ".json");
          const receipt = checkedReceipt(await read(path), key);
          if (!receipt?.resultDigest)
            throw fail(
              "qoder_tool_receipt_missing",
              "Persist the result before forwarding it.",
            );
          const payload = await inspectResult(dir, receipt, true);
          // This records a local delivery fact, even if recovery bytes were lost later.
          if (receipt.phase === "acknowledged")
            return {
              phase: receipt.phase,
              resultEvidence: payload.resultEvidence,
            };
          await replace(path, {
            ...receipt,
            phase: "forwarded",
            forwardedAt: new Date().toISOString(),
            nativeAck: null,
          });
          return { phase: "forwarded", resultEvidence: payload.resultEvidence };
        });
      },
      async confirm(operationId, evidence) {
        return lease.run(async () => {
          for (const name of await readdir(join(dir, "receipts"))) {
            const path = join(dir, "receipts", name),
              receipt = await read(path);
            if (receipt?.operationId === operationId && receipt.resultDigest)
              await replace(path, {
                ...receipt,
                phase: "acknowledged",
                nativeAck: evidence,
              });
          }
        });
      },
      async recover(operationId, generation, nativeObservation) {
        return lease.run(async () => {
          const path = join(dir, "rounds", operationId + ".json");
          const round = await read(path);
          if (!round || round.generation !== generation)
            throw fail(
              "qoder_recovery_conflict",
              "The inspected round generation changed.",
            );
          await replace(path, {
            ...round,
            previousPhase: round.phase,
            phase: "retired_with_recorded_results",
            resolution: {
              kind: "recorded_results_as_history",
              nativeObservation,
              byGeneration: token.generation,
              at: new Date().toISOString(),
            },
          });
        });
      },
    };
    return lease;
  }
  async function records(key, ids) {
    const dir = directory(key);
    return Promise.all(
      ids.map(async (id) => {
        const r = checkedReceipt(
          await read(join(dir, "receipts", fingerprint(id) + ".json")),
          key,
        );
        if (!r) return null;
        return {
          ...r,
          ...(r.resultRef && {
            result: await readResult(
              join(dir, "results", r.resultRef + ".json"),
              r.resultDigest,
            ),
          }),
        };
      }),
    );
  }
  async function configuration(key, ref) {
    if (typeof ref !== "string" || !/^[a-f0-9]{64}$/.test(ref))
      throw fail(
        "qoder_recovery_snapshot_missing",
        "The original round configuration was not recorded; do not infer it from current settings.",
      );
    const value = await read(
      join(directory(key), "configurations", ref + ".json"),
    );
    if (!value)
      throw fail(
        "qoder_recovery_snapshot_missing",
        "The original round configuration is missing.",
      );
    if (fingerprint(value) !== ref)
      throw fail(
        "qoder_configuration_corrupt",
        "The original round configuration failed its digest check.",
      );
    return value;
  }
  async function verifyResults(key, results) {
    const found = await records(
      key,
      results.map((r) => r.id),
    );
    for (let i = 0; i < found.length; i++) {
      const record = found[i];
      if (
        record?.resultDigest &&
        record.resultDigest !== fingerprint(resultValue(results[i]))
      )
        throw fail(
          "qoder_tool_receipt_conflict",
          "The same tool ID was returned with different content.",
        );
      if (record?.result && fingerprint(record.result) !== record.resultDigest)
        throw fail(
          "qoder_tool_receipt_corrupt",
          "The stored tool result is corrupt.",
        );
    }
    return found;
  }
  async function recoverStorage(key, expected) {
    if (!kernelSupported)
      throw fail(
        "qoder_writer_recovery_required",
        "Automatic storage cleanup is unsupported on this platform; preserve the evidence and stop all writers before offline repair.",
      );
    const gate = await kernelGate(key);
    try {
      const dir = directory(key),
        writer = await read(join(dir, "writer.json")),
        cleanup = await read(join(dir, "reaper.json"));
      if (
        (writer ? fingerprint(writer) : null) !== expected.writerFingerprint ||
        (cleanup ? fingerprint(cleanup) : null) !== expected.cleanupFingerprint
      )
        throw fail(
          "qoder_recovery_conflict",
          "Storage ownership changed since inspection.",
        );
      if (
        [writer, cleanup].some((owner) => owner && alive(owner.pid) !== false)
      )
        throw fail(
          "qoder_recovery_conflict",
          "A recorded owner is alive or its death cannot be proved.",
        );
      if (writer) await unlink(join(dir, "writer.json"));
      if (cleanup) await unlink(join(dir, "reaper.json"));
      return {
        recovered: true,
        checkpointsRetained: true,
        receiptsRetained: true,
      };
    } finally {
      await new Promise((ok) => gate.close(ok));
    }
  }
  return {
    acquire,
    inspect,
    records,
    verifyResults,
    recoverStorage,
    configuration,
    readRound: (key, operationId) => {
      if (!/^[0-9a-f-]{36}$/i.test(operationId))
        throw Error("Invalid round ID");
      return read(join(directory(key), "rounds", operationId + ".json"));
    },
  };
}
