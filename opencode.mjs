import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createNativeBridge } from "./src/native.mjs";
import { BridgeError, publicError } from "./src/errors.mjs";

const require = createRequire(import.meta.url);
const originalPath = require.resolve("@magpie-community/opencode-qoder-auth");
const { QoderAuthPlugin } = await import(
  pathToFileURL(join(dirname(originalPath), "index.mjs"))
);

export default async function QoderNativePlugin(context) {
  const base = await QoderAuthPlugin(context);
  const native = createNativeBridge();
  return {
    ...base,
    auth: {
      ...base.auth,
      async loader(getAuth, ...args) {
        const existing = await base.auth.loader(getAuth, ...args);
        return {
          ...existing,
          async fetch(input, init = {}) {
            try {
              const request = input instanceof Request ? input : null;
              const url = request?.url ?? String(input);
              if (
                !/\/(chat\/completions|messages)\/?$/.test(
                  new URL(url).pathname,
                )
              ) {
                if (existing.fetch) return existing.fetch(input, init);
                throw new BridgeError(
                  404,
                  "unsupported_endpoint",
                  "Qoder generation accepts Chat Completions or Messages.",
                );
              }
              const headers = new Headers(request?.headers);
              new Headers(init.headers).forEach((value, key) =>
                headers.set(key, value),
              );
              return await native(
                url,
                {
                  headers,
                  body: init.body ?? (await request?.clone().text()),
                  signal: init.signal ?? request?.signal,
                },
                await getAuth(),
              );
            } catch (error) {
              const safe =
                error instanceof BridgeError
                  ? error
                  : new BridgeError(
                      502,
                      "qoder_bridge_failed",
                      "Could not prepare the Qoder SDK request.",
                    );
              return Response.json(
                { type: "error", error: publicError(safe) },
                { status: safe.status },
              );
            }
          },
        };
      },
    },
  };
}
