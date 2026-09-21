/** Tracks fire-and-forget promises (webhook processing after the 200 response). */
export class PendingWork {
  private readonly pending = new Set<Promise<unknown>>();

  track<T>(p: Promise<T>): void {
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p)).catch(() => undefined);
  }

  get size(): number {
    return this.pending.size;
  }

  /** Wait for all tracked work (or the timeout). Returns false on timeout. */
  async drain(timeoutMs = 30_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.pending.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise((r) => setTimeout(r, remaining).unref()),
      ]);
    }
    return true;
  }
}
