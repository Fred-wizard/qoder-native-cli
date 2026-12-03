# Qoder session lifecycle and recovery

Generation still uses the official Qoder SDK and CLI. Authentication, model discovery, tool permission checks, reasoning output, output limits and auxiliary model selection retain their existing behavior.

## Identity and ownership

A named chat is identified by provider, account UID, region, tenant and client chat ID. Message history, access-token bytes and runtime settings are not this identity. A missing client chat ID retains the previous non-durable behavior and does not offer durable recovery.

Each active writer holds an exclusive kernel gate and a generation token. Windows uses a named pipe derived from the physical state directory returned by `realpath`, normalized for case. Node and the Magpie Bun runtime share this gate. Linux uses an abstract Unix socket. The process owns the gate through state comparison and publication, and releases it after queued writes finish. A late callback cannot use a released generation.

Windows Node/Node, Node/Magpie Bun and Magpie Bun/Node exclusion and dead-owner takeover were exercised locally. Linux abstract sockets and the conservative macOS file fallback were not exercised in this Windows run. The macOS fallback does not automatically remove ambiguous or incomplete cleanup ownership. Inspection reports the missing ownership evidence. Kernel-backed platforms support fingerprint-conditional dead-writer cleanup without adding another filesystem reaper level.

The original account and region remain part of ownership. A pending result cannot move to a different account, tenant or chat. New runtime settings apply at the next ordinary turn. Active tool results and reload recovery finish with the original model, system policy, effort, budget and tool permission snapshot. A model-only change uses the SDK's existing model-control behavior. A changed permission or system configuration starts a new native binding under the same logical chat.

## Private state

The default root remains `$XDG_STATE_HOME/magpie/qoder-native-cli`, or the user's `.local/state` equivalent.

| Record | Purpose |
| --- | --- |
| `index/<chat-key>.json` | Last completed client checkpoint and current operation. The version-2 compatibility envelope remains readable. |
| `reliability/<chat-key>/binding.json` | Current writer generation and process evidence. |
| `reliability/<chat-key>/rounds/<operation>.json` | Phase, native session, configuration reference and recovery resolution. |
| `reliability/<chat-key>/receipts/<tool-digest>.json` | Original operation, generation, tool ID, input digest, result digest and delivery evidence. |
| `reliability/<chat-key>/results/<result-digest>.json` | Independently stored normalized tool result. |
| `reliability/<chat-key>/configurations/<digest>.json` | The necessary original model, system, tools, effort and budget snapshot. It contains no authentication credential. |
| `legacy-conflicts/<chat-key>/*` | Original legacy index bytes retained before compatibility publication or on conflict. |

Result payloads and configuration snapshots are private recovery material. They can contain task data and images. They are not ordinary telemetry. Restrict access to the state directory. Standard inspection omits input arguments and result bodies. Use the local inspection command's explicit `--include-results true` only when the operator needs those payloads. Native CLI archives also continue to contain task content.

## State and evidence

The legacy index phase and the richer round and receipt evidence are interpreted together.

| State | Evidence | Accepted continuation |
| --- | --- | --- |
| Prepared | Versioned operation and original configuration saved before SDK input. | Cancel or retry a not-yet-dispatched operation using the existing checkpoint rules. |
| Possibly submitted | The SDK input iterator is about to yield the prompt. | Wait or inspect. This is not a provider HTTP acknowledgement. |
| Native confirmed | SDK output or a native tool invocation was observed. | Continue the same round. This does not claim an upstream billing acknowledgement. |
| Awaiting tools | The exact batch and independent input records were saved before exposure. | Accept its owned result IDs and input descriptions. Caller history may be pruned. |
| Results recorded | All accepted result payloads and digests were saved before callbacks resolve. | Reuse those records; reject different content for an existing ID. |
| Locally forwarded | The SDK tool callback was resolved. | Wait or inspect native history. Per-tool native acknowledgement remains unknown. |
| Native finished | The SDK reported terminal success and a client checkpoint was saved. | Resume the verified native session and submit only the new tail. |
| Cancel requested | A caller requested cancellation or closed an active operation. | Inspect before deciding whether to continue. |
| Confirmed cancelled | Requires explicit native execution evidence. | The current SDK path does not infer this state from an interrupt promise, EOF or process exit. |
| Confirmed failed | An explicit native error ended a round before new tool actions. | Retire the failed native binding and permit the next ordinary turn. |
| Needs reconciliation | Tool effects or native completion are not confirmed. | Inspect and perform a conditional operation. Never execute a tool to reconstruct its missing result. |

A native terminal success acknowledges the completed turn. A locally resolved tool callback alone does not acknowledge native persistence. `nativeAck: null` means that acknowledgement was not observed.

