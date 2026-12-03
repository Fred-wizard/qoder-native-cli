import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const defaultStateDir = join(
  process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
  "magpie",
  "qoder-native-cli",
);

export const isNativeSessionId = (value) => typeof value === "string" &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);

export function createSessionIndex(root) {
  const index = join(root, "index");
  const entry = (key) => join(index, `${key}.json`);
  return {
    async workspace() {
      const path = join(root, "workspace");
      await mkdir(path, { recursive: true, mode: 0o700 });
      return path;
    },
    async completed(key) {
      let state;
      try {
        state = JSON.parse(await readFile(entry(key), "utf8"));
      } catch (error) {
        if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
        throw error;
      }
      if (state?.version !== 1 || state.stage !== "complete" || !isNativeSessionId(state.sessionId) ||
        !Number.isSafeInteger(state.length) || state.length < 1 ||
        typeof state.digest !== "string" || !/^[a-f0-9]{64}$/.test(state.digest)) return null;
      return state;
    },
    async write(key, sessionId, completed) {
      await mkdir(index, { recursive: true, mode: 0o700 });
      const temporary = join(index, `${key}.${randomUUID()}.tmp`);
      const state = { version: 1, sessionId, stage: completed ? "complete" : "pending", ...completed };
      try {
        await writeFile(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
        await rename(temporary, entry(key));
      } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
    },
  };
}
