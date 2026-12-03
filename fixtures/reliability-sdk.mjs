import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createNativeBridge } from "../src/native.mjs";
export const fixtureAuth = { type: "oauth", uid: "reliability-account" };
export const fixtureTool = {
  type: "function",
  function: {
    name: "read_marker",
    description: "Read a harmless marker",
    parameters: { type: "object", properties: {} },
  },
};
export function reliabilityFixture(
  run,
  { stateDir = null, trace = () => {}, transcripts = new Map() } = {},
) {
  const inputs = [],
    launches = [];
  const sdk = {
    qodercliAuth: () => ({}),
    getSessionInfo: async (id) =>
      transcripts.has(id) ? { sessionId: id } : undefined,
    getSessionMessages: async (id) => transcripts.get(id) ?? [],
    createSdkMcpServer() {
      const handlers = new Map();
      return {
        type: "sdk",
        instance: {
          server: {
            handlers,
            registerCapabilities() {},
            setRequestHandler(k, v) {
              handlers.set(k, v);
            },
          },
        },
      };
    },
    query({ prompt, options }) {
      const nativeId = options.resume ?? options.sessionId;
      let model = options.model;
      launches.push({ nativeId, resume: options.resume, options });
      const handlers = options.mcpServers.client?.instance.server.handlers;
      return {
        accountInfo: async () => ({ userId: fixtureAuth.uid }),
        getAvailableModels: async () =>
          ["qmodel_latest", "qfmodel"].map((value) => ({
            value,
            isEnabled: true,
          })),
        setModel: async (value) => {
          model = value;
        },
        close: async () => {},
        interrupt: async () => {},
        async *[Symbol.asyncIterator]() {
          if (nativeId)
            yield { type: "system", subtype: "init", session_id: nativeId };
          for await (const message of prompt) {
            const effectiveModel =
              options.resolveModel?.({ purpose: "main" })?.model ?? model;
            inputs.push({ message, model: effectiveModel, nativeId });
            const saved = transcripts.get(nativeId) ?? [];
            saved.push(message);
            if (nativeId) transcripts.set(nativeId, saved);
            for await (const event of run({
              message,
              model: effectiveModel,
              nativeId,
              options,
              call: (params) =>
                handlers.get(CallToolRequestSchema)(
                  { params },
                  { signal: options.abortController.signal },
                ),
              list: () => handlers.get(ListToolsRequestSchema)(),
              record: (m) => saved.push(m),
            })) {
              yield { ...event, ...(nativeId && { session_id: nativeId }) };
            }
          }
        },
      };
    },
  };
  const bridge = createNativeBridge({
    sdk,
    stateDir,
    trace,
    cli: () => "fixture-cli",
  });
  const ask = (
    messages,
    {
      scope = "reliability-chat",
      model = "qmodel_latest",
      tools = [fixtureTool],
      headers = {},
      auth = fixtureAuth,
      ...extra
    } = {},
  ) =>
    bridge(
      "https://example.invalid/v1/chat/completions",
      {
        headers: new Headers({ "x-magpie-qoder-session": scope, ...headers }),
        body: JSON.stringify({ model, messages, tools, ...extra }),
      },
      auth,
    );
  return { bridge, ask, inputs, launches, transcripts };
}
