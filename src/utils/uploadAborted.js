// The caller closed the connection before the whole file arrived.
class UploadAbortedError extends Error {
  constructor() {
    super("The connection closed before the upload finished");
    this.code = "UPLOAD_ABORTED";
    // 499 is nginx's status for "the client closed the request". Nobody receives
    // it; it keeps these requests out of the 5xx numbers.
    this.statusCode = 499;
  }
}

/**
 * Call `onAbort(error)` when `source` closes before its end.
 *
 * @fastify/multipart destroys the file stream WITHOUT an error when the
 * connection closes. The stream then emits `close` only, never `error` or `end`,
 * and `pipe` does not pass `close` on. Code that waits for the other two events
 * waits forever: no reply, no log line, and a temp file that is never deleted.
 */
function onAborted(source, onAbort) {
  const onClose = () => {
    if (!source.readableEnded && !source.errored) onAbort(new UploadAbortedError());
  };
  source.once("close", onClose);
  // Already closed before we were called: the event will not come again.
  if (source.closed) queueMicrotask(onClose);
  return () => source.removeListener("close", onClose);
}

/** True for an error that only means "the caller went away". */
function isAbort(err, request) {
  if (err?.code === "UPLOAD_ABORTED") return true;
  // toBuffer() reports the same situation with Node's own error.
  return request?.raw?.aborted === true && err?.code === "ERR_STREAM_PREMATURE_CLOSE";
}

module.exports = { UploadAbortedError, onAborted, isAbort };
