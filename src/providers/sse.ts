export async function* parseSSEData(up: Response): AsyncGenerator<string> {
  const reader = up.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const flushLines = function* (text: string): Generator<string> {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload && payload !== "[DONE]") yield payload;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const event = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      yield* flushLines(event);
    }
  }
  if (buffer.trim()) yield* flushLines(buffer);
}