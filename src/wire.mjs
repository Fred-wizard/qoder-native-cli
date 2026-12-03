import { randomUUID } from "node:crypto";
import { BridgeError, publicError } from "./errors.mjs";

const names = /^[A-Za-z0-9_-]{1,64}$/;
const textBlock = (text) => ({ type: "text", text: String(text ?? "") });
const blocks = (value) =>
  typeof value === "string"
    ? [textBlock(value)]
    : Array.isArray(value)
      ? value
      : [];
const invalid = (message) =>
  new BridgeError(400, "unsupported_request", message);

function image(block) {
  if (block.type === "image_url") {
    const url = block.image_url?.url ?? block.image_url;
    const match =
      /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(
        url,
      );
    if (match)
      return {
        type: "image",
        source: { type: "base64", media_type: match[1], data: match[2] },
      };
  }
  if (
    block.type === "image" &&
    block.source?.type === "base64" &&
    /^image\/(?:png|jpeg|gif|webp)$/.test(block.source.media_type) &&
    typeof block.source.data === "string" &&
    /^[A-Za-z0-9+/=]+$/.test(block.source.data)
  )
    return block;
  throw invalid("The native bridge accepts images supplied as base64 data.");
}
function textAndImages(value) {
  return blocks(value).flatMap((block) => {
    if (
      block.type === "text" ||
      block.type === "input_text" ||
      block.type === "output_text"
    )
      return block.text ? [textBlock(block.text)] : [];
    if (block.type === "image" || block.type === "image_url")
      return [image(block)];
    if (
      ["thinking", "redacted_thinking", "tool_use", "tool_result"].includes(
        block.type,
      )
    )
      return [];
    throw invalid("A content block is unsupported by the native Qoder bridge.");
  });
}
function normalizeMessages(body) {
  const messages = [];
  const system = blocks(body.system).map((x) => x.text ?? "");
  for (const m of body.messages) {
    if (m.role === "system" || m.role === "developer") {
      system.push(...blocks(m.content).map((x) => x.text ?? ""));
      continue;
    }
    if (m.role === "tool") {
      messages.push({
        role: "tool",
        id: m.tool_call_id,
        content: textAndImages(m.content),
        isError: m.is_error === true,
      });
      continue;
    }
    if (!["user", "assistant"].includes(m.role))
      throw invalid("A message role is unsupported.");
    const content = textAndImages(m.content);
    if (m.role === "user" && Array.isArray(m.content)) {
      for (const t of m.content.filter((x) => x.type === "tool_result"))
        messages.push({
          role: "tool",
          id: t.tool_use_id,
          content: textAndImages(t.content),
          isError: t.is_error === true,
        });
      if (!content.length) continue;
    }
    const toolCalls = [
      ...(m.tool_calls ?? []).map((t) => {
        let args;
        try {
          args = JSON.parse(t.function?.arguments || "{}");
        } catch {
          throw invalid("Invalid historical tool arguments.");
        }
        return { id: t.id, name: t.function?.name, args };
      }),
      ...blocks(m.content)
        .filter((t) => t.type === "tool_use")
        .map((t) => ({ id: t.id, name: t.name, args: t.input ?? {} })),
    ];
    const stableContent =
      m.role === "assistant" && content.every((x) => x.type === "text")
        ? content.length
          ? [textBlock(content.map((x) => x.text).join(""))]
          : []
        : content;
    messages.push({
      role: m.role,
      content: stableContent,
      ...(toolCalls.length && { calls: toolCalls }),
    });
  }
  return { system: system.filter(Boolean).join("\n\n"), messages };
}

