import { readFile } from "node:fs/promises";
import { createSessionIndex, defaultStateDir } from "../src/session-index.mjs";
import { createReliabilityStore } from "../src/reliability.mjs";
import { createNativeBridge } from "../src/native.mjs";
const [action, ...args] = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i += 2) {
  if (!args[i].startsWith("--") || args[i + 1] === undefined)
    throw Error("Use --name value arguments");
  options[args[i].slice(2)] = args[i + 1];
}
const root = options["state-root"] ?? defaultStateDir;
const store = createReliabilityStore(root);
if (action === "inspect") {
  if (!options.key)
    throw Error("inspect requires --key from the recovery response ledger");
  const index = await createSessionIndex(root).read(options.key);
  console.log(
    JSON.stringify(
      {
        object: "qoder.recovery",
        index,
        ledger: await store.inspect(options.key, {
          includeResults: options["include-results"] === "true",
        }),
        native: {
          status: "not_checked",
          reason: "This read-only command does not start the official CLI.",
        },
      },
      null,
      2,
    ),
  );
} else if (action === "repair-writer") {
  if (
    !options.key ||
    options["writer-fingerprint"] === undefined ||
    options["cleanup-fingerprint"] === undefined
  )
    throw Error(
      "repair-writer requires the key and both fingerprints from inspection; use none for an absent record",
    );
  console.log(
    JSON.stringify(
      await store.recoverStorage(options.key, {
        writerFingerprint:
          options["writer-fingerprint"] === "none"
            ? null
            : options["writer-fingerprint"],
        cleanupFingerprint:
          options["cleanup-fingerprint"] === "none"
            ? null
            : options["cleanup-fingerprint"],
      }),
    ),
  );
} else if (["restart", "reuse-results", "settle"].includes(action)) {
  if (
    !options.uid ||
    !options.chat ||
    !options.request ||
    !options.operation ||
    !options.generation
  )
    throw Error(
      "Recovery requires --uid, --chat, --request, --operation and --generation from inspect",
    );
  const request = JSON.parse(await readFile(options.request, "utf8"));
  const bridge = createNativeBridge({ stateDir: root });
  try {
    const response = await bridge(
      "http://local.invalid/v1/chat/completions",
      {
        headers: new Headers({
          "x-magpie-qoder-session": options.chat,
          "x-qoder-recovery": action,
          "x-qoder-recovery-message-id": options.operation,
          "x-qoder-recovery-generation": options.generation,
        }),
        body: JSON.stringify({ ...request, stream: false }),
      },
      { type: "oauth", uid: options.uid },
    );
    console.log(await response.text());
    if (!response.ok) process.exitCode = 1;
  } finally {
    await bridge.close();
  }
} else
  throw Error("Use inspect, repair-writer, settle, reuse-results or restart");

await new Promise((resolve) => process.stdout.write('', resolve));
process.exit(process.exitCode ?? 0);
