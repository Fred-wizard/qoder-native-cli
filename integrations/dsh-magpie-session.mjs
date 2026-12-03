export const name = "magpie-session-identity";

export function apply(ctx) {
  ctx.on("llm-pi-ai/request-headers", (request, headers, next) => {
    let url;
    try { url = new URL(request.baseURL); } catch { return next(); }
    if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
        url.port === "3425" && typeof request.sessionId === "string" &&
        request.sessionId.length > 0 && request.sessionId.length <= 256 &&
        !/[\r\n]/.test(request.sessionId)) {
      // Summarization is a separate query, never the owner of a pending tool round.
      const scope = request.purpose === "compaction"
        ? `dsh-compaction:${request.sessionId}` : request.sessionId;
      headers.set("x-deepseek-harness-session-id", scope);
    }
    return next();
  });
}
