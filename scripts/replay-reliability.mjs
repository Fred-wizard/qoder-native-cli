import { spawnSync } from "node:child_process";
const result = spawnSync(
  process.execPath,
  [
    "--test",
    "test/image-dispatch.test.mjs",
    "test/reliability.test.mjs",
    "test/model-sequence.test.mjs",
    "test/writer-ownership.test.mjs",
  ],
  { stdio: "inherit", windowsHide: true },
);
process.exit(result.status ?? 1);
