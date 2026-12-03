import { createHash, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as officialSdk from "@qoder-ai/qoder-agent-sdk";
import { BridgeError, resultError } from "./errors.mjs";
import { createCallerServers, relayName } from "./relay.mjs";
import { packResponse, parseRequest } from "./wire.mjs";

const require = createRequire(import.meta.url);
const activeTimeout = 10 * 60_000;
const idleTimeout = 5 * 60_000;
const startupTimeout = 35_000;
const maxSessions = 12;

function digest(value) {
  const canonical = JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .map((key) => [key, item[key]]),
    );
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function hasPrefix(history, messages) {
  return (
    history &&
    messages.length > history.length &&
    digest(history) === digest(messages.slice(0, history.length))
  );
}

function toolMismatch() {
  return new BridgeError(
    409,
    "tool_result_mismatch",
    "Tool results must match the pending calls in this Qoder session.",
  );
}

function sdkContent(content) {
  return content.map((part) =>
    part.type === "image"
      ? {
          type: "image",
          data: part.source.data,
          mimeType: part.source.media_type,
        }
      : part,
  );
}

class Session {
  constructor(manager, key, spec, uid) {
    Object.assign(this, {
      manager,
      key,
      spec,
      uid,
      pending: new Map(),
      input: [],
      abortController: new AbortController(),
    });
  }

  async *prompts() {
    while (!this.closed) {
      if (!this.input.length)
        await new Promise((resolve) => {
          this.wake = resolve;
        });
      if (!this.closed) yield this.input.shift();
    }
  }

  tool({ name, arguments: args = {} }, signal) {
    if (
      this.closed ||
      signal?.aborted ||
      (!this.view && !this.awaitingTools) ||
      !this.spec.tools.some((tool) => tool.name === name)
    ) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "The caller has no active request for this tool.",
          },
        ],
      };
    }
    const id = "call_" + randomUUID().replaceAll("-", "");
    return new Promise((resolve) => {
      const cancel = () => {
        if (this.pending.has(id))
          this.fail(
            new BridgeError(
              502,
              "qoder_tool_cancelled",
              "Qoder CLI cancelled a pending tool call.",
            ),
          );
      };
      const reply = (result) => {
        signal?.removeEventListener("abort", cancel);
        resolve(result);
      };
      this.pending.set(id, { id, name, args, reply, sent: false });
      this.manager.calls.set(id, this);
      signal?.addEventListener("abort", cancel, { once: true });
      this.scheduleTools();
    });
  }

  scheduleTools() {
    if (
      !this.view ||
      this.toolTimer ||
      ![...this.pending.values()].some((call) => !call.sent)
    )
      return;
    this.toolTimer = setTimeout(() => {
      this.toolTimer = null;
      if (!this.view) return;
      for (const call of this.pending.values()) {
        if (call.sent) continue;
        call.sent = true;
        this.view.tool(call);
      }
      this.awaitingTools = true;
      this.finish("tool_calls");
    }, 80);
  }

  async start(signal) {
    const cancel = () => this.close();
    signal?.addEventListener("abort", cancel, { once: true });
    let timeout;
    try {
      if (signal?.aborted)
        throw new BridgeError(499, "cancelled", "Cancelled by the caller.");
      const { sdk } = this.manager;
      const cwd = await this.manager.workspace();
      if (this.closed)
        throw new BridgeError(499, "cancelled", "Cancelled by the caller.");
      this.query = sdk.query({
        prompt: this.prompts(),
        options: {
          pathToQoderCLIExecutable: this.manager.cli(),
          executable: "node",
          cwd,
          transport: sdk.ProcessTransport?.default,
          auth: sdk.qodercliAuth(),
          model: this.spec.model,
          abortController: this.abortController,
          ...(process.env.HTTPS_PROXY
            ? { proxy: process.env.HTTPS_PROXY }
            : {}),
          ...(this.spec.system ? { systemPrompt: this.spec.system } : {}),
          ...(this.spec.maxTokens
            ? {
                extraArgs: { "max-output-tokens": String(this.spec.maxTokens) },
              }
            : {}),
          ...(this.spec.effort
            ? {
                resolveModel: () => ({
                  model: this.spec.model,
                  parameters: { reasoningEffort: this.spec.effort },
                }),
              }
            : {}),
          settingSources: [],
          tools: [],
          skills: [],
          plugins: [],
          strictMcpConfig: true,
          mcpServers: createCallerServers(
            sdk,
            this.spec.tools,
            (params, signal) => this.tool(params, signal),
          ),
          allowedTools: this.spec.tools.map(
            (tool) => `mcp__${relayName}__${tool.name}`,
          ),
          permissionMode: "default",
          asyncUserInteraction: false,
          persistSession: false,
          includePartialMessages: true,
          controlRequestTimeoutMs: idleTimeout + 30_000,
          canUseTool: async (name, input) =>
            this.spec.tools.some(
              (tool) => name === `mcp__${relayName}__${tool.name}`,
            )
              ? { behavior: "allow", updatedInput: input }
              : {
                  behavior: "deny",
                  message: "Only caller-owned tools are available.",
                },
        },
      });
      const ready = (async () => {
        const user = await this.query.accountInfo();
        if (String(user?.userId ?? "") !== this.uid) {
          throw new BridgeError(
            409,
            "qoder_account_mismatch",
            "Sign in to Qoder CLI with the same account selected in Magpie.",
          );
        }
        const models = await this.query.getAvailableModels();
        const model = models?.find(
          (entry) =>
            entry.value === this.spec.model && entry.isEnabled !== false,
        );
        if (!model)
          throw new BridgeError(
            404,
            "qoder_model_unavailable",
            "The requested model is unavailable in the signed-in Qoder CLI.",
          );
        if (
          this.spec.effort &&
          Array.isArray(model.reasoningEfforts) &&
          !model.reasoningEfforts.includes(this.spec.effort)
        ) {
          throw new BridgeError(
            400,
            "unsupported_request",
            "The requested reasoning effort is unavailable for this Qoder model.",
          );
        }
      })();
      await Promise.race([
        ready,
        new Promise((_, reject) => {
          timeout = setTimeout(
            () =>
              reject(
                new BridgeError(
                  504,
                  "qoder_start_timeout",
                  "Qoder CLI did not complete initialization.",
                ),
              ),
            startupTimeout,
          );
        }),
      ]);
      if (this.closed)
        throw new BridgeError(499, "cancelled", "Cancelled by the caller.");
      void this.read();
    } catch (cause) {
      this.close();
      throw cause instanceof BridgeError
        ? cause
        : new BridgeError(
            502,
            "qoder_start_failed",
            "The Qoder SDK could not initialize the CLI session.",
          );
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
    }
  }

  begin(spec, signal) {
    if (signal?.aborted) {
      this.close();
      throw new BridgeError(499, "cancelled", "Cancelled by the caller.");
    }
    if (this.closed || this.view)
      throw new BridgeError(
        409,
        "qoder_session_busy",
        "The Qoder session cannot start another response.",
      );
    const offered = [...this.pending.values()].filter((call) => call.sent);
    const ids = new Set(spec.results.map((result) => result.id));
    if (
      spec.results.length &&
      (ids.size !== spec.results.length ||
        ids.size !== offered.length ||
        offered.some((call) => !ids.has(call.id)))
    ) {
      throw toolMismatch();
    }
    const view = packResponse(spec, () => this.close());
    this.view = view;
    this.signal = signal;
    this.cancelView = () =>
      this.fail(new BridgeError(499, "cancelled", "Cancelled by the caller."));
    signal?.addEventListener("abort", this.cancelView, { once: true });
    this.refreshDeadline();
    this.heartbeat = setInterval(
      () => this.view?.comment("qoder-cli keepalive"),
      10_000,
    );
    this.heartbeat.unref();
    if (spec.results.length) {
      for (const result of spec.results) {
        const call = this.pending.get(result.id);
        this.pending.delete(result.id);
        this.manager.calls.delete(result.id);
        call.reply({
          content: sdkContent(result.content),
          isError: result.isError,
        });
      }
      this.scheduleTools();
    } else {
      const newMessages = this.history
        ? spec.messages.slice(this.history.length)
        : spec.messages;
      const content =
        newMessages.length === 1 && newMessages[0].role === "user"
          ? newMessages[0].content
          : [
              {
                type: "text",
                text:
                  "Previous messages are historical context. Continue from the final user message.\n" +
                  JSON.stringify(newMessages.slice(0, -1)),
              },
              ...newMessages.at(-1).content,
            ];
      this.input.push({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
        client_composed: true,
      });
      this.wake?.();
      this.awaitingTools = false;
      this.partial = new Set();
    }
    this.spec = spec;
    return view.response;
  }

  refreshDeadline() {
    clearTimeout(this.expiry);
    this.expiry = setTimeout(
      () =>
        this.fail(
          new BridgeError(
            504,
            "qoder_inactivity_timeout",
            "Qoder CLI did not report progress.",
          ),
        ),
      activeTimeout,
    );
    this.expiry.unref();
  }

  async read() {
    try {
      for await (const item of this.query) {
        if (this.closed) return;
        if (this.view) this.onEvent(item);
      }
      if (!this.closed)
        this.fail(
          new BridgeError(
            502,
            "qoder_stream_closed",
            "The Qoder SDK closed the session.",
          ),
        );
    } catch {
      if (!this.closed)
        this.fail(
          new BridgeError(
            502,
            "qoder_transport_error",
            "The official Qoder SDK transport failed.",
          ),
        );
    }
  }

  onEvent(item) {
    const { event } = item;
    const view = this.view;
    this.refreshDeadline();
    if (item.type === "system" && item.subtype === "model_queue_status") {
      const queue = { status: item.status === "ready" ? "ready" : "queued" };
      if (/^[a-z0-9_-]{1,24}$/i.test(item.queue_type ?? ""))
        queue.category = item.queue_type;
      for (const key of [
        "queue_count",
        "queue_wait_elapsed_ms",
        "queue_max_wait_ms",
      ]) {
        if (Number.isSafeInteger(item[key])) queue[key] = item[key];
      }
      view.comment("qoder-cli queue " + JSON.stringify(queue));
    }
    if (item.type === "stream_event" && event?.type === "content_block_delta") {
      const delta = event.delta;
      if (delta?.type === "signature_delta") view.signature(delta.signature);
      for (const lane of ["text", "thinking"]) {
        if (delta?.type !== lane + "_delta") continue;
        this.partial.add(lane);
        view.delta(lane, delta[lane]);
      }
    }
    if (item.type === "assistant") {
      for (const block of item.message?.content ?? []) {
        if (
          ["text", "thinking"].includes(block.type) &&
          !this.partial.has(block.type)
        ) {
          view.delta(block.type, block[block.type]);
        }
      }
      this.partial.clear();
    }
    if (item.type !== "result") return;
    if (item.is_error || item.subtype !== "success")
      return this.fail(resultError(item));
    if (this.pending.size)
      return this.fail(
        new BridgeError(
          502,
          "qoder_tool_state",
          "Qoder finished while caller tools were still pending.",
        ),
      );
    if (!view.text) view.delta("text", item.result);
    view.usage(item.usage);
    this.awaitingTools = false;
    this.finish(item.stop_reason === "max_tokens" ? "length" : "stop");
  }

  finish(reason) {
    const view = this.view;
    this.history = [...this.spec.messages, view.assistant()];
    this.releaseView();
    view.finish(reason);
    this.expiry = setTimeout(() => this.close(), idleTimeout);
    this.expiry.unref();
  }

  releaseView() {
    clearTimeout(this.expiry);
    clearInterval(this.heartbeat);
    this.signal?.removeEventListener("abort", this.cancelView);
    this.view = null;
  }

  fail(error) {
    this.view?.error(error);
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.releaseView();
    clearTimeout(this.toolTimer);
    for (const [id, call] of this.pending) {
      this.manager.calls.delete(id);
      call.reply({
        isError: true,
        content: [{ type: "text", text: "The caller closed the session." }],
      });
    }
    this.pending.clear();
    if (this.manager.sessions.get(this.key) === this)
      this.manager.sessions.delete(this.key);
    this.wake?.();
    this.abortController.abort();
    void this.query?.close().catch(() => {});
  }
}

