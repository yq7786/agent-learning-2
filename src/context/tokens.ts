import {
  asSchema,
  type ModelMessage,
  type ToolResultPart,
  type ToolSet,
} from "ai";

/** Role markers, ids and other framing the message text doesn't account for. */
const MESSAGE_OVERHEAD = 4;
const FILE_TOKENS = 1_500;

/**
 * Rough upper bound with no tokenizer: ~4 ASCII chars per token, and 1 token
 * per other char (CJK costs 0.6–1.5 depending on the tokenizer). Overshooting
 * only compacts a little early; undershooting overflows the window.
 *
 * charCodeAt(i) 返回这个字符的 Unicode 码点。ASCII 正好是 0 到 127，
 * 所以小于 128 就是英文字母、数字、空格、标点和换行这类字符。
 * 中文、日文、emoji 都远大于 128，例如「中」是 20013
 */
export function estimateTextTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 4) + (text.length - ascii);
}

export function toolOutputText(output: ToolResultPart["output"]): string {
  switch (output.type) {
    case "text":
    case "error-text":
      // 直接取出文字
      return output.value;
    case "json":
    case "error-json":
      /*
      是把对象、数组等数据转换成文字
      输入：
      {
        type: "json",
        value: { count: 3 }
      }
      输出的字符串内容：
      {"count":3}
    */
      return JSON.stringify(output.value);
    case "execution-denied":
      return `[execution denied${output.reason ? `: ${output.reason}` : ""}]`;
    case "content":
      return output.value
        .map((p) => (p.type === "text" ? p.text : `[${p.type}]`))
        .join("\n");
  }
}

export function estimateMessageTokens(message: ModelMessage): number {
  if (typeof message.content === "string")
    return MESSAGE_OVERHEAD + estimateTextTokens(message.content);
  let tokens = MESSAGE_OVERHEAD;
  for (const part of message.content) {
    switch (part.type) {
      case "text":
      case "reasoning":
        tokens += estimateTextTokens(part.text);
        break;
      case "tool-call":
        tokens += estimateTextTokens(
          part.toolName + JSON.stringify(part.input)
        );
        break;
      case "tool-result":
        tokens += estimateTextTokens(toolOutputText(part.output));
        break;
      case "image":
      case "file":
        tokens += FILE_TOKENS;
        break;
      default:
        tokens += estimateTextTokens(JSON.stringify(part));
    }
  }
  return tokens;
}

export function estimateMessagesTokens(messages: ModelMessage[]): number {
  let tokens = 0;
  for (const m of messages) tokens += estimateMessageTokens(m);
  return tokens;
}

/** Tool names, descriptions and input schemas are sent with every request too. */
export function estimateToolTokens(tools: ToolSet): number {
  let tokens = 0;
  for (const [name, t] of Object.entries(tools)) {
    const schema = t.inputSchema ? asSchema(t.inputSchema).jsonSchema : {};
    tokens += estimateTextTokens(
      name + (t.description ?? "") + JSON.stringify(schema)
    );
  }
  return tokens;
}
