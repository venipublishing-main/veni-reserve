// Timings belong to one request. Only fixed metric names and an opaque ID leave the Worker.
export class WorkspaceTiming {
  private readonly start = performance.now();
  readonly correlation = crypto.randomUUID();
  private readonly elapsed = { account: 0, context: 0, rpc: 0 };
  private calls = 0;

  async measure<T>(
    stage: keyof typeof this.elapsed,
    operation: () => Promise<T>,
  ): Promise<T> {
    const start = performance.now();
    if (stage === "rpc") this.calls++;
    try {
      return await operation();
    } finally {
      this.elapsed[stage] += performance.now() - start;
    }
  }

  finish(response: Response) {
    const headers = new Headers(response.headers);
    const timings = Object.entries({
      ...this.elapsed,
      worker: performance.now() - this.start,
    }).map(([name, ms]) => name + ";dur=" + ms.toFixed(1));
    headers.set("Server-Timing", timings.join(", "));
    headers.set("X-Reserve-Request", this.correlation);
    headers.set("X-Reserve-RPC-Count", String(this.calls));
    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }
}