export function createNativeBridge({
  sdk = officialSdk,
  cli = () =>
    join(
      dirname(require.resolve("@qoder-ai/qodercli/package.json")),
      "bundle",
      "qodercli.js",
    ),
} = {}) {
  let workspace;
  const manager = {
    sdk,
    cli,
    sessions: new Map(),
    calls: new Map(),
    workspace: () => (workspace ??= mkdtemp(join(tmpdir(), "qoder-native-"))),
  };
  async function fetchNative(url, init, auth) {
    const uid =
      auth?.type === "oauth" && !auth.lingma ? String(auth.uid ?? "") : "";
    if (!uid)
      throw new BridgeError(
        409,
        "qoder_account_required",
        "Select a Qoder account signed in to both Magpie and Qoder CLI.",
      );
    const spec = parseRequest(url, init.body);
    const scope =
      init.headers.get("x-magpie-qoder-session") ||
      init.headers.get("x-magpie-session") ||
      init.headers.get("x-session-id") ||
      digest([spec.system, spec.messages[0]]);
    const key = digest([
      uid,
      scope,
      spec.model,
      spec.system,
      spec.effort,
      spec.maxTokens,
      spec.tools,
    ]);
    if (spec.results.length) {
      const session = manager.calls.get(spec.results[0].id);
      if (
        !session ||
        session.key !== key ||
        !hasPrefix(session.history, spec.messages) ||
        spec.results.some((result) => manager.calls.get(result.id) !== session)
      )
        throw toolMismatch();
      return session.begin(spec, init.signal);
    }
    if (spec.messages.at(-1).role !== "user")
      throw new BridgeError(
        400,
        "unsupported_request",
        "A Qoder request must end in user input or pending tool results.",
      );
    let session = manager.sessions.get(key);
    if (session?.starting || session?.view || session?.awaitingTools) {
      throw new BridgeError(
        409,
        "qoder_session_busy",
        "A response or caller tool is still active in this Qoder session.",
      );
    }
    if (session && !hasPrefix(session.history, spec.messages)) {
      session.close();
      session = null;
    }
    if (!session) {
      if (manager.sessions.size >= maxSessions)
        throw new BridgeError(
          429,
          "qoder_pool_busy",
          "All native Qoder session slots are busy.",
        );
      session = new Session(manager, key, spec, uid);
      session.starting = true;
      manager.sessions.set(key, session);
      await session.start(init.signal);
      session.starting = false;
    }
    return session.begin(spec, init.signal);
  }
  fetchNative.close = () => {
    for (const session of manager.sessions.values()) session.close();
  };
  return fetchNative;
}
