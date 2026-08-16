import React from "react";
import { Box, Text } from "ink";

type InlineNode =
  | { type: "text"; value: string }
  | { type: "bold"; value: string }
  | { type: "italic"; value: string }
  | { type: "code"; value: string }
  | { type: "link"; text: string; url: string };

const INLINE_RE = /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`\n]+`|\[[^\]]*\]\([^)]*\))/g;

function parseInline(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) nodes.push({ type: "text", value: text.slice(last, idx) });
    const token = m[1];
    if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push({ type: "bold", value: token.slice(2, -2) });
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push({ type: "italic", value: token.slice(1, -1) });
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push({ type: "code", value: token.slice(1, -1) });
    } else {
      const link = token.match(/^\[([^\]]*)\]\(([^)]*)\)$/);
      if (link) nodes.push({ type: "link", text: link[1], url: link[2] });
      else nodes.push({ type: "text", value: token });
    }
    last = idx + token.length;
  }
  if (last < text.length) nodes.push({ type: "text", value: text.slice(last) });
  return nodes;
}

function InlineText({ text }: { text: string }): React.ReactElement {
  return (
    <Text>
      {parseInline(text).map((n, i) => {
        switch (n.type) {
          case "bold":
            return <Text key={i} bold>{n.value}</Text>;
          case "italic":
            return <Text key={i} italic>{n.value}</Text>;
          case "code":
            return <Text key={i} color="cyan">{n.value}</Text>;
          case "link":
            return <Text key={i} color="blue" underline>{n.text}</Text>;
          default:
            return <Text key={i}>{n.value}</Text>;
        }
      })}
    </Text>
  );
}

type Block =
  | { type: "code"; lang: string; lines: string[] }
  | { type: "heading"; level: number; text: string }
  | { type: "quote"; lines: string[] }
  | { type: "list"; items: string[] }
  | { type: "hr" }
  | { type: "para"; lines: string[] };

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.split("\n");
  let para: string[] = [];
  let code: { lang: string; lines: string[] } | null = null;
  let quote: string[] | null = null;
  let list: string[] | null = null;

  const flushPara = (): void => {
    if (para.length) {
      blocks.push({ type: "para", lines: para });
      para = [];
    }
  };

  for (const line of lines) {
    if (code) {
      if (line.trim().startsWith("```")) {
        blocks.push({ type: "code", ...code });
        code = null;
      } else {
        code.lines.push(line);
      }
      continue;
    }
    const fence = line.match(/^\s*```(\w*)/);
    if (fence) {
      flushPara();
      quote = null;
      list = null;
      code = { lang: fence[1], lines: [] };
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      flushPara();
      quote = null;
      list = null;
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      continue;
    }
    if (/^\s*(?:---|\*\*\*)\s*$/.test(line)) {
      flushPara();
      quote = null;
      list = null;
      blocks.push({ type: "hr" });
      continue;
    }
    const q = line.match(/^\s*>\s?(.*)$/);
    if (q) {
      flushPara();
      list = null;
      quote = quote ?? [];
      quote.push(q[1]);
      continue;
    }
    if (quote) {
      blocks.push({ type: "quote", lines: quote });
      quote = null;
    }
    const li = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
    if (li) {
      flushPara();
      quote = null;
      list = list ?? [];
      list.push(li[1]);
      continue;
    }
    if (list) {
      blocks.push({ type: "list", items: list });
      list = null;
    }
    if (line.trim() === "") {
      flushPara();
      continue;
    }
    para.push(line);
  }
  flushPara();
  if (code) blocks.push({ type: "code", ...code });
  if (quote) blocks.push({ type: "quote", lines: quote });
  if (list) blocks.push({ type: "list", items: list });
  return blocks;
}

export function Markdown({ text }: { text: string }): React.ReactElement {
  const blocks = parseBlocks(text);
  return (
    <Box flexDirection="column">
      {blocks.map((b, i) => {
        switch (b.type) {
          case "heading":
            return (
              <Text key={i} bold={b.level <= 2} color={b.level === 1 ? "cyan" : "white"}>
                <InlineText text={b.text} />
              </Text>
            );
          case "para":
            return (
              <Text key={i} wrap="wrap">
                <InlineText text={b.lines.join(" ")} />
              </Text>
            );
          case "quote":
            return (
              <Box key={i}>
                <Text color="gray">│ </Text>
                <Box flexDirection="column">
                  {b.lines.map((l, j) => (
                    <Text key={j} color="gray" wrap="wrap">
                      {l}
                    </Text>
                  ))}
                </Box>
              </Box>
            );
          case "list":
            return (
              <Box key={i} flexDirection="column">
                {b.items.map((item, j) => (
                  <Text key={j} wrap="wrap">
                    {"• "}
                    <InlineText text={item} />
                  </Text>
                ))}
              </Box>
            );
          case "hr":
            return <Text key={i} color="gray" dimColor>─ · ─ · ─ · ─</Text>;
          case "code":
            return (
              <Box key={i} flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
                {b.lang ? (
                  <Text color="cyan" dimColor>
                    {b.lang}
                  </Text>
                ) : null}
                {b.lines.map((l, j) => (
                  <Text key={j} color="cyan" wrap="wrap">
                    {l.length ? l : " "}
                  </Text>
                ))}
              </Box>
            );
          default:
            return null;
        }
      })}
    </Box>
  );
}