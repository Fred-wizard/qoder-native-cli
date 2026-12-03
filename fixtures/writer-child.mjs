import { createReliabilityStore } from "../src/reliability.mjs";
const [root, key] = process.argv.slice(2);
if (root && key) {
  try {
    const lease = await createReliabilityStore(root).acquire(key);
    console.log(
      JSON.stringify({
        ready: true,
        pid: process.pid,
        generation: lease.generation,
      }),
    );
    process.stdin.resume();
    process.stdin.on("end", async () => {
      await lease.release();
      process.exit(0);
    });
  } catch (e) {
    console.log(JSON.stringify({ ready: false, code: e.code }));
    process.exit(2);
  }
}
