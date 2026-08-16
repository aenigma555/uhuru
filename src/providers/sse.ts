export async function* parseSSEData(up: Response): AsyncGenerator<string> {
  const reader = up.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;

  const flushLines = function* (text: string): Generator<string> {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      if (payload === "[DONE]") {
        finished = true;
        return;
      }
      yield payload;
    }
  };

  while (!finished) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep: number;
    while (!finished && (sep = buffer.indexOf("\n\n")) !== -1) {
      const event = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      yield* flushLines(event);
    }
  }

  if (!finished && buffer.trim()) {
    yield* flushLines(buffer);
  }

  try {
    await reader.cancel();
  } catch {
    void 0;
  }
}