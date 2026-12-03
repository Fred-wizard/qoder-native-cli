export class BridgeError extends Error {
  constructor(status, code, message, type = "qoder_bridge_error") {
    super(message);
    Object.assign(this, { status, code, type });
  }
}

export function publicError(error) {
  return { type: error.type, code: error.code, message: error.message,
    ...(error.queue && { queue: error.queue }),
    ...(error.recovery && { recovery: error.recovery }),
    ...(error.previousErrorCode && { previousErrorCode: error.previousErrorCode }) };
}

export function resultError(result) {
  const code = String(result.error_code ?? "");
  const status = /^[45]\d\d$/.test(code) ? Number(code) : 502;
  const message =
    typeof result.error_message === "string" && result.error_message.trim()
      ? result.error_message.slice(0, 2000)
      : "Qoder CLI reported an unsuccessful result.";
  return new BridgeError(
    status,
    /^[\w-]{1,64}$/.test(code) ? code : result.subtype,
    message,
    result.subtype,
  );
}
