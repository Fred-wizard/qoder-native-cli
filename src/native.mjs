import { createHash, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as officialSdk from "@qoder-ai/qoder-agent-sdk";
import { BridgeError, resultError } from "./errors.mjs";
import { createCallerServers, relayName } from "./relay.mjs";
import {
  createSessionIndex,
  defaultStateDir,
  isNativeSessionId,
} from "./session-index.mjs";
import { packResponse, parseRequest } from "./wire.mjs";
import { promptContent } from "./transcript.mjs";
import { createReliabilityStore, fingerprint } from "./reliability.mjs";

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

function legacyIndexKey(uid, scope, spec) {
  return digest([
    uid,
    scope,
    spec.system,
    spec.effort,
    spec.maxTokens,
    spec.tools,
  ]);
}

function configurationSnapshot(spec) {
  const { model, system, effort, maxTokens, tools } = spec;
  return {
    model,
    system,
    effort,
    ...(maxTokens !== undefined && { maxTokens }),
    tools,
  };
}

function runtimeFingerprint(spec) {
  return digest([spec.system, spec.effort, spec.maxTokens, spec.tools]);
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

function recoveryDetails({
  sessionId,
  messageId,
  phase,
  toolCallIds,
  generation,
}) {
  return {
    sessionId,
    messageId,
    operationId: messageId,
    phase,
    toolCallIds,
    generation: generation ?? null,
  };
}

function turnError(code, message, inFlight, native) {
  const error = new BridgeError(409, code, message);
  if (inFlight) error.recovery = { ...recoveryDetails(inFlight), native };
  return error;
}

async function observeNative(manager, inFlight) {
  if (!inFlight) return { status: "not_checked" };
  try {
    const dir = manager.index.workspacePath();
    const saved = await manager.sdk.getSessionInfo(inFlight.sessionId, { dir });
    if (saved?.sessionId !== inFlight.sessionId) return { status: "missing" };
    const messages = await manager.sdk.getSessionMessages(inFlight.sessionId, {
      dir,
      view: "historical",
    });
    const prompt = messages.findIndex(
      ({ uuid }) => uuid === inFlight.messageId,
    );
    const tail = messages.at(-1);
    const terminal =
      prompt >= 0 &&
      prompt < messages.length - 1 &&
      tail?.type === "assistant" &&
      !tail.parent_tool_use_id &&
      !tail.parent_agent_id &&
      !tail.isApiErrorMessage &&
      ["end_turn", "stop", "stop_sequence", "max_tokens"].includes(
        tail.message?.stop_reason,
      ) &&
      Array.isArray(tail.message?.content) &&
      !tail.message.content.some(({ type }) => type === "tool_use");
    return {
      status: "present",
      promptRecorded: prompt >= 0,
      terminal: terminal
        ? {
            uuid: tail.uuid,
            text: tail.message.content
              .filter(({ type }) => type === "text")
              .map(({ text }) => text)
              .join(""),
          }
        : null,
    };
  } catch {
    return { status: "unavailable" };
  }
}

function publicNative({ status, promptRecorded, terminal }) {
  return {
    status,
    ...(status === "present" && {
      promptRecorded,
      terminalRecorded: !!terminal,
    }),
  };
}

function reconcileCompleted(state, spec, terminal) {
  const pending = state.inFlight;
  if (
    !terminal ||
    !isNativeSessionId(terminal.uuid) ||
    pending.phase === "awaiting_tools" ||
    !pending.requestPrefix ||
    spec.results.length
  )
    return null;
  const { length, digest: fingerprint } = pending.requestPrefix;
  const reply = spec.messages[length];
  if (
    spec.messages.length <= length + 1 ||
    reply?.role !== "assistant" ||
    reply.calls ||
    digest(spec.messages.slice(0, length)) !== fingerprint ||
    digest(reply.content) !==
      digest(terminal.text ? [{ type: "text", text: terminal.text }] : [])
  )
    return null;
  const receipts = pending.operation?.id
    ? [...state.receipts, pending.operation].slice(-32)
    : state.receipts;
  return {
    completed: {
      sessionId: pending.sessionId,
      operationId: pending.messageId,
      runtimeFingerprint: pending.runtimeFingerprint,
      legacyKey: pending.legacyKey,
      length: length + 1,
      digest: digest(spec.messages.slice(0, length + 1)),
      nativeAnchor: terminal.uuid,
    },
    inFlight: null,
    receipts,
  };
}

function checkOperation(state, operation, active) {
  if (!operation.id) return;
  const receipt = state.receipts.find((entry) => entry.id === operation.id);
  const pending =
    state.inFlight?.operation?.id === operation.id ? state.inFlight : null;
  const previous = receipt ?? pending?.operation;
  if (!previous) return;
  if (previous.fingerprint !== operation.fingerprint) {
    throw turnError(
      "qoder_operation_conflict",
      "This operation ID was already used with a different request.",
    );
  }
  if (receipt?.failureCode) {
    const error = turnError(
      "qoder_turn_already_failed",
      "The original operation already returned a Qoder error.",
    );
    error.previousErrorCode = receipt.failureCode;
    throw error;
  }
  if (receipt)
    throw turnError(
      "qoder_turn_already_completed",
      "This operation already completed.",
    );
  if (active)
    throw turnError(
      "qoder_turn_in_progress",
      "This operation is still running.",
      pending,
    );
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
      (call) =>
        typeof call.id === "string" &&
        call.id.length > 0 &&
        ids.delete(call.id),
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

  trace(event) {
    this.manager.trace({
      clientChatId: this.namedScope ?? null,
      chatKey: this.key,
      operationId: this.messageId ?? null,
      attemptId: this.attemptId ?? null,
      generation: this.lease?.generation ?? null,
      routeId: this.manager.routeIds.get(this.key) ?? null,
      ...event,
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
          this.fail(
            new BridgeError(
              502,
              "qoder_session_index_failed",
              "Could not record dispatch to Qoder.",
            ),
          );
          return;
        }
      }
      if (this.closed) return;
      this.trace({
        event: "sdk_user_message",
        sessionId: this.nativeId,
        messageId: message.uuid,
        replayedMessages,
        newMessages,
      });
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
          const assistant = {
            ...this.view.assistant(),
            calls: offered.map(({ id, name, args }) => ({ id, name, args })),
          };
          const prefix = [...this.spec.messages, assistant];
          this.nativeRequestAccepted = true;
          await this.lease.offer(this.messageId, this.nativeId, offered);
          await this.markPending(
            "awaiting_tools",
            offered.map(({ id }) => id),
            true,
            { length: prefix.length, digest: digest(prefix) },
          );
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
        this.fail(
          new BridgeError(
            502,
            "qoder_session_index_failed",
            "Could not record the pending tool calls.",
          ),
        );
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
          ...(this.nativeId &&
            (this.resuming
              ? { resume: this.nativeId }
              : { sessionId: this.nativeId })),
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
    if (
      !this.spec.results.length &&
      state &&
      !state.invalidated &&
      (!inFlight || inFlight.phase === "prepared") &&
      state.length < messages.length &&
      digest(messages.slice(0, state.length)) === state.digest &&
      (!state.runtimeFingerprint ||
        state.runtimeFingerprint === runtimeFingerprint(this.spec))
    ) {
      const saved = await this.manager.sdk.getSessionInfo(state.sessionId, {
        dir: cwd,
      });
      const tailMatches =
        saved?.sessionId === state.sessionId &&
        (!state.nativeAnchor ||
          (
            await this.manager.sdk.getSessionMessages(state.sessionId, {
              dir: cwd,
              view: "historical",
            })
          ).at(-1)?.uuid === state.nativeAnchor);
      if (saved?.sessionId === state.sessionId && tailMatches) {
        this.nativeId = state.sessionId;
        this.resuming = true;
        this.history = messages.slice(0, state.length);
        this.trace({
          event: "resume",
          sessionId: this.nativeId,
          historyMessages: state.length,
        });
        return;
      }
    }
    this.nativeId = randomUUID();
  }

  async writeState(state) {
    const write = this.manager.persist(this.key, state, this.state);
    this.indexWrite = write;
    try {
      await write;
      this.state = await write;
    } finally {
      if (this.indexWrite === write) this.indexWrite = null;
    }
  }

  async markPending(
    phase,
    toolCallIds = this.state.inFlight?.toolCallIds ?? [],
    acknowledge = false,
    toolPrefix,
  ) {
    const receipts = acknowledge ? this.receipts() : this.state.receipts;
    const previous = this.state.inFlight;
    await this.writeState({
      ...this.state,
      receipts,
      inFlight: {
        sessionId: this.nativeId,
        messageId: this.messageId,
        phase,
        toolCallIds,
        generation: this.lease.generation,
        attemptId: this.attemptId,
        configurationRef: this.configurationRef,
        runtimeFingerprint: runtimeFingerprint(this.spec),
        legacyKey: legacyIndexKey(this.uid, this.namedScope, this.spec),
        fingerprint: this.operation.fingerprint,
        operation: this.operation,
        requestPrefix: {
          length: (this.spec.clientMessages ?? this.spec.messages).length,
          digest: digest(this.spec.clientMessages ?? this.spec.messages),
        },
        ...(toolPrefix && { toolPrefix }),
      },
    });
    await this.lease.round(
      this.messageId,
      phase === "submitted" ? "possibly_submitted" : phase,
      {
        nativeId: this.nativeId,
        toolCallIds,
        configurationRef: this.configurationRef,
        ...(phase === "prepared" &&
          previous &&
          previous.messageId !== this.messageId && {
            continuationOf: {
              operationId: previous.messageId,
              generation: previous.generation ?? null,
            },
          }),
        model: this.spec.model,
        attemptId: this.attemptId,
        nativeAck: null,
      },
    );
  }

  receipts(failureCode) {
    if (!this.operation?.id) return this.state.receipts;
    const receipt = { ...this.operation, ...(failureCode && { failureCode }) };
    return [
      ...this.state.receipts.filter((item) => item.id !== receipt.id),
      receipt,
    ].slice(-32);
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
    const cancelled = () =>
      new BridgeError(499, "cancelled", "Cancelled by the caller.");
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
        : new BridgeError(
            502,
            "qoder_model_switch_failed",
            "The Qoder SDK could not switch this session to the requested model.",
          );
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
    this.attemptId = this.manager.attemptIds.get(this.key);
    this.nativeAnchor = null;
    const view = packResponse(spec, () => this.close(true));
    this.view = view;
    this.signal = signal;
    this.cancelView = () =>
      this.fail(
        new BridgeError(499, "cancelled", "Cancelled by the caller."),
        true,
      );
    signal?.addEventListener("abort", this.cancelView, { once: true });
    this.refreshDeadline();
    this.heartbeat = setInterval(
      () => this.view?.comment("qoder-cli keepalive"),
      10_000,
    );
    this.heartbeat.unref();
    if (resumeTools) {
      if (this.persistent) {
        try {
          await this.lease.recordResults(spec.results);
          this.trace({
            event: "tool_results_recorded",
            count: spec.results.length,
          });
          await this.lease.round(this.messageId, "results_recorded");
          await this.markPending("tool_results_submitted");
        } catch {
          this.close();
          throw new BridgeError(
            502,
            "qoder_session_index_failed",
            "Could not record the tool results before returning them to Qoder.",
          );
        }
        if (this.closed)
          throw new BridgeError(499, "cancelled", "Cancelled by the caller.");
      }
      this.trace({
        event: "sdk_tool_results",
        sessionId: this.nativeId,
        count: spec.results.length,
      });
      if (this.closed)
        throw new BridgeError(
          499,
          "cancelled",
          "Closed before recorded results were forwarded.",
        );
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
        if (this.persistent) {
          await this.lease.forwarded(result.id);
          this.trace({
            event: "tool_result_locally_forwarded",
            toolId: result.id,
            nativeAck: null,
          });
        }
      }
      this.scheduleTools();
    } else {
      this.messageId = randomUUID();
      this.nativeRequestAccepted = false;
      if (this.persistent) {
        try {
          // A crash after dispatch must never make partial CLI history resumable.
          this.configurationRef = await this.lease.snapshot(
            configurationSnapshot(this.spec),
          );
          await this.markPending("prepared", []);
        } catch (cause) {
          this.close();
          if (cause instanceof BridgeError) throw cause;
          throw new BridgeError(
            502,
            "qoder_session_index_failed",
            "Could not record the native Qoder session before sending the prompt.",
          );
        }
        if (this.closed || signal?.aborted) {
          this.close();
          throw new BridgeError(499, "cancelled", "Cancelled by the caller.");
        }
      }
      const newMessages = this.history
        ? spec.messages.slice(this.history.length)
        : spec.messages;
      const content = promptContent(newMessages, fromHistory);
      this.input.push({
        message: {
          type: "user",
          uuid: this.messageId,
          message: { role: "user", content },
          parent_tool_use_id: null,
          client_composed: true,
        },
        replayedMessages: fromHistory
          ? newMessages.length
          : Math.max(0, newMessages.length - 1),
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
        if (
          this.persistent &&
          ((item.type === "system" && item.subtype === "init") ||
            item.type === "result")
        ) {
          if (
            isNativeSessionId(item.session_id) &&
            item.session_id.toLowerCase() !== this.nativeId.toLowerCase()
          ) {
            this.fail(
              new BridgeError(
                502,
                "qoder_session_mismatch",
                "Qoder CLI returned a different native session ID.",
              ),
            );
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
    } catch (cause) {
      if (!this.closed)
        this.fail(
          cause instanceof BridgeError
            ? cause
            : new BridgeError(
                502,
                "qoder_transport_error",
                "The official Qoder SDK transport failed.",
              ),
        );
    }
  }

  async onEvent(item) {
    const { event } = item;
    const view = this.view;
    this.refreshDeadline();
    if (
      this.persistent &&
      !this.nativeRequestAccepted &&
      (item.type === "assistant" || item.type === "stream_event")
    ) {
      this.nativeRequestAccepted = true;
      await this.lease.round(this.messageId, "native_confirmed", {
        nativeAcceptance: {
          kind: "sdk_output_observed",
          nativeId: this.nativeId,
        },
      });
      if (this.closed) return;
    }
    if (item.type === "system" && item.subtype === "api_retry")
      this.trace({
        event: "native_api_retry_observed",
        attempt: Number.isSafeInteger(item.attempt) ? item.attempt : null,
      });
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
      if (
        isNativeSessionId(item.uuid) &&
        !item.parent_tool_use_id &&
        !item.parent_agent_id &&
        !item.isApiErrorMessage &&
        !item.isVisibleInTranscriptOnly
      )
        this.nativeAnchor = item.uuid;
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
      if (this.persistent)
        await this.lease.round(
          this.messageId,
          this.pending.size || this.state.inFlight?.toolCallIds.length
            ? "needs_reconciliation"
            : "confirmed_failed",
          { failureCode: error.code, nativeTerminalFailure: true },
        );
      if (this.queuedStatus) error.queue = this.queuedStatus;
      if (
        this.persistent &&
        !this.pending.size &&
        !this.state.inFlight?.toolCallIds.length
      ) {
        return this.writeState({
          ...this.state,
          completed:
            this.state.completed?.sessionId === this.nativeId
              ? { ...this.state.completed, invalidated: true }
              : this.state.completed,
          inFlight: null,
          receipts: this.receipts(error.code),
        })
          .catch(() => {})
          .finally(() => this.fail(error));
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
    if (
      typeof item.queue_type === "string" &&
      /^[a-z0-9_-]{1,24}$/i.test(item.queue_type)
    )
      queue.category = item.queue_type;
    for (const key of [
      "queue_count",
      "queue_wait_elapsed_ms",
      "queue_max_wait_ms",
    ]) {
      if (Number.isSafeInteger(item[key]) && item[key] >= 0)
        queue[key] = item[key];
    }
    for (const key of ["request_id", "request_set_id"]) {
      if (
        typeof item[key] === "string" &&
        /^[a-z0-9_-]{1,96}$/i.test(item[key])
      )
        queue[key] = item[key];
    }
    this.view.comment("qoder-cli queue " + JSON.stringify(queue));

    this.queuedStatus = queue.status === "queued" ? queue : null;
  }

  async finish(reason) {
    const view = this.view;
    this.history = [
      ...(this.spec.clientMessages ?? this.spec.messages),
      view.assistant(),
    ];
    if (this.persistent && this.confirmedNativeId && reason !== "tool_calls") {
      const checkpoint = {
        sessionId: this.nativeId,
        operationId: this.messageId,
        length: this.history.length,
        digest: digest(this.history),
        runtimeFingerprint: runtimeFingerprint(this.spec),
        legacyKey: legacyIndexKey(this.uid, this.namedScope, this.spec),
        ...(this.nativeAnchor && { nativeAnchor: this.nativeAnchor }),
      };
      try {
        await this.lease.confirm(this.messageId, {
          kind: "native_turn_completed",
          sessionId: this.nativeId,
          anchor: this.nativeAnchor ?? null,
        });
        await this.lease.round(this.messageId, "native_finished", {
          nativeAck: "turn_completed",
          completedCheckpoint: checkpoint,
        });
        await this.writeState({
          completed: checkpoint,
          inFlight: null,
          receipts: this.receipts(),
        });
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

  close(
    interrupt = false,
    error = new BridgeError(499, "cancelled", "The Qoder session was closed."),
  ) {
    if (this.closed) return this.closeTask;
    this.cancelRequested = error.code === "cancelled" && !!this.state?.inFlight;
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
      if (this.manager.closing.get(this.key) === task)
        this.manager.closing.delete(this.key);
    });
    return this.closeTask;
  }

  async closeQuery(interrupt) {
    if (interrupt && this.query?.interrupt) {
      let timer;
      try {
        await Promise.race([
          Promise.resolve().then(() => this.query.interrupt()),
          new Promise((resolve) => {
            timer = setTimeout(resolve, interruptTimeout);
          }),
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
    if (
      this.cancelRequested &&
      this.state.inFlight?.messageId === this.messageId
    )
      await this.lease
        ?.round(this.messageId, "cancel_requested", {
          nativeCancellationAck: null,
        })
        .catch(() => {});
    await this.lease?.release();
    if (this.manager.leases.get(this.key) === this.lease)
      this.manager.leases.delete(this.key);
  }
}

export function createNativeBridge({
  sdk = officialSdk,
  stateDir = defaultStateDir,
  trace = process.env.MAGPIE_QODER_TRACE === "1"
    ? (event) =>
        console.warn(JSON.stringify({ provider: "qoder-native", ...event }))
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
    reliability: stateDir ? createReliabilityStore(stateDir) : null,
    leases: new Map(),
    aliases: new Map(),
    routeIds: new Map(),
    attemptIds: new Map(),
    identities: new Map(),
    cli,
    sessions: new Map(),
    closing: new Map(),
    calls: new Map(),
    preparing: new Map(),
    trace(event) {
      try {
        trace(event);
      } catch {}
    },
    workspace: (persistent) =>
      persistent
        ? manager.index.workspace()
        : (workspace ??= mkdtemp(join(tmpdir(), "qoder-native-"))),
  };
  manager.persist = async (key, state, previous) => {
    const next = {
      ...state,
      identityKey: key,
      legacyKeys: [
        ...new Set([
          ...(state.legacyKeys ?? []),
          ...(manager.aliases.get(key) ?? []),
        ]),
      ],
    };
    await manager.leases.get(key).run(async () => {
      const currentAlias =
        next.inFlight?.legacyKey ??
        next.completed?.legacyKey ??
        next.legacyKeys.at(-1);
      const existingAliases = new Map();
      const samePending = (a, b) =>
        a &&
        b &&
        a.sessionId === b.sessionId &&
        a.messageId === b.messageId &&
        (!a.generation || !b.generation || a.generation === b.generation);
      for (const alias of next.legacyKeys) {
        const raw = await manager.index.raw(alias);
        if (!raw) continue;
        let old;
        let archived;
        try {
          old = JSON.parse(raw);
          existingAliases.set(alias, old);
          if (old.identityKey && old.identityKey !== key)
            throw turnError(
              "qoder_legacy_state_conflict",
              "A legacy namespace belongs to a different identity; its record was not read into this session.",
            );
          if (
            old.identityKey === key &&
            old.inFlight?.legacyBarrier &&
            alias !== currentAlias
          )
            continue;
          archived = await manager.index.archive(key, alias, raw);
        } catch (cause) {
          if (cause instanceof BridgeError) throw cause;
          archived ??= await manager.index.archive(key, alias, raw);
          const error = turnError(
            "qoder_legacy_state_conflict",
            "A legacy index is unreadable; its original bytes were retained.",
          );
          error.recovery = { legacy: archived };
          throw error;
        }
        if (
          (old.identityKey && old.identityKey !== key) ||
          (old.version === 1 && old.stage !== "complete") ||
          (old.inFlight &&
            !samePending(old.inFlight, next.inFlight) &&
            !samePending(old.inFlight, previous?.inFlight) &&
            !(old.identityKey === key && old.inFlight.legacyBarrier))
        ) {
          const error = turnError(
            "qoder_legacy_state_conflict",
            "A different legacy operation needs reconciliation; its record was not overwritten.",
            old.inFlight,
          );
          error.recovery = { ...error.recovery, legacy: archived };
          throw error;
        }
      }
      for (const alias of next.legacyKeys)
        if (alias !== key) {
          const existing = existingAliases.get(alias);
          if (
            alias !== currentAlias &&
            existing?.identityKey === key &&
            existing.inFlight?.legacyBarrier
          )
            continue;
          if (alias === currentAlias && !next.completed?.invalidated)
            await manager.index.write(alias, next);
          else {
            const fingerprint = digest([
              key,
              currentAlias,
              "runtime-generation-changed",
            ]);
            const pending = next.inFlight ?? {
              sessionId: next.completed?.sessionId,
              messageId: randomUUID(),
              fingerprint,
              operation: { fingerprint },
              requestPrefix: { length: 1, digest: next.completed?.digest },
            };
            if (pending.sessionId)
              await manager.index.write(alias, {
                identityKey: key,
                completed: null,
                inFlight: {
                  ...pending,
                  phase: "submitted",
                  toolCallIds: [],
                  legacyBarrier: true,
                },
                receipts: [],
              });
          }
        }
      await manager.index.write(key, next);
    });
    return next;
  };
  async function fetchNative(url, init, auth) {
    if (manager.closed)
      throw new BridgeError(499, "cancelled", "The Qoder bridge is closed.");
    const uid =
      auth?.type === "oauth" && !auth.lingma ? String(auth.uid ?? "") : "";
    if (!uid)
      throw new BridgeError(
        409,
        "qoder_account_required",
        "Select a Qoder account signed in to both Magpie and Qoder CLI.",
      );
    let spec = parseRequest(url, init.body);
    const namedScope =
      init.headers.get("x-magpie-qoder-session") ||
      init.headers.get("x-magpie-session") ||
      init.headers.get("x-session-id");
    const scope =
      namedScope || digest([spec.model, spec.system, spec.messages[0]]);
    const legacyKey = digest([
      uid,
      scope,
      spec.system,
      spec.effort,
      spec.maxTokens,
      spec.tools,
    ]);
    const identityKey = digest([
      "qoder",
      uid,
      auth.domain ?? "international",
      auth.enterpriseId ?? null,
      scope,
    ]);
    let key = namedScope && manager.index ? identityKey : legacyKey;
    if (spec.results.length) {
      const owner = manager.calls.get(spec.results[0].id);
      const described = spec.messages.findLast(
        (message) => message.role === "assistant",
      )?.calls;
      if (owner && described)
        for (const result of spec.results) {
          const original = owner.pending.get(result.id),
            claim = described.find((call) => call.id === result.id);
          if (
            original &&
            claim &&
            fingerprint({ name: claim.name, args: claim.args }) !==
              fingerprint({ name: original.name, args: original.args })
          )
            throw turnError(
              "qoder_tool_receipt_conflict",
              "The caller changed an owned tool input.",
            );
        }
      if (
        owner &&
        namedScope &&
        owner.identityKey === identityKey &&
        owner.uid === uid &&
        owner.namedScope === namedScope &&
        spec.results.every((result) => manager.calls.get(result.id) === owner)
      ) {
        key = owner.key;
      } else if (spec.results.some((result) => manager.calls.has(result.id))) {
        throw toolMismatch();
      }
    }
    manager.identities.set(key, identityKey);
    const persistent = !!namedScope && !!manager.index;
    const id = init.headers.get("idempotency-key");
    const operation = {
      fingerprint: digest(spec),
      ...(id && { id: digest(id) }),
    };
    if (id && (!persistent || id.length > 128)) {
      throw new BridgeError(
        400,
        "invalid_qoder_operation",
        "An idempotency key requires a named Qoder session and at most 128 characters.",
      );
    }
    const recoveryAction = init.headers.get("x-qoder-recovery");
    if (
      recoveryAction &&
      !["inspect", "restart", "reuse-results", "settle"].includes(
        recoveryAction,
      )
    )
      throw new BridgeError(
        400,
        "unsupported_recovery_action",
        "Use a documented Qoder recovery action.",
      );
    if (recoveryAction === "inspect") {
      if (!persistent)
        throw new BridgeError(
          400,
          "qoder_session_required",
          "Recovery inspection requires a named Qoder session.",
        );
      let state = await manager.index.read(key);
      if (!state.known) state = await manager.index.read(legacyKey);
      const { completed, inFlight } = state;
      const ledger = await manager.reliability.inspect(key);
      const aliasState = await manager.index
        .read(legacyKey)
        .catch((error) => ({ readError: error.code ?? "invalid_record" }));
      const sameCurrent =
        aliasState.inFlight &&
        ((inFlight &&
          aliasState.inFlight.sessionId === inFlight.sessionId &&
          aliasState.inFlight.messageId === inFlight.messageId) ||
          (completed?.sessionId === aliasState.inFlight.sessionId &&
            completed?.operationId === aliasState.inFlight.messageId));
      const legacyConflict =
        aliasState.identityKey && aliasState.identityKey !== key
          ? { key: legacyKey, error: "foreign_identity" }
          : aliasState.readError
            ? { key: legacyKey, error: aliasState.readError }
            : aliasState.inFlight &&
                !aliasState.inFlight.legacyBarrier &&
                !sameCurrent
              ? {
                  key: legacyKey,
                  inFlight: recoveryDetails(aliasState.inFlight),
                }
              : null;
      return Response.json({
        object: "qoder.recovery",
        completed: completed
          ? { sessionId: completed.sessionId, length: completed.length }
          : null,
        inFlight: inFlight ? recoveryDetails(inFlight) : null,
        native: publicNative(await observeNative(manager, inFlight)),
        ledger,
        legacyConflict,
        missingEvidence: legacyConflict
          ? [
              "A different legacy runtime has an unresolved operation; inspect its original native session and caller tool results before recovery.",
            ]
          : inFlight
            ? [
                "Native tool acknowledgement must be observed, not inferred from a local callback.",
              ]
            : [],
        actions:
          !legacyConflict && inFlight
            ? [
                "settle",
                ...(inFlight.toolCallIds.length ? [] : ["restart"]),
                ...(ledger.receipts.some((r) => r.resultDigest)
                  ? ["reuse-results"]
                  : []),
              ]
            : [],
      });
    }

    const activeOwner = manager.calls.get(spec.results[0]?.id);
    const actualAlias =
      activeOwner?.key === key
        ? legacyIndexKey(uid, scope, activeOwner.spec)
        : legacyKey;
    manager.aliases.set(
      key,
      new Set([...(manager.aliases.get(key) ?? []), actualAlias]),
    );
    const preparing = manager.preparing.get(key);
    if (preparing) {
      if (operation.id && operation.id === preparing.id) {
        const code =
          operation.fingerprint === preparing.fingerprint
            ? "qoder_turn_in_progress"
            : "qoder_operation_conflict";
        manager.trace({ event: "duplicate_suppressed", outcome: code });
        throw turnError(code, "This operation is already being prepared.");
      }
      throw turnError(
        "qoder_session_busy",
        "A response is being prepared in this Qoder session.",
      );
    }
    manager.routeIds.set(key, init.headers.get("x-magpie-route-id") ?? null);
    manager.attemptIds.set(key, randomUUID());
    manager.trace({
      event: "client_generation_request",
      chatKey: key,
      clientChatId: namedScope ?? null,
      attemptId: manager.attemptIds.get(key),
      clientOperationId: operation.id ?? null,
    });
    manager.preparing.set(key, operation);
    try {
      const session = manager.sessions.get(key);
      if (!session) await manager.closing.get(key);
      if (persistent && !manager.leases.has(key)) {
        const beforeClaim = ["restart", "reuse-results", "settle"].includes(
          recoveryAction,
        )
          ? async () => {
              let current = await manager.index.read(key);
              if (!current.known) current = await manager.index.read(legacyKey);
              const pending = current.inFlight;
              checkOperation(current, operation, false);
              if (
                !pending ||
                init.headers.get("x-qoder-recovery-message-id") !==
                  pending.messageId ||
                (pending.generation &&
                  init.headers.get("x-qoder-recovery-generation") !==
                    pending.generation)
              )
                throw turnError(
                  "qoder_recovery_conflict",
                  "Recovery requires the current inspected operation and generation.",
                  pending,
                );
              if (recoveryAction === "restart") {
                const length = current.completed?.length ?? 0;
                if (
                  pending.phase === "prepared" ||
                  pending.toolCallIds.length ||
                  spec.results.length ||
                  spec.messages.length !== length + 1 ||
                  spec.messages.at(-1).role !== "user" ||
                  (current.completed &&
                    digest(spec.messages.slice(0, length)) !==
                      current.completed.digest) ||
                  (operation.id && operation.id === pending.operation?.id)
                )
                  throw turnError(
                    "qoder_recovery_conflict",
                    "Restart needs a new user turn and no unresolved tools.",
                    pending,
                  );
              } else {
                if (!pending.generation)
                  throw turnError(
                    "qoder_recovery_conflict",
                    "The legacy generation is unknown.",
                    pending,
                  );
                await manager.reliability.configuration(
                  key,
                  pending.configurationRef,
                );
                if (recoveryAction === "reuse-results") {
                  const records = await manager.reliability.records(
                    key,
                    pending.toolCallIds,
                  );
                  if (
                    !pending.toolCallIds.length ||
                    records.some(
                      (r) =>
                        !r?.resultDigest ||
                        r.operationId !== pending.messageId ||
                        r.generation !== pending.generation ||
                        fingerprint(r.result) !== r.resultDigest,
                    )
                  )
                    throw turnError(
                      "qoder_recovery_conflict",
                      "Every original result must be independently recorded.",
                      pending,
                    );
                  const descriptions = spec.messages.findLast(
                    (m) => m.role === "assistant",
                  )?.calls;
                  if (descriptions)
                    for (const record of records) {
                      const claim = descriptions.find(
                        (c) => c.id === record.toolId,
                      );
                      if (
                        claim &&
                        record.inputDigest !==
                          fingerprint({ name: claim.name, args: claim.args })
                      )
                        throw turnError(
                          "qoder_tool_receipt_conflict",
                          "The caller changed a recorded tool input.",
                        );
                    }
                  if (
                    !spec.results.length &&
                    spec.messages.at(-1)?.role !== "user"
                  )
                    throw toolMismatch();
                  if (spec.results.length) {
                    await manager.reliability.verifyResults(key, spec.results);
                    if (
                      spec.results.length !== pending.toolCallIds.length ||
                      !spec.results.every((r) =>
                        pending.toolCallIds.includes(r.id),
                      )
                    )
                      throw toolMismatch();
                  }
                } else {
                  const native = await observeNative(manager, pending);
                  if (
                    !native.terminal ||
                    !native.promptRecorded ||
                    pending.toolCallIds.length ||
                    spec.messages.length !== pending.requestPrefix.length ||
                    digest(spec.messages) !== pending.requestPrefix.digest
                  )
                    throw turnError(
                      "qoder_recovery_conflict",
                      "A saved native terminal reply must match the original request.",
                      pending,
                      publicNative(native),
                    );
                }
              }
            }
          : undefined;
        const lease = await manager.reliability.acquire(key, { beforeClaim });
        if (manager.closed || init.signal?.aborted) {
          await lease.release();
          throw new BridgeError(
            499,
            "cancelled",
            "Cancelled before Qoder dispatch.",
          );
        }
        manager.leases.set(key, lease);
      }
      let state =
        session?.state ?? (persistent ? await manager.index.read(key) : null);
      if (persistent && !state.known) {
        const legacy = await manager.index.read(legacyKey);
        if (legacy.known) state = { ...legacy, legacyKeys: [legacyKey] };
      }
      if (state?.legacyUnknown)
        throw turnError(
          "qoder_turn_outcome_unknown",
          "The legacy session lacks enough execution evidence; inspect its native archive.",
        );
      if (!session && state?.inFlight?.generation) {
        const original = state.inFlight;
        const durable = await manager.reliability.readRound(
          key,
          original.messageId,
        );
        if (
          durable?.generation === original.generation &&
          durable.phase === "confirmed_failed" &&
          durable.nativeTerminalFailure &&
          original.toolCallIds.length === 0
        ) {
          const receipt = original.operation.id
            ? { ...original.operation, failureCode: durable.failureCode }
            : null;
          state = await manager.persist(
            key,
            {
              ...state,
              completed:
                state.completed?.sessionId === original.sessionId
                  ? { ...state.completed, invalidated: true }
                  : state.completed,
              inFlight: null,
              receipts: receipt
                ? [
                    ...state.receipts.filter((r) => r.id !== receipt.id),
                    receipt,
                  ].slice(-32)
                : state.receipts,
            },
            state,
          );
        } else if (
          durable?.generation === original.generation &&
          durable.phase === "native_finished" &&
          durable.nativeAck === "turn_completed" &&
          durable.completedCheckpoint?.sessionId === original.sessionId &&
          durable.completedCheckpoint?.operationId === original.messageId
        ) {
          const checkpoint = durable.completedCheckpoint;
          state = await manager.persist(
            key,
            {
              ...state,
              completed: checkpoint,
              inFlight: null,
              receipts: original.operation.id
                ? [...state.receipts, original.operation].slice(-32)
                : state.receipts,
            },
            state,
          );
          if (
            spec.messages.length <= checkpoint.length ||
            digest(spec.messages.slice(0, checkpoint.length)) !==
              checkpoint.digest
          )
            throw turnError(
              "qoder_turn_already_completed",
              "The native completion was recovered; include its terminal reply before continuing.",
            );
        }
      }
      let stored =
        persistent && spec.results.length
          ? await manager.reliability.verifyResults(key, spec.results)
          : [];
      if (
        !manager.calls.has(spec.results[0]?.id) &&
        stored.length &&
        stored.every((r) => r?.resultDigest)
      ) {
        const pendingIds = state?.inFlight?.toolCallIds ?? [];
        if (
          !pendingIds.length ||
          !spec.results.every((r) => pendingIds.includes(r.id))
        ) {
          const error = turnError(
            "tool_result_already_consumed",
            "These exact tool results are already recorded; inspect their receipts before continuing.",
          );
          error.recovery = {
            receipts: stored.map((r) => ({
              toolId: r.toolId,
              resultDigest: r.resultDigest,
              phase: r.phase,
              nativeAck: r.nativeAck,
            })),
          };
          throw error;
        }
      }
      const pending = state?.inFlight;
      const described = spec.messages.findLast(
        (message) => message.role === "assistant",
      )?.calls;
      if (described)
        for (const record of stored) {
          const claim = described.find((call) => call.id === record?.toolId);
          if (
            record &&
            claim &&
            record.inputDigest !==
              fingerprint({ name: claim.name, args: claim.args })
          )
            throw turnError(
              "qoder_tool_receipt_conflict",
              "The caller changed a recorded tool input.",
            );
        }
      if (
        !session &&
        pending?.generation &&
        spec.results.length &&
        !described &&
        pending.toolCallIds.length === spec.results.length &&
        spec.results.every((r) => pending.toolCallIds.includes(r.id)) &&
        stored.every(
          (r) =>
            r &&
            r.operationId === pending.messageId &&
            r.generation === pending.generation,
        )
      ) {
        const visible = spec.messages;
        const remaining = visible.filter(
          (m) => !(m.role === "tool" && pending.toolCallIds.includes(m.id)),
        );
        const last = remaining.at(-1)?.role === "user" ? remaining.pop() : null;
        spec = {
          ...spec,
          clientMessages: visible,
          messages: [
            ...remaining,
            {
              role: "assistant",
              content: [],
              calls: stored.map((r) => ({
                id: r.toolId,
                name: r.name,
                args: r.args,
              })),
            },
            ...spec.results.map((r) => ({
              role: "tool",
              id: r.id,
              content: r.content,
              isError: r.isError,
            })),
            ...(last ? [last] : []),
          ],
        };
      }
      if (
        !session &&
        pending &&
        (spec.results.length ||
          ["settle", "reuse-results"].includes(recoveryAction))
      ) {
        const original = await manager.reliability.configuration(
          key,
          pending.configurationRef,
        );
        spec = { ...spec, ...original };
      }
      if (["settle", "reuse-results"].includes(recoveryAction)) {
        if (
          session ||
          !pending ||
          init.headers.get("x-qoder-recovery-message-id") !==
            pending.messageId ||
          !pending.generation ||
          init.headers.get("x-qoder-recovery-generation") !== pending.generation
        )
          throw turnError(
            "qoder_recovery_conflict",
            "Recovery requires the inspected operation and generation.",
            pending,
          );
        if (recoveryAction === "settle") {
          const native = await observeNative(manager, pending);
          if (
            !native.terminal ||
            !native.promptRecorded ||
            pending.toolCallIds.length ||
            spec.messages.length !== pending.requestPrefix.length ||
            digest(spec.messages) !== pending.requestPrefix.digest
          )
            throw turnError(
              "qoder_recovery_conflict",
              "The native completed response does not match this request.",
              pending,
              publicNative(native),
            );
          const view = packResponse(spec, () => {});
          if (native.terminal.text) view.delta("text", native.terminal.text);
          const history = [...spec.messages, view.assistant()];
          state = await manager.persist(
            key,
            {
              ...state,
              completed: {
                sessionId: pending.sessionId,
                length: history.length,
                digest: digest(history),
                nativeAnchor: native.terminal.uuid,
                runtimeFingerprint: runtimeFingerprint(spec),
                legacyKey,
              },
              inFlight: null,
              receipts: pending.operation.id
                ? [...state.receipts, pending.operation].slice(-32)
                : state.receipts,
            },
            state,
          );
          manager.trace({
            event: "native_terminal_replayed",
            operationId: pending.messageId,
            generation: pending.generation,
          });
          view.finish("stop");
          return view.response;
        }
        const receipts = await manager.reliability.records(
          key,
          pending.toolCallIds,
        );
        if (
          !pending.toolCallIds.length ||
          receipts.some(
            (r) =>
              !r?.resultDigest ||
              r.operationId !== pending.messageId ||
              r.generation !== pending.generation,
          )
        )
          throw turnError(
            "qoder_recovery_conflict",
            "Recovery needs independently recorded results for every pending tool.",
            pending,
          );
        if (!spec.results.length) {
          const last = spec.messages.at(-1);
          if (last?.role !== "user") throw toolMismatch();
          const messages = [
            ...spec.messages.slice(0, -1),
            {
              role: "assistant",
              content: [],
              calls: receipts.map((r) => ({
                id: r.toolId,
                name: r.name,
                args: r.args,
              })),
            },
            ...receipts.map((r) => ({
              role: "tool",
              id: r.toolId,
              ...r.result,
            })),
            last,
          ];
          spec = {
            ...spec,
            clientMessages: spec.messages,
            messages,
            results: receipts.map((r) => ({ id: r.toolId, ...r.result })),
            resultContext: last.content,
          };
        }
        stored = await manager.reliability.verifyResults(key, spec.results);
      }
      if (
        !session &&
        pending?.generation &&
        spec.results.length &&
        pending.toolCallIds.length === spec.results.length &&
        spec.results.every((result) =>
          pending.toolCallIds.includes(result.id),
        ) &&
        completedToolRound(spec) &&
        stored.every(Boolean)
      ) {
        const calls = spec.messages.findLast(
          (m) => m.role === "assistant",
        ).calls;
        if (
          !stored.every(
            (r) =>
              r.operationId === pending.messageId &&
              r.generation === pending.generation &&
              r.inputDigest ===
                fingerprint({
                  name: calls.find((c) => c.id === r.toolId)?.name,
                  args: calls.find((c) => c.id === r.toolId)?.args,
                }),
          )
        )
          throw toolMismatch();
        await manager.leases.get(key).recordResults(spec.results, {
          operationId: pending.messageId,
          generation: pending.generation,
        });
        stored = await manager.reliability.verifyResults(key, spec.results);
      }
      const restart = recoveryAction === "restart";
      if (restart) {
        const checkpoint = state?.completed;
        const prefixLength = checkpoint?.length ?? 0;
        if (
          session ||
          !pending ||
          pending.phase === "prepared" ||
          pending.toolCallIds.length > 0 ||
          init.headers.get("x-qoder-recovery-message-id") !==
            pending.messageId ||
          (pending.generation &&
            init.headers.get("x-qoder-recovery-generation") !==
              pending.generation) ||
          (operation.id && operation.id === pending.operation?.id) ||
          (pending.toolCallIds.length > 0 &&
            operation.fingerprint === pending.fingerprint) ||
          spec.results.length ||
          spec.messages.length !== prefixLength + 1 ||
          spec.messages.at(-1).role !== "user" ||
          (checkpoint &&
            digest(spec.messages.slice(0, prefixLength)) !== checkpoint.digest)
        ) {
          throw turnError(
            "qoder_recovery_conflict",
            "Restart requires the inspected message ID and a new user turn based on the last completed history.",
            pending,
          );
        }
      }
      if (state) {
        checkOperation(state, operation, !!session?.view);
        const recoveredTools =
          ["awaiting_tools", "tool_results_submitted"].includes(
            pending?.phase,
          ) &&
          completedToolRound(spec) &&
          spec.results.length === pending.toolCallIds.length &&
          spec.results.every((result) =>
            pending.toolCallIds.includes(result.id),
          ) &&
          ((stored.length && stored.every((r) => r?.resultDigest)) ||
            (pending.toolPrefix &&
              digest(spec.messages.slice(0, pending.toolPrefix.length)) ===
                pending.toolPrefix.digest));
        if (!session && recoveredTools && pending.generation) {
          const native = await observeNative(manager, pending);
          if (
            native.terminal &&
            stored.every((r) =>
              ["forwarded", "acknowledged"].includes(r?.phase),
            )
          )
            throw turnError(
              "qoder_recovery_native_completed",
              "The native turn already completed; supply its saved terminal reply in client history to settle before the next turn.",
              pending,
              publicNative(native),
            );
          await manager.leases
            .get(key)
            .recover(
              pending.messageId,
              pending.generation,
              publicNative(native),
            );
        }
        if (
          !session &&
          pending &&
          pending.phase !== "prepared" &&
          !recoveredTools &&
          !restart
        ) {
          const native = await observeNative(manager, pending);
          const delivered = await manager.reliability.records(
            key,
            pending.toolCallIds,
          );
          const deliveryKnown =
            !pending.toolCallIds.length ||
            delivered.every(
              (r) => r && ["forwarded", "acknowledged"].includes(r.phase),
            );
          const reconciled = deliveryKnown
            ? reconcileCompleted(state, spec, native.terminal)
            : null;
          if (!reconciled) {
            throw turnError(
              "qoder_turn_outcome_unknown",
              "The previous Qoder operation needs reconciliation. Inspect recovery state before continuing.",
              pending,
              publicNative(native),
            );
          }
          if (manager.closed)
            throw new BridgeError(
              499,
              "cancelled",
              "The Qoder bridge is closed.",
            );
          await manager.persist(key, reconciled, state);
          state = reconciled;
        }
      }
      return await dispatch(
        key,
        spec,
        uid,
        persistent,
        state,
        operation,
        init.signal,
        namedScope,
      );
    } catch (error) {
      if (
        [
          "qoder_turn_in_progress",
          "qoder_turn_already_completed",
          "qoder_turn_already_failed",
          "qoder_operation_conflict",
        ].includes(error.code)
      ) {
        manager.trace({ event: "duplicate_suppressed", outcome: error.code });
      } else if (error.code === "qoder_turn_outcome_unknown") {
        manager.trace({ event: "recovery_required", outcome: error.code });
      }
      throw error;
    } finally {
      manager.preparing.delete(key);
      if (!manager.sessions.has(key) && manager.leases.has(key)) {
        await manager.leases.get(key).release();
        manager.leases.delete(key);
      }
    }
  }

  async function dispatch(
    key,
    spec,
    uid,
    persistent,
    state,
    operation,
    signal,
    namedScope,
  ) {
    if (manager.closed)
      throw new BridgeError(499, "cancelled", "The Qoder bridge is closed.");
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
        return owner.begin(
          { ...spec, model, system, effort, maxTokens, tools },
          signal,
          false,
          operation,
        );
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
    if (
      session?.starting ||
      session?.switching ||
      session?.view ||
      session?.awaitingTools
    ) {
      throw new BridgeError(
        409,
        "qoder_session_busy",
        "A response or caller tool is still active in this Qoder session.",
      );
    }
    if (session && !hasPrefix(session.history, spec.messages)) {
      await session.close();
      session = null;
      if (persistent)
        manager.leases.set(key, await manager.reliability.acquire(key));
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
      session.identityKey = manager.identities.get(key);
      session.lease = persistent ? manager.leases.get(key) : null;
      session.starting = true;
      manager.sessions.set(key, session);
      await session.start(signal);
      session.starting = false;
    } else if (runtimeFingerprint(session.spec) !== runtimeFingerprint(spec)) {
      await session.close();
      session = new Session(manager, key, spec, uid, persistent, state);
      session.namedScope = namedScope;
      session.identityKey = manager.identities.get(key);
      session.lease = persistent
        ? await manager.reliability.acquire(key)
        : null;
      if (persistent) manager.leases.set(key, session.lease);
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
