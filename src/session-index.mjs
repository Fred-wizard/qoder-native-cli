import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const defaultStateDir = join(
  process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
  "magpie",
  "qoder-native-cli",
);

export const isNativeSessionId = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);

const isDigest = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validPrefix = (value) =>
  value &&
  Number.isSafeInteger(value.length) &&
  value.length > 0 &&
  isDigest(value.digest);
const validCheckpoint = (value) =>
  value &&
  isNativeSessionId(value.sessionId) &&
  validPrefix(value) &&
  (value.nativeAnchor === undefined || isNativeSessionId(value.nativeAnchor));
const validPending = (value) =>
  value &&
  isNativeSessionId(value.sessionId) &&
  isNativeSessionId(value.messageId) &&
  isDigest(value.fingerprint) &&
  [
    "prepared",
    "submitted",
    "awaiting_tools",
    "tool_results_submitted",
  ].includes(value.phase) &&
  Array.isArray(value.toolCallIds) &&
  value.toolCallIds.every((id) => typeof id === "string") &&
  validPrefix(value.requestPrefix) &&
  (value.phase !== "awaiting_tools" || validPrefix(value.toolPrefix)) &&
  value.operation?.fingerprint === value.fingerprint &&
  (value.operation.id === undefined || isDigest(value.operation.id));
const validReceipt = (value) =>
  value &&
  isDigest(value.id) &&
  isDigest(value.fingerprint) &&
  (value.failureCode === undefined ||
    (typeof value.failureCode === "string" &&
      /^[\w-]{1,64}$/.test(value.failureCode)));

export function createSessionIndex(root) {
  const index = join(root, "index");
  const entry = (key) => join(index, `${key}.json`);
  return {
    workspacePath() {
      return join(root, "workspace");
    },
    async workspace() {
      const path = join(root, "workspace");
      await mkdir(path, { recursive: true, mode: 0o700 });
      return path;
    },
    async raw(key) {
      try {
        return await readFile(entry(key), "utf8");
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    async archive(ownerKey, alias, raw) {
      const dir = join(root, "legacy-conflicts", ownerKey);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const hash = createHash("sha256").update(raw).digest("hex");
      const file = join(dir, alias + "." + hash + ".json");
      try {
        await writeFile(file, raw, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      return { alias, digest: hash, record: alias + "." + hash + ".json" };
    },
    async read(key) {
      let state;
      try {
        state = JSON.parse(await readFile(entry(key), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT")
          return {
            completed: null,
            inFlight: null,
            receipts: [],
            known: false,
            legacyKeys: [],
          };
        throw error;
      }
      if (state?.version === 1) {
        return {
          completed:
            state.stage === "complete" && validCheckpoint(state) ? state : null,
          inFlight: null,
          receipts: [],
          known: true,
          legacyKeys: [],
          ...(state.stage !== "complete" && {
            legacyUnknown: {
              version: 1,
              sessionId: state.sessionId,
              stage: state.stage,
            },
          }),
        };
      }
      if (
        state?.version !== 2 ||
        !(state.completed === null || validCheckpoint(state.completed)) ||
        !(state.inFlight === null || validPending(state.inFlight)) ||
        !Array.isArray(state.receipts) ||
        !state.receipts.every(validReceipt)
      ) {
        throw new Error("Invalid Qoder session index record");
      }
      return {
        completed: state.completed,
        inFlight: state.inFlight,
        receipts: state.receipts,
        known: true,
        identityKey: state.identityKey,
        legacyKeys: Array.isArray(state.legacyKeys)
          ? state.legacyKeys.filter(isDigest)
          : [],
      };
    },
    async write(key, state) {
      await mkdir(index, { recursive: true, mode: 0o700 });
      const temporary = join(index, `${key}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify({ version: 2, ...state }), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temporary, entry(key));
      } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
    },
  };
}
