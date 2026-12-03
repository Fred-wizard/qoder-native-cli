import { createHash, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as officialSdk from "@qoder-ai/qoder-agent-sdk";
import { BridgeError, resultError } from "./errors.mjs";
import { createCallerServers, relayName } from "./relay.mjs";
import { createSessionIndex, defaultStateDir, isNativeSessionId } from "./session-index.mjs";
import { packResponse, parseRequest } from "./wire.mjs";

const require = createRequire(import.meta.url);
const activeTimeout = 10 * 60_000;
const idleTimeout = 5 * 60_000;
const startupTimeout = 60_000;
const maxSessions = 12;
const interruptTimeout = 1_000;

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

function recoveryDetails({ sessionId, messageId, phase, toolCallIds }) {
  return { sessionId, messageId, phase, toolCallIds };
}

function turnError(code, message, inFlight, native) {
  const error = new BridgeError(409, code, message);
  if (inFlight) error.recovery = { ...recoveryDetails(inFlight), native };
  return error;
}

async function observeNative(manager, inFlight) {
  if (!inFlight) return { status: "not_checked" };
  try {
    const dir = await manager.workspace(true);
    const saved = await manager.sdk.getSessionInfo(inFlight.sessionId, { dir });
    if (saved?.sessionId !== inFlight.sessionId) return { status: "missing" };
    const messages = await manager.sdk.getSessionMessages(inFlight.sessionId, { dir, view: "historical" });
    const prompt = messages.findIndex(({ uuid }) => uuid === inFlight.messageId);
    const tail = messages.at(-1);
    const terminal = prompt >= 0 && prompt < messages.length - 1 && tail?.type === "assistant" &&
      !tail.parent_tool_use_id && !tail.parent_agent_id && !tail.isApiErrorMessage &&
      ["end_turn", "stop", "stop_sequence", "max_tokens"].includes(tail.message?.stop_reason) &&
      Array.isArray(tail.message?.content) && !tail.message.content.some(({ type }) => type === "tool_use");
    return { status: "present", promptRecorded: prompt >= 0, terminal: terminal ? { uuid: tail.uuid,
      text: tail.message.content.filter(({type}) => type === "text").map(({text}) => text).join("") } : null };
  } catch {
    return { status: "unavailable" };
  }
}

function publicNative({ status, promptRecorded, terminal }) {
  return { status, ...(status === "present" && { promptRecorded, terminalRecorded: !!terminal }) };
}

function reconcileCompleted(state, spec, terminal) {
  const pending = state.inFlight;
  if (!terminal || !isNativeSessionId(terminal.uuid) || pending.phase === "awaiting_tools" ||
    !pending.requestPrefix || spec.results.length) return null;
  const { length, digest: fingerprint } = pending.requestPrefix;
  const reply = spec.messages[length];
  if (spec.messages.length <= length + 1 || reply?.role !== "assistant" || reply.calls ||
    digest(spec.messages.slice(0, length)) !== fingerprint ||
    digest(reply.content) !== digest(terminal.text ? [{ type: "text", text: terminal.text }] : [])) return null;
  const receipts = pending.operation?.id ? [...state.receipts, pending.operation].slice(-32) : state.receipts;
  return { completed: { sessionId: pending.sessionId, length: length + 1,
    digest: digest(spec.messages.slice(0, length + 1)), nativeAnchor: terminal.uuid }, inFlight: null, receipts };
}

function checkOperation(state, operation, active) {
  if (!operation.id) return;
  const receipt = state.receipts.find((entry) => entry.id === operation.id);
  const pending = state.inFlight?.operation?.id === operation.id ? state.inFlight : null;
  const previous = receipt ?? pending?.operation;
  if (!previous) return;
  if (previous.fingerprint !== operation.fingerprint) {
    throw turnError("qoder_operation_conflict", "This operation ID was already used with a different request.");
  }
  if (receipt?.failureCode) {
    const error = turnError("qoder_turn_already_failed", "The original operation already returned a Qoder error.");
    error.previousErrorCode = receipt.failureCode;
    throw error;
  }
  if (receipt) throw turnError("qoder_turn_already_completed", "This operation already completed.");
  if (active) throw turnError("qoder_turn_in_progress", "This operation is still running.", pending);
}

function completedToolRound(spec) {
  const calls = spec.messages.findLast(
    (message) => message.role === "assistant",
  )?.calls;
  if (calls?.length !== spec.results.length) return false;
  const ids = new Set(spec.results.map((result) => result.id));
  return (
    ids.size === calls.length &&
    calls.every(
      (call) => typeof call.id === "string" && call.id.length > 0 && ids.delete(call.id),
    )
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
  constructor(manager, key, spec, uid, persistent, state) {
    Object.assign(this, {
      manager,
      key,
      spec,
      uid,
      persistent,
      state,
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
      if (this.closed || !this.input.length) continue;
      const { message, replayedMessages, newMessages } = this.input.shift();
      if (this.persistent) {
        try {
          await this.markPending("submitted");
        } catch {
          this.fail(new BridgeError(502, "qoder_session_index_failed", "Could not record dispatch to Qoder."));
          return;
        }
      }
      if (this.closed) return;
      this.manager.trace({ event: "sdk_user_message", sessionId: this.nativeId,
        messageId: message.uuid, replayedMessages, newMessages });
      yield message;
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
    const timer = setTimeout(async () => {
      const offered = [...this.pending.values()].filter((call) => !call.sent);
      try {
        if (!this.view || !offered.length) return;
        if (this.persistent) {
          const assistant = { ...this.view.assistant(), calls: offered.map(({ id, name, args }) => ({ id, name, args })) };
          const prefix = [...this.spec.messages, assistant];
          await this.markPending("awaiting_tools", offered.map(({ id }) => id), true,
            { length: prefix.length, digest: digest(prefix) });
        }
        if (!this.view) return;
        if (this.toolTimer === timer) this.toolTimer = null;
        for (const call of offered) {
          call.sent = true;
          this.view.tool(call);
        }
        this.awaitingTools = true;
        await this.finish("tool_calls");
      } catch {
        this.fail(new BridgeError(502, "qoder_session_index_failed", "Could not record the pending tool calls."));
      } finally {
        if (this.toolTimer === timer) this.toolTimer = null;
      }
    }, 80);
    this.toolTimer = timer;
  }

  async start(signal) {
    const cancel = () => this.close();
    signal?.addEventListener("abort", cancel, { once: true });
    let timeout;
    try {
      await this.manager.closing.get(this.key);
      if (signal?.aborted)
        throw new BridgeError(499, "cancelled", "Cancelled by the caller.");
      const { sdk } = this.manager;
      const cwd = await this.manager.workspace(this.persistent);
      if (this.persistent) await this.prepareHistory(cwd);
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
          persistSession: this.persistent,
          ...(this.nativeId && (this.resuming ? { resume: this.nativeId } : { sessionId: this.nativeId })),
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
        await this.checkModel(this.spec);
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

  async prepareHistory(cwd) {
    const { completed: state, inFlight } = this.state;
    const messages = this.spec.messages;
    if (!this.spec.results.length && state && (!inFlight || inFlight.phase === "prepared") && state.length < messages.length &&
      digest(messages.slice(0, state.length)) === state.digest) {
      const saved = await this.manager.sdk.getSessionInfo(state.sessionId, { dir: cwd });
      const tailMatches = saved?.sessionId === state.sessionId && (!state.nativeAnchor ||
        (await this.manager.sdk.getSessionMessages(state.sessionId,
          { dir: cwd, view: "historical" })).at(-1)?.uuid === state.nativeAnchor);
      if (saved?.sessionId === state.sessionId && tailMatches) {
        this.nativeId = state.sessionId;
        this.resuming = true;
        this.history = messages.slice(0, state.length);
        this.manager.trace({ event: "resume", sessionId: this.nativeId, historyMessages: state.length });
        return;
      }
    }
    this.nativeId = randomUUID();
  }

  async writeState(state) {
    const write = this.manager.index.write(this.key, state);
    this.indexWrite = write;
    try {
      await write;
      this.state = state;
    } finally {
      if (this.indexWrite === write) this.indexWrite = null;
    }
  }

  async markPending(phase, toolCallIds = this.state.inFlight?.toolCallIds ?? [], acknowledge = false, toolPrefix) {
    const receipts = acknowledge ? this.receipts() : this.state.receipts;
    await this.writeState({ ...this.state, receipts, inFlight: {
      sessionId: this.nativeId, messageId: this.messageId, phase, toolCallIds,
      fingerprint: this.operation.fingerprint, operation: this.operation,
      requestPrefix: { length: this.spec.messages.length, digest: digest(this.spec.messages) },
      ...(toolPrefix && { toolPrefix }),
    }});
  }

  receipts(failureCode) {
    if (!this.operation?.id) return this.state.receipts;
    const receipt = { ...this.operation, ...(failureCode && { failureCode }) };
    return [...this.state.receipts.filter((item) => item.id !== receipt.id), receipt].slice(-32);
  }

  async checkModel(spec) {
    const models = await this.query.getAvailableModels();
    const model = models?.find(
      (entry) => entry.value === spec.model && entry.isEnabled !== false,
    );
    if (!model) {
      throw new BridgeError(
        404,
        "qoder_model_unavailable",
        "The requested model is unavailable in the signed-in Qoder CLI.",
      );
    }
    if (
      spec.effort &&
      Array.isArray(model.reasoningEfforts) &&
      !model.reasoningEfforts.includes(spec.effort)
    ) {
      throw new BridgeError(
        400,
        "unsupported_request",
        "The requested reasoning effort is unavailable for this Qoder model.",
      );
    }
  }

  async switchModel(spec, signal) {
    let switchIssued = false;
    const cancelled = () => new BridgeError(499, "cancelled", "Cancelled by the caller.");
    let onAbort;
    try {
      if (signal?.aborted) throw cancelled();
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(cancelled());
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      await Promise.race([this.checkModel(spec), aborted]);
      if (signal?.aborted || this.closed) throw cancelled();
      if (!this.spec.effort) {
        switchIssued = true;
        await Promise.race([this.query.setModel(spec.model), aborted]);
      }
    } catch (cause) {
      // An unacknowledged control request can leave the model state ambiguous.
      if (switchIssued) this.close();
      throw cause instanceof BridgeError
        ? cause
        : new BridgeError(502, "qoder_model_switch_failed", "The Qoder SDK could not switch this session to the requested model.");
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  async begin(spec, signal, fromHistory = false, operation) {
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
    const resumeTools = spec.results.length > 0 && !fromHistory;
    if (resumeTools) {
      const offered = [...this.pending.values()].filter((call) => call.sent);
      const ids = new Set(spec.results.map((result) => result.id));
      if (
        ids.size !== spec.results.length ||
        ids.size !== offered.length ||
        offered.some((call) => !ids.has(call.id))
      )
        throw toolMismatch();
    }
    this.spec = spec;
    this.operation = operation;
    this.nativeAnchor = null;
    const view = packResponse(spec, () => this.close(true));
    this.view = view;
    this.signal = signal;
    this.cancelView = () =>
      this.fail(new BridgeError(499, "cancelled", "Cancelled by the caller."), true);
    signal?.addEventListener("abort", this.cancelView, { once: true });
    this.refreshDeadline();
    this.heartbeat = setInterval(
      () => this.view?.comment("qoder-cli keepalive"),
      10_000,
    );
    this.heartbeat.unref();
    if (resumeTools) {
      if (this.persistent) {
        try { await this.markPending("tool_results_submitted"); }
        catch {
          this.close();
          throw new BridgeError(502, "qoder_session_index_failed", "Could not record the tool results before returning them to Qoder.");
        }
        if (this.closed) throw new BridgeError(499, "cancelled", "Cancelled by the caller.");
      }
      this.manager.trace({ event: "sdk_tool_results", sessionId: this.nativeId, count: spec.results.length });
      const lastResult = spec.results.at(-1);
      for (const result of spec.results) {
        const call = this.pending.get(result.id);
        this.pending.delete(result.id);
        this.manager.calls.delete(result.id);
        const content = sdkContent(result.content);
        if (result === lastResult && spec.resultContext.length) {
          content.push(
            {
              type: "text",
              text: "Additional context supplied by the caller for this tool round:",
            },
            ...sdkContent(spec.resultContext),
          );
        }
        call.reply({
          content,
          isError: result.isError,
        });
      }
      this.scheduleTools();
    } else {
      this.messageId = randomUUID();
      if (this.persistent) {
        try {
          // A crash after dispatch must never make partial CLI history resumable.
          await this.markPending("prepared", []);
        } catch {
          this.close();
          throw new BridgeError(502, "qoder_session_index_failed", "Could not record the native Qoder session before sending the prompt.");
        }
        if (this.closed || signal?.aborted) {
          this.close();
          throw new BridgeError(499, "cancelled", "Cancelled by the caller.");
        }
      }
      const newMessages = this.history
        ? spec.messages.slice(this.history.length)
        : spec.messages;
      let content = newMessages.at(-1).content;
      if (fromHistory) {
        content = [
          {
            type: "text",
            text:
              "Continue using the caller's transcript below. Earlier actions are historical. Use the completed tool results as context.\n" +
              JSON.stringify(newMessages),
          },
        ];
      } else if (newMessages.length > 1) {
        content = [
          {
            type: "text",
            text: "Previous messages are historical context. Continue from the final user message.\n" +
              JSON.stringify(newMessages.slice(0, -1)),
          },
          ...content,
        ];
      }
      this.input.push({
        message: { type: "user", uuid: this.messageId, message: { role: "user", content },
          parent_tool_use_id: null, client_composed: true },
        replayedMessages: fromHistory ? newMessages.length : Math.max(0, newMessages.length - 1),
        newMessages: fromHistory ? 0 : 1,
      });
      this.wake?.();
      this.awaitingTools = false;
      this.partial = new Set();
    }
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
        if (this.persistent && ((item.type === "system" && item.subtype === "init") || item.type === "result")) {
          if (isNativeSessionId(item.session_id) && item.session_id.toLowerCase() !== this.nativeId.toLowerCase()) {
            this.fail(new BridgeError(502, "qoder_session_mismatch", "Qoder CLI returned a different native session ID."));
            return;
          }
          if (isNativeSessionId(item.session_id)) this.confirmedNativeId = true;
        }
        if (this.view) await this.onEvent(item);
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
    if (item.type === "system" && item.subtype === "model_queue_status")
      this.updateQueue(item);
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
      if (isNativeSessionId(item.uuid) && !item.parent_tool_use_id && !item.parent_agent_id &&
        !item.isApiErrorMessage && !item.isVisibleInTranscriptOnly) this.nativeAnchor = item.uuid;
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
    if (item.is_error || item.subtype !== "success") {
      const error = resultError(item);
      if (this.queuedStatus) error.queue = this.queuedStatus;
      if (this.persistent && !this.pending.size && !this.state.inFlight?.toolCallIds.length) {
        return this.writeState({ ...this.state, inFlight: null, receipts: this.receipts(error.code) })
          .catch(() => {}).finally(() => this.fail(error));
      }
      return this.fail(error);
    }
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
    return this.finish(item.stop_reason === "max_tokens" ? "length" : "stop");
  }

  updateQueue(item) {
    if (item.status !== "queued" && item.status !== "ready") return;
    const queue = { status: item.status };
    if (typeof item.queue_type === "string" && /^[a-z0-9_-]{1,24}$/i.test(item.queue_type))
      queue.category = item.queue_type;
    for (const key of ["queue_count", "queue_wait_elapsed_ms", "queue_max_wait_ms"]) {
      if (Number.isSafeInteger(item[key]) && item[key] >= 0) queue[key] = item[key];
    }
    for (const key of ["request_id", "request_set_id"]) {
      if (typeof item[key] === "string" && /^[a-z0-9_-]{1,96}$/i.test(item[key])) queue[key] = item[key];
    }
    this.view.comment("qoder-cli queue " + JSON.stringify(queue));

    this.queuedStatus = queue.status === "queued" ? queue : null;
  }

  async finish(reason) {
    const view = this.view;
    this.history = [...this.spec.messages, view.assistant()];
    if (this.persistent && this.confirmedNativeId && reason !== "tool_calls") {
      try {
        await this.writeState({ completed: { sessionId: this.nativeId, length: this.history.length,
          digest: digest(this.history), ...(this.nativeAnchor && { nativeAnchor: this.nativeAnchor }) },
          inFlight: null, receipts: this.receipts() });
      } catch {
        // A failed checkpoint must not hide an already completed response.
        console.warn("Qoder native session checkpoint could not be saved.");
      }
      if (this.closed) return;
    }
    this.releaseView();
    view.finish(reason);
    this.expiry = setTimeout(() => this.close(), idleTimeout);
    this.expiry.unref();
  }

  releaseView() {
    this.queuedStatus = null;
    clearTimeout(this.expiry);
    clearInterval(this.heartbeat);
    this.signal?.removeEventListener("abort", this.cancelView);
    this.view = null;
  }

  fail(error, interrupt = false) {
    this.close(interrupt, error);
  }

  close(interrupt = false, error = new BridgeError(499, "cancelled", "The Qoder session was closed.")) {
    if (this.closed) return this.closeTask;
    this.closed = true;
    this.view?.error(error);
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
    const task = this.closeQuery(interrupt);
    this.manager.closing.set(this.key, task);
    this.closeTask = task.finally(() => {
      if (this.manager.closing.get(this.key) === task) this.manager.closing.delete(this.key);
    });
    return this.closeTask;
  }

  async closeQuery(interrupt) {
    if (interrupt && this.query?.interrupt) {
      let timer;
      try {
        await Promise.race([
          Promise.resolve().then(() => this.query.interrupt()),
          new Promise((resolve) => { timer = setTimeout(resolve, interruptTimeout); }),
        ]);
      } catch {
        // Abort still closes a runtime that cannot acknowledge interrupt.
      } finally {
        clearTimeout(timer);
      }
    }
    this.abortController.abort();
    await this.query?.close().catch(() => {});
    await this.indexWrite?.catch(() => {});
  }
}

export function createNativeBridge({
  sdk = officialSdk,
  stateDir = defaultStateDir,
  trace = process.env.MAGPIE_QODER_TRACE === "1"
    ? (event) => console.warn(JSON.stringify({ provider: "qoder-native", ...event }))
    : () => {},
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
    closed: false,
    index: stateDir ? createSessionIndex(stateDir) : null,
    cli,
    sessions: new Map(),
    closing: new Map(),
    calls: new Map(),
    preparing: new Map(),
    trace(event) {
      try { trace(event); } catch {}
    },
    workspace: (persistent) => persistent ? manager.index.workspace()
      : (workspace ??= mkdtemp(join(tmpdir(), "qoder-native-"))),
  };
  async function fetchNative(url, init, auth) {
    if (manager.closed) throw new BridgeError(499, "cancelled", "The Qoder bridge is closed.");
    const uid =
      auth?.type === "oauth" && !auth.lingma ? String(auth.uid ?? "") : "";
    if (!uid)
      throw new BridgeError(
        409,
        "qoder_account_required",
        "Select a Qoder account signed in to both Magpie and Qoder CLI.",
      );
    const spec = parseRequest(url, init.body);
    const namedScope =
      init.headers.get("x-magpie-qoder-session") ||
      init.headers.get("x-magpie-session") ||
      init.headers.get("x-session-id");
    const scope = namedScope || digest([spec.model, spec.system, spec.messages[0]]);
    let key = digest([
      uid,
      scope,
      spec.system,
      spec.effort,
      spec.maxTokens,
      spec.tools,
    ]);
    if (spec.results.length) {
      const owner = manager.calls.get(spec.results[0].id);
      if (owner && namedScope && owner.uid === uid && owner.namedScope === namedScope &&
        spec.results.every((result) => manager.calls.get(result.id) === owner)) {
        key = owner.key;
      } else if (spec.results.some((result) => manager.calls.has(result.id))) {
        throw toolMismatch();
      }
    }
    const persistent = !!namedScope && !!manager.index;
    const id = init.headers.get("idempotency-key");
    const operation = { fingerprint: digest(spec), ...(id && { id: digest(id) }) };
    if (id && (!persistent || id.length > 128)) {
      throw new BridgeError(400, "invalid_qoder_operation", "An idempotency key requires a named Qoder session and at most 128 characters.");
    }
    const recoveryAction = init.headers.get("x-qoder-recovery");
    if (recoveryAction === "inspect") {
      if (!persistent) throw new BridgeError(400, "qoder_session_required", "Recovery inspection requires a named Qoder session.");
      const { completed, inFlight } = await manager.index.read(key);
      return Response.json({ object: "qoder.recovery",
        completed: completed ? { sessionId: completed.sessionId, length: completed.length } : null,
        inFlight: inFlight ? recoveryDetails(inFlight) : null,
        native: publicNative(await observeNative(manager, inFlight)) });
    }

    const preparing = manager.preparing.get(key);
    if (preparing) {
      if (operation.id && operation.id === preparing.id) {
        const code = operation.fingerprint === preparing.fingerprint ? "qoder_turn_in_progress" : "qoder_operation_conflict";
        manager.trace({event: "duplicate_suppressed", outcome: code});
        throw turnError(code, "This operation is already being prepared.");
      }
      throw turnError("qoder_session_busy", "A response is being prepared in this Qoder session.");
    }
    manager.preparing.set(key, operation);
    try {
      const session = manager.sessions.get(key);
      if (!session) await manager.closing.get(key);
      let state = session?.state ?? (persistent ? await manager.index.read(key) : null);
      const pending = state?.inFlight;
      const restart = recoveryAction === "restart";
      if (restart) {
        const checkpoint = state?.completed;
        const prefixLength = checkpoint?.length ?? 0;
        if (session || !pending || pending.phase === "prepared" ||
          init.headers.get("x-qoder-recovery-message-id") !== pending.messageId ||
          operation.id && operation.id === pending.operation?.id ||
          pending.toolCallIds.length > 0 && operation.fingerprint === pending.fingerprint ||
          spec.results.length || spec.messages.length !== prefixLength + 1 ||
          spec.messages.at(-1).role !== "user" ||
          checkpoint && digest(spec.messages.slice(0, prefixLength)) !== checkpoint.digest) {
          throw turnError("qoder_recovery_conflict", "Restart requires the inspected message ID and a new user turn based on the last completed history.", pending);
        }
      }
      if (state) {
        checkOperation(state, operation, !!session?.view);
        const recoveredTools = pending?.phase === "awaiting_tools" && completedToolRound(spec) &&
          spec.results.length === pending.toolCallIds.length && spec.results.every(result => pending.toolCallIds.includes(result.id)) &&
          pending.toolPrefix && digest(spec.messages.slice(0, pending.toolPrefix.length)) === pending.toolPrefix.digest;
        if (!session && pending && pending.phase !== "prepared" && !recoveredTools && !restart) {
          const native = await observeNative(manager, pending);
          const reconciled = reconcileCompleted(state, spec, native.terminal);
          if (!reconciled) {
            throw turnError("qoder_turn_outcome_unknown", "The previous Qoder operation needs reconciliation. Inspect recovery state before continuing.",
              pending, publicNative(native));
          }
          if (manager.closed) throw new BridgeError(499, "cancelled", "The Qoder bridge is closed.");
          await manager.index.write(key, reconciled);
          state = reconciled;
        }
      }
      return await dispatch(key, spec, uid, persistent, state, operation, init.signal, namedScope);
    } catch (error) {
      if (["qoder_turn_in_progress", "qoder_turn_already_completed", "qoder_turn_already_failed", "qoder_operation_conflict"].includes(error.code)) {
        manager.trace({ event: "duplicate_suppressed", outcome: error.code });
      } else if (error.code === "qoder_turn_outcome_unknown") {
        manager.trace({ event: "recovery_required", outcome: error.code });
      }
      throw error;
    } finally {
      manager.preparing.delete(key);
    }
  }

  async function dispatch(key, spec, uid, persistent, state, operation, signal, namedScope) {
    if (manager.closed) throw new BridgeError(499, "cancelled", "The Qoder bridge is closed.");
    let session = manager.sessions.get(key);
    const fromHistory = spec.results.length > 0;
    if (fromHistory) {
      const owner = manager.calls.get(spec.results[0].id);
      if (
        owner?.key === key &&
        spec.results.every((result) => manager.calls.get(result.id) === owner)
      ) {
        // Tool results continue the model turn that issued the calls.
        const { model, system, effort, maxTokens, tools } = owner.spec;
        return owner.begin({ ...spec, model, system, effort, maxTokens, tools }, signal, false, operation);
      }
      // History can restore context after reload, while live calls remain bound
      // to their original session.
      if (
        session ||
        spec.results.some((result) => manager.calls.has(result.id)) ||
        !completedToolRound(spec)
      )
        throw toolMismatch();
    }
    if (!fromHistory && spec.messages.at(-1).role !== "user")
      throw new BridgeError(
        400,
        "unsupported_request",
        "A Qoder request must end in user input or pending tool results.",
      );
    if (session?.starting || session?.switching || session?.view || session?.awaitingTools) {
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
      session = new Session(manager, key, spec, uid, persistent, state);
      session.namedScope = namedScope;
      session.starting = true;
      manager.sessions.set(key, session);
      await session.start(signal);
      session.starting = false;
    } else if (session.spec.model !== spec.model) {
      session.switching = true;
      try {
        await session.switchModel(spec, signal);
        return session.begin(spec, signal, fromHistory, operation);
      } finally {
        session.switching = false;
      }
    }
    return session.begin(spec, signal, fromHistory, operation);
  }
  fetchNative.close = () => {
    manager.closed = true;
    return Promise.all([
      ...manager.closing.values(),
      ...Array.from(manager.sessions.values(), (session) => session.close()),
    ]);
  };
  return fetchNative;
}
