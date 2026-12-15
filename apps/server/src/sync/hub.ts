// Live hints for connected nodes (plan 5.2, `WS /sync/ws` and the SSE fallback): one frame per
// change of the log, one per epoch change. Payloads are never pushed; the pull is the truth.

export type SyncFrame =
  | { type: "seq"; epoch: string; seq_high: number }
  | { type: "epoch"; epoch: string };

/** `null` tells a subscriber the server is closing the feed (shutdown, restore). */
export type Subscriber = (frame: SyncFrame | null) => void;

export class SyncHub {
  private readonly subscribers = new Set<Subscriber>();

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  get size(): number {
    return this.subscribers.size;
  }

  broadcast(frame: SyncFrame | null): void {
    for (const fn of [...this.subscribers]) {
      try {
        fn(frame);
      } catch {
        this.subscribers.delete(fn);
      }
    }
  }

  /** Ends every feed; subscribers unsubscribe themselves on `null`. */
  closeAll(): void {
    this.broadcast(null);
    this.subscribers.clear();
  }
}
