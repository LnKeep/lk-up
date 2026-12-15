// Contracts §132: two timings that must agree. Bun.serve closes a connection that has had no byte in
// either direction for `idleTimeout` seconds, and its default is 10 s (it logs "request timed out
// after 10 seconds" and resets the socket). An SSE stream that is quiet between its keep-alive
// comments is such a connection: with the default it was cut every 10 s, because the comment only
// comes every 25 s. The idle timeout has to be longer than the keep-alive, with room for a late one.
// No dependencies, so a test on Node can import it.

/** How often an idle `/sync/sse` stream gets a `: keep-alive` comment (`routes.ts`). */
export const SSE_KEEP_ALIVE_MS = 25_000;

/** `idleTimeout` of `Bun.serve` (`serve.ts`), in seconds: more than twice the keep-alive; Bun allows 255 at most. */
export const SERVER_IDLE_TIMEOUT_S = 60;
