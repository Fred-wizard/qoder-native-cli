# Verify a native provider candidate

Use a clean committed checkout with its pinned direct dependencies installed. Keep reports and test state outside the checkout. Use a G-drive directory on the Windows development host.

1. Run the complete offline suite with `npm test` and the provider's fixed-seed reliability command.
2. Create a manifest of the committed source, the resolved declared runtime dependency closure and the verification runtimes.

```powershell
node scripts/verify-artifact.mjs create <checkout> <report-dir>/manifest.json --plugin-runtime <magpie-bun-executable>
```

3. Copy exactly the manifest's source files to a fresh candidate directory. Resolve its dependencies to the tested versions. Do not copy credentials or private session state into the package.
4. Verify the actual candidate and run its offline tests.

```powershell
node scripts/verify-artifact.mjs verify <candidate> <report-dir>/manifest.json --plugin-runtime <magpie-bun-executable> --test --log <report-dir>/installed-tests.log
```

The manifest includes file content hashes, resolved package content hashes and dependency edges. External dynamic executable overrides are not part of that static closure. Check any configured CLI override separately. A runtime mismatch requires testing under the intended runtime and creating its own manifest.

5. Run a small real probe with the same Magpie Bun executable.

```powershell
<magpie-bun-executable> scripts/probe-native.mjs <candidate> <provider> <explicit-enabled-model> <report-dir>/native-probe.json
```

The provider is `qoder`, `workbuddy` or `workbuddy-ai`. The probe reads the current primary Magpie credential, checks Qoder's normal CLI account binding, and never changes sign-in or default models. The international probe verifies the effective model's current zero-rate status. It sends at most three client generation requests, executes one harmless local marker action, checks a pruned tool round and then tests reload continuation. It does not try another account or model on failure.

Use `--historical-image` only for a model that accepts image input. It adds a valid generated one-pixel historical PNG without adding client requests. Use `--auth-file <path>` when the private Magpie authentication file is elsewhere. Probe state and the independent action log are stored beside the report and must be treated as private data.

6. Run independent receipt-conflict, ownership, recovery and migration checks against the candidate. Match the manifest commit to the reviewed source commit. Repeat artifact verification after all checks.
7. Inspect active writers and exposed tool batches before synchronization. Drain the old generation before changing the provider preference. Unmodified old versions do not honor the new writer protocol and must not run concurrently against the same state.
8. Preserve the manifest, exact commit, dependency/runtime hashes, probe reports and any unverified capability in the release report.

A source test pass is not an installed-artifact pass. An HTTP 200 is not a tool execution count or a native persistence acknowledgement. A queue, quota or authentication failure leaves the real generation probe unverified. Do not turn an unavailable upstream into a passing result.

The probe records streamed queue feedback and requires a completed response. One-shot commands exit after managed queries close and their output is flushed. They do not invoke the SDK's global daemon-shutdown API or change its transport.