export function parseRequest(url, raw) {
  let body;
  try {
    body = JSON.parse(
      typeof raw === "string" ? raw : new TextDecoder().decode(raw),
    );
  } catch {
    throw invalid("Request body must be JSON.");
  }
  if (
    !body ||
    typeof body.model !== "string" ||
    !/^[\w.:/-]{1,128}$/.test(body.model) ||
    !Array.isArray(body.messages)
  ) {
    throw invalid("A valid model and a message list are required.");
  }
  if (
    body.n > 1 ||
    body.response_format ||
    body.output_config?.format ||
    body.parallel_tool_calls === false
  ) {
    throw invalid(
      "This request requires a model control the native bridge has not verified.",
    );
  }
  if (
    body.messages.some((message) => !message || typeof message !== "object") ||
    (body.tools != null && !Array.isArray(body.tools))
  ) {
    throw invalid("Messages and tools must use valid objects and arrays.");
  }
  const wire = /\/messages\/?(?:\?|$)/.test(url) ? "messages" : "chat";
  const { messages, system } = normalizeMessages(body);
  if (!messages.length) throw invalid("A prompt is required.");
  const choice = body.tool_choice;
  const none = choice === "none" || choice?.type === "none";
  const named =
    choice?.function?.name ??
    (choice?.type === "tool" ? choice.name : undefined);
  const tools = none
    ? []
    : (body.tools ?? [])
        .map((tool) => {
          if (!tool || typeof tool !== "object")
            throw invalid("A tool definition must be an object.");
          const f = tool.function ?? tool;
          if (typeof f.name !== "string" || !names.test(f.name))
            throw invalid("A tool name is incompatible with the official CLI.");
          const schema = f.parameters ??
            f.input_schema ?? { type: "object", properties: {} };
          if (
            typeof schema !== "object" ||
            Array.isArray(schema) ||
            schema.type !== "object"
          )
            throw invalid("A tool schema must describe an object.");
          return {
            name: f.name,
            description: String(f.description ?? ""),
            schema,
          };
        })
        .filter((t) => !named || t.name === named);
  if (new Set(tools.map((t) => t.name)).size !== tools.length)
    throw invalid("Duplicate tool names.");
  if (named && !tools.length) throw invalid("The selected tool is missing.");
  if (choice === "required" || choice?.type === "any" || named)
    throw invalid("Forced tool choice is pending native parity verification.");
  const rawEffort =
    body.reasoning_effort ??
    body.output_config?.effort ??
    body.reasoning?.effort ??
    "";
  const thinkingOff =
    body.thinking?.type === "disabled" ||
    body.enable_thinking === false ||
    rawEffort === "off";
  const effort = thinkingOff
    ? "none"
    : rawEffort === "auto" || rawEffort === "default"
      ? ""
      : rawEffort;
  if (
    effort &&
    (typeof effort !== "string" || !/^[a-z0-9_-]{1,24}$/i.test(effort))
  ) {
    throw invalid(
      "This reasoning setting is unsupported by the native bridge.",
    );
  }
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (
    maxTokens !== undefined &&
    (!Number.isSafeInteger(maxTokens) || maxTokens < 1)
  )
    throw invalid("Invalid maximum output token limit.");
  // The caller can insert user context around the results of the current round.
  const latestRound = messages.slice(
    messages.findLastIndex((message) => message.role === "assistant") + 1,
  );
  const results = latestRound.filter((message) => message.role === "tool");
  const resultContext = results.length
    ? latestRound
        .filter((message) => message.role === "user")
        .flatMap((message) => message.content)
    : [];
  return {
    wire,
    model: body.model,
    stream: body.stream === true,
    streamUsage: body.stream_options?.include_usage === true,
    messages,
    system,
    tools,
    effort,
    results,
    resultContext,
    maxTokens,
  };
}

function sanitizeUsage(u) {
  if (
    !u ||
    !Number.isFinite(u.input_tokens) ||
    !Number.isFinite(u.output_tokens)
  )
    return undefined;
  return {
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    cache_read_input_tokens: Number(u.cache_read_input_tokens) || 0,
    cache_creation_input_tokens: Number(u.cache_creation_input_tokens) || 0,
  };
}

