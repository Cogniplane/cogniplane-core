import type { FastifyReply } from "fastify";

/**
 * Aborts when the caller closes the request before the server answered, for
 * example when a browser cancels a fetch or the runtime closes its MCP client.
 * Fastify's `request.signal` cannot tell this: with a real socket (Node 26,
 * Fastify 5) it is already aborted when the handler has read the POST body.
 */
export function callerClosedSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  const abortIfUnfinished = () => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  reply.raw.once("close", abortIfUnfinished);
  // The caller can close while an earlier step of the handler is still waiting.
  if (reply.raw.destroyed) abortIfUnfinished();
  return controller.signal;
}
