import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export const relayName = "client";

export function createCallerServers(sdk, tools, call) {
  if (!tools.length) return {};
  const config = sdk.createSdkMcpServer({ name: relayName });
  const server = config.instance.server;
  server.registerCapabilities({ tools: {} });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.schema,
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }, extra) =>
    call(params, extra.signal),
  );
  return {
    [relayName]: {
      ...config,
      tools: tools.map(({ name }) => ({ name, alwaysLoad: true })),
    },
  };
}