export function packResponse(req, onCancel) {
  const isMessages = req.wire === "messages";
  const id =
    (isMessages ? "msg_" : "chatcmpl_") + randomUUID().replace(/-/g, "");
  const created = Math.floor(Date.now() / 1000);
  const all = [];
  const tools = [];
  let kind = null,
    index = -1,
    text = "",
    thinking = "",
    usage,
    done = false,
    started = false,
    controller,
    resolve;
  const writer = new ReadableStream({
    start(c) {
      controller = c;
    },
    cancel() {
      if (!done) onCancel();
    },
  });
  const response = req.stream
    ? new Response(writer, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        },
      })
    : new Promise((r) => (resolve = r));

  function emit(event, payload) {
    if (!req.stream || done) return;
    try {
      controller.enqueue(
        new TextEncoder().encode(
          (isMessages ? "event: " + event + "\n" : "") +
            "data: " +
            JSON.stringify(payload) +
            "\n\n",
        ),
      );
    } catch {}
  }
  function chat(delta, finish = null, count) {
    emit("", {
      id,
      object: "chat.completion.chunk",
      created,
      model: req.model,
      choices: count ? [] : [{ index: 0, delta, finish_reason: finish }],
      ...(count && { usage: count }),
    });
  }
  function closeBlock() {
    if (kind === null) return;
    if (isMessages)
      emit("content_block_stop", { type: "content_block_stop", index });
    kind = null;
  }
  function open(type, initial) {
    if (kind === type) return;
    closeBlock();
    kind = type;
    index++;
    all.push(initial);
    if (isMessages)
      emit("content_block_start", {
        type: "content_block_start",
        index,
        content_block: initial,
      });
  }
  function start() {
    if (started) return;
    started = true;
    if (isMessages)
      emit("message_start", {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          model: req.model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
    else chat({ role: "assistant" });
  }
  const legacyUsage = () => {
    if (!usage) return undefined;
    const prompt =
      usage.input_tokens +
      usage.cache_read_input_tokens +
      usage.cache_creation_input_tokens;
    return {
      prompt_tokens: prompt,
      completion_tokens: usage.output_tokens,
      total_tokens: prompt + usage.output_tokens,
      prompt_tokens_details: { cached_tokens: usage.cache_read_input_tokens },
    };
  };
  function close(out) {
    if (done) return;
    done = true;
    if (req.stream) {
      try {
        controller.close();
      } catch {}
    } else {
      try {
        controller.close();
      } catch {}
      resolve(out);
    }
  }
  return {
    response,
    get text() {
      return text;
    },
    comment(value) {
      if (req.stream && !done)
        controller.enqueue(new TextEncoder().encode(`: ${value}\n\n`));
    },
    delta(lane, part) {
      if (typeof part !== "string" || !part) return;
      start();
      open(
        lane,
        lane === "text" ? textBlock("") : { type: "thinking", thinking: "" },
      );
      if (lane === "text") {
        text += part;
        all[index] = { type: "text", text: all[index].text + part };
      } else {
        thinking += part;
        all[index] = { type: "thinking", thinking: all[index].thinking + part };
      }
      if (isMessages)
        emit("content_block_delta", {
          type: "content_block_delta",
          index,
          delta:
            lane === "text"
              ? { type: "text_delta", text: part }
              : { type: "thinking_delta", thinking: part },
        });
      else
        chat(lane === "text" ? { content: part } : { reasoning_content: part });
    },
    tool(call) {
      start();
      closeBlock();
      const func = { name: call.name, arguments: JSON.stringify(call.args) };
      tools.push({ id: call.id, type: "function", function: func });
      open("tool_use", {
        type: "tool_use",
        id: call.id,
        name: call.name,
        input: {},
      });
      all[index] = { ...all[index], input: call.args };
      if (isMessages)
        emit("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: func.arguments },
        });
      else chat({ tool_calls: [{ index: tools.length - 1, ...tools.at(-1) }] });
      closeBlock();
    },
    assistant() {
      return {
        role: "assistant",
        content: text ? [textBlock(text)] : [],
        ...(tools.length && {
          calls: tools.map((t) => ({
            id: t.id,
            name: t.function.name,
            args: JSON.parse(t.function.arguments),
          })),
        }),
      };
    },
    signature(signature) {
      if (
        !isMessages ||
        kind !== "thinking" ||
        typeof signature !== "string" ||
        !signature
      )
        return;
      all[index] = { ...all[index], signature };
      emit("content_block_delta", {
        type: "content_block_delta",
        index,
        delta: { type: "signature_delta", signature },
      });
    },
    usage(value) {
      usage = sanitizeUsage(value);
    },
    finish(reason) {
      start();
      closeBlock();
      const stopReason =
        reason === "tool_calls"
          ? "tool_use"
          : reason === "length"
            ? "max_tokens"
            : "end_turn";
      if (isMessages) {
        emit("message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          ...(usage && { usage }),
        });
        emit("message_stop", { type: "message_stop" });
      } else {
        chat({}, reason);
        if (req.streamUsage && usage) chat({}, null, legacyUsage());
        if (req.stream) {
          try {
            controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          } catch {}
        }
      }
      if (req.stream) return close();
      const result = isMessages
        ? {
            id,
            type: "message",
            role: "assistant",
            model: req.model,
            content: all,
            stop_reason: stopReason,
            ...(usage && { usage }),
          }
        : {
            id,
            object: "chat.completion",
            created,
            model: req.model,
            choices: [
              {
                index: 0,
                finish_reason: reason,
                message: {
                  role: "assistant",
                  content: text || null,
                  ...(thinking && { reasoning_content: thinking }),
                  ...(tools.length && { tool_calls: tools }),
                },
              },
            ],
            ...(usage && { usage: legacyUsage() }),
          };
      close(Response.json(result));
    },
    error(error) {
      const err = publicError(error);
      if (req.stream) {
        closeBlock();
        emit("error", { type: "error", error: err });
        close();
      } else
        close(
          Response.json(
            { type: "error", error: err },
            { status: error.status },
          ),
        );
    },
  };
}
