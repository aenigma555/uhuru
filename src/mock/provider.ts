import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockProviderOptions {
  name: string;
  modelId: string;
  maxOk?: number;
  respondWithTool?: boolean;
  toolCalls?: Array<{ name: string; arguments: string }>;
}

export interface MockHandle {
  server: Server;
  url: string;
  okCount: () => number;
  close: () => Promise<void>;
}

export function createMockProvider(opts: MockProviderOptions): Promise<MockHandle> {
  let ok = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: opts.modelId, object: "model", owned_by: opts.name }],
        }),
      );
      return;
    }

    if (url.pathname === "/v1/chat/completions") {
      let body = "";
      for await (const chunk of req) body += chunk;
      let payload: { stream?: boolean; messages?: Array<{ role?: string }> } = {};
      try {
        payload = JSON.parse(body);
      } catch {
        void 0;
      }

      if (opts.maxOk !== undefined && ok >= opts.maxOk) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `mock ${opts.name} rate limited` } }));
        return;
      }
      ok++;
      const id = `chatcmpl-mock-${ok}`;
      const created = Math.floor(Date.now() / 1000);

      const calls = opts.toolCalls ??
        (opts.respondWithTool
          ? [{ name: "spawn_subagent", arguments: JSON.stringify({ task: `subtask from ${opts.name}` }) }]
          : undefined);
      const wantsTool = Boolean(
        calls?.length &&
          !(payload.messages as Array<{ role?: string }> | undefined)?.some((m) => m.role === "tool"),
      );

      if (wantsTool) {
        const toolChunk = (finish: boolean): string =>
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model: opts.modelId,
            choices: [
              {
                index: 0,
                delta: finish
                  ? {}
                  : {
                      tool_calls: (calls ?? []).map((c, i) => ({
                        index: i,
                        id: `call_sub_${ok}_${i}`,
                        type: "function",
                        function: { name: c.name, arguments: c.arguments },
                      })),
                    },
                finish_reason: finish ? "tool_calls" : null,
              },
            ],
          })}\n\n`;
        if (payload.stream) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          res.write(toolChunk(false));
          res.write(toolChunk(true));
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            created,
            model: opts.modelId,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: (calls ?? []).map((c, i) => ({
                    id: `call_sub_${ok}_${i}`,
                    type: "function",
                    function: { name: c.name, arguments: c.arguments },
                  })),
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        );
        return;
      }

      if (payload.stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const text = `reply from ${opts.name} (#${ok})`;
        let i = 0;
        const timer = setInterval(() => {
          if (i >= text.length) {
            clearInterval(timer);
            res.write(`data: {"id":"${id}","object":"chat.completion.chunk","created":${created},"model":"${opts.modelId}","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          const chunk = text.slice(i, i + 3);
          i += 3;
          res.write(`data: {"id":"${id}","object":"chat.completion.chunk","created":${created},"model":"${opts.modelId}","choices":[{"index":0,"delta":{"content":"${chunk}"},"finish_reason":null}]}\n\n`);
        }, 10);
        res.on("close", () => clearInterval(timer));
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id,
          object: "chat.completion",
          created,
          model: opts.modelId,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `reply from ${opts.name} (#${ok})` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}/v1`,
        okCount: () => ok,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}