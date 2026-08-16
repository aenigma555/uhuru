export class UpstreamError extends Error {
  constructor(
    public status: number,
    public body: string,
    public providerId: string,
  ) {
    super(`upstream ${providerId} responded ${status}: ${body.slice(0, 300)}`);
    this.name = "UpstreamError";
  }

  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}