Historical tool results imported as context are not new tool executions. Image parts stay native image parts in cold history and completed-tool imports. The textual transcript contains numbered references to each image's original message and role. Text that the caller intentionally supplied as base64 remains text.

## Receipt rules

Input digests cover canonical tool names and arguments. Result digests cover canonical result content and the error flag. Object key ordering does not change the digest. Array and image ordering and text content remain significant. Runtime/time annotations around the result are not part of its digest.

Equal duplicate results reuse recorded receipt evidence and report `tool_result_already_consumed` without another SDK delivery. Different content or a changed original tool description reports `qoder_tool_receipt_conflict`. A caller that prunes the original assistant description can still recover from the owned ledger. The original arguments are reconstructed from that ledger, not guessed from current tool definitions.

## Inspect and reconcile

The direct bridge supports these headers:

| Header | Value |
| --- | --- |
| `x-magpie-qoder-session` | Stable client chat ID. |
| `x-qoder-recovery` | `inspect`, `settle`, `reuse-results`, or `restart`. |
| `x-qoder-recovery-message-id` | Inspected operation/message ID for a mutating recovery. |
| `x-qoder-recovery-generation` | Inspected generation for a new-format mutating recovery. |

`inspect` does not create directories, acquire ownership, clean pending records or generate a model reply. It returns the checkpoint, operation, independent receipt metadata, native archive observation and exact missing evidence. Legacy conflicts appear separately even when the new stable chat has a completed checkpoint.

`settle` requires a matching native terminal record and the original client request prefix. It returns the saved native text without a new user submission. `reuse-results` requires every pending result and the original configuration snapshot. It creates historical context under that snapshot when a dead SDK callback cannot be reattached. It records the resolution without claiming that the original native process acknowledged those results. The next ordinary turn may apply newly selected settings. `restart` requires the inspected operation and generation, a new request and no unresolved tool IDs. It cannot discard an unknown tool action.

Gateway deployments can filter recovery headers. The operator command provides direct access through the official SDK without changing Magpie's default model or provider configuration:

```powershell
npm run recovery -- inspect --key <chat-key-from-inspect> --state-root <state-root>
npm run recovery -- reuse-results --uid <account-uid> --chat <client-chat-id> --operation <message-id> --generation <generation> --request <request.json> --state-root <state-root>
```

The recovery request file uses Chat Completions fields. The command does not execute caller tools. It only submits the requested recovery through the official SDK and prints the response. Existing Qoder CLI authentication must match the selected UID.

For a verified dead writer and dead cleanup record on a kernel-backed platform:

```powershell
npm run recovery -- repair-writer --key <chat-key> --writer-fingerprint <inspected-value-or-none> --cleanup-fingerprint <inspected-value-or-none> --state-root <state-root>
```

Both fingerprints are checked again while the kernel gate is held. An alive or unidentifiable recorded owner is not retired. Checkpoints, result payloads and round evidence are retained.

## Migration and rollback

Read a legacy runtime-key index when no stable-key record exists. Preserve its unknown state. Missing version-1 execution evidence produces a recovery requirement rather than permission to dispatch. An unresolved different legacy operation is archived and reports `qoder_legacy_state_conflict` before a new SDK prompt is submitted.

Compatibility publication first checks every known alias under ownership. It retains original index bytes. Only the active runtime alias receives the full current version-2 checkpoint. Other known aliases receive readable submitted barriers so old code cannot silently resume an incompatible permission snapshot. An invalidated native checkpoint is also protected from old readers.

Upgrade and rollback are controlled operations. Drain or stop the old plugin worker first. Unmodified old code does not understand the new kernel guard. An unknown runtime alias that old code creates cannot be fenced by this protocol. Do not run old and new writers concurrently on the same state root. Restore or reconcile retained unknown operations rather than removing their records to force a rollback.

## Reproducible checks and counters

Run `npm test` for the complete suite and `npm run test:reliability` for image-frame, fixed-seed receipt, compound fault and child-process ownership cases. Failures print their seed and step. The generated oracle counts fixture effects and SDK submissions independently of private phase names. The continuous recovery case prunes history, records a result, closes before forwarding, inspects it after reload, reuses the recorded result and switches model on the next turn.

Trace events contain client chat, chat key, operation, generation, native IDs and an observed gateway route ID or `null`. They contain no authentication token, prompt or image data. A client attempt has its own attempt ID, separate from its stable SDK round operation. `sdk_user_message` is an SDK submission count. `sdk_tool_results` is a callback batch, not an HTTP request count. An observed `system/api_retry` is a retry notification, not a complete upstream request ledger. CLI-internal HTTP request count is `null` unless independently observed. External tool execution count is also unknown without the caller executor's evidence.
