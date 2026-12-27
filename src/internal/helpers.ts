import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { hostname, userInfo } from "node:os";

import {
  MODEL_USAGE_ATTRIBUTES,
  type OtlpKeyValue,
  attrString,
  buildRawModelUsageAttributes,
  canonicalModelProvider,
} from "./shipper";

type TextBlock = { type: "text"; text: string };
type ImageBlock = { type: "image"; mimeType: string; data: string };
type AssistantBlock = TextBlock | { type: "thinking"; thinking: string; redacted?: boolean } |
  { type: "toolCall"; id: string; name: string; arguments: unknown };
type ObservedModelMessage =
  | { role: "system"; content: string | readonly TextBlock[]; sections?: unknown }
  | { role: "user"; content: string | readonly (TextBlock | ImageBlock)[] }
  | { role: "toolResult"; content: readonly (TextBlock | ImageBlock)[]; toolCallId: string; toolName: string; isError: boolean }
  | { role: "assistant"; content: readonly AssistantBlock[]; provider: string; model: string;
      usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
      stopReason?: string; errorMessage?: string };
export type ObservedAgentMessage = ObservedModelMessage | {
  role: Exclude<AgentMessage["role"], "assistant" | "user">;
};

/**
 * Extract text content from a user message.
 * Only extracts user-role messages with no role prefix.
 */
export function extractUserText(message: ObservedAgentMessage): string | undefined {
  if (!("role" in message) || message.role !== "user") return undefined;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const textParts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    }
  }
  return textParts.length > 0 ? textParts.join("\n") : undefined;
}

/**
 * Extract the model name from an assistant message.
 */
export function extractModelName(message: ObservedAgentMessage): string | undefined {
  if (!("role" in message) || message.role !== "assistant") return undefined;
  const provider = "provider" in message ? message.provider : undefined;
  const model = typeof message.model === "string" ? message.model : undefined;
  if (provider && model) return `${provider}/${model}`;
  return model;
}

/**
 * Extract token usage from an assistant message.
 * Pi Usage exposes input/output/cacheRead/cacheWrite (no reasoning field).
 */
export function extractTokenUsage(
  message: ObservedAgentMessage,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
  if (!("role" in message) || message.role !== "assistant") return undefined;
  const usage = message.usage;
  if (!usage || typeof usage.input !== "number" || typeof usage.output !== "number") {
    return undefined;
  }
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: typeof usage.cacheRead === "number" ? usage.cacheRead : 0,
    cacheWrite: typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0,
  };
}

/**
 * Raw usage facts for an LLM span. Pi Usage.input is already exclusive of
 * cacheRead/cacheWrite across providers, so provenance lets Raindrop apply Pi's
 * source contract instead of the underlying provider's counter semantics.
 */
export function modelSpendSpanAttributes(input: {
  provider?: string;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}): OtlpKeyValue[] {
  const providerAttr = input.provider
    ? attrString("gen_ai.provider.name", canonicalModelProvider(input.provider))
    : undefined;
  const usageAttrs = input.usage
    ? buildRawModelUsageAttributes({
        inputTokens: input.usage.input,
        outputTokens: input.usage.output,
        cacheReadInputTokens: input.usage.cacheRead,
        cacheWriteInputTokens: input.usage.cacheWrite,
      })
    : [];
  return [
    providerAttr,
    attrString(MODEL_USAGE_ATTRIBUTES.usageSource, "pi-agent"),
    ...usageAttrs,
  ].filter((attribute): attribute is OtlpKeyValue => attribute !== undefined);
}

/**
 * Extract text content from an assistant message's content blocks.
 */
export function extractAssistantText(message: ObservedAgentMessage): string | undefined {
  if (!("role" in message) || message.role !== "assistant") return undefined;
  if (!Array.isArray(message.content)) return undefined;
  const textParts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    }
  }
  return textParts.length > 0 ? textParts.join("\n") : undefined;
}

/**
 * Extract tool call IDs from an assistant message's content blocks.
 * Used to map tool calls to the LLM span that requested them.
 */
export function extractToolCallIds(message: ObservedAgentMessage): string[] {
  if (!("role" in message) || message.role !== "assistant") return [];
  if (!Array.isArray(message.content)) return [];
  const ids: string[] = [];
  for (const block of message.content) {
    if (block.type === "toolCall" && typeof block.id === "string") {
      ids.push(block.id);
    }
  }
  return ids;
}

/**
 * Format a descriptive tool span name: "tool_name: arg_preview"
 */
export function formatToolSpanName(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return toolName;
  try {
    const obj = args as Record<string, unknown>;
    const firstValue = Object.values(obj)[0];
    if (typeof firstValue === "string" && firstValue.length > 0) {
      const preview = firstValue.length > 40 ? firstValue.slice(0, 37) + "..." : firstValue;
      return `${toolName}: ${preview}`;
    }
  } catch {
    /* ignore */
  }
  return toolName;
}

/**
 * Truncation marker matching the Raindrop python-sdk (>= 0.0.51) so truncated
 * payloads carry a consistent signature across languages. Used for values
 * pruned inside a payload; `truncate()` keeps its legacy suffix for the
 * overall attribute string.
 */
export const TRUNCATION_MARKER = "...[truncated by raindrop]";

/**
 * Maximum characters for event-level text fields (ai input/output). Sized so
 * real customer fields in the 100k–1MB range round-trip intact while
 * pathological multi-MB payloads stay bounded: without a cap, a multi-MB
 * prompt or output pays its full serialization cost AND risks rejection at
 * the ingest size limit (silent data loss).
 */
export const MAX_TEXT_FIELD_CHARS = 1_000_000;

const MAX_ATTR_LENGTH = 32_768;

const MAX_BOUNDED_DEPTH = 12;

/**
 * Cap a raw text field BEFORE it enters the telemetry pipeline. The length
 * check is O(1), so multi-MB strings cost the cap, not the payload. The
 * result, marker included, never exceeds `limit`.
 */
export function capText(value: string, limit: number = MAX_TEXT_FIELD_CHARS): string {
  if (value.length <= limit) return value;
  if (limit > TRUNCATION_MARKER.length) {
    return value.slice(0, limit - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
  }
  return value.slice(0, limit);
}

export function capTextBlocks(blocks: readonly (TextBlock | ImageBlock)[]): string {
  const parts: string[] = [];
  let length = 0;
  for (const block of blocks) {
    if (block.type !== "text") continue;
    const separatorLength = parts.length > 0 ? 1 : 0;
    const remaining = MAX_TEXT_FIELD_CHARS + 1 - length - separatorLength;
    const text = block.text.slice(0, Math.max(0, remaining));
    parts.push(text);
    length += separatorLength + text.length;
    if (length > MAX_TEXT_FIELD_CHARS) break;
  }
  return capText(parts.join("\n"));
}

/**
 * Shallow-prune a payload to roughly `budget.remaining` characters of content,
 * so `JSON.stringify` of the clone is O(budget) regardless of payload shape.
 * Pi Agent runs in the host process: stringifying a multi-MB tool payload in
 * full just to truncate it to MAX_ATTR_LENGTH blocks the host's event loop
 * for the whole payload. String leaves are capped individually (a single
 * multi-MB string leaf never reaches the serializer) and every visited node
 * charges a little budget, bounding the walk itself on huge collections of
 * small values.
 *
 * `toJSON` is honored (like `JSON.stringify` does for Date etc.); functions,
 * symbols, undefined, and bigint pass through untouched so the final
 * `JSON.stringify` keeps its exact semantics for them.
 */
function boundedClone(value: unknown, budget: { remaining: number }, depth: number): unknown {
  if (budget.remaining <= 0) return TRUNCATION_MARKER;
  if (typeof value === "string") {
    if (value.length > budget.remaining) {
      const taken = value.slice(0, Math.max(0, budget.remaining)) + TRUNCATION_MARKER;
      budget.remaining = 0;
      return taken;
    }
    budget.remaining -= Math.max(value.length, 1);
    return value;
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    budget.remaining -= 8;
    return value;
  }
  if (typeof value !== "object") {
    budget.remaining -= 8;
    return value;
  }
  if (depth >= MAX_BOUNDED_DEPTH) {
    budget.remaining -= 16;
    return `<max depth: ${TRUNCATION_MARKER}>`;
  }
  const withToJson = value as { toJSON?: (key?: string) => unknown };
  if (typeof withToJson.toJSON === "function") {
    try {
      return boundedClone(withToJson.toJSON(), budget, depth + 1);
    } catch {
      // Fall through to the generic walk below.
    }
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (budget.remaining <= 0) {
        out.push(TRUNCATION_MARKER);
        break;
      }
      out.push(boundedClone(item, budget, depth + 1));
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (budget.remaining <= 0) {
      out["..."] = TRUNCATION_MARKER;
      break;
    }
    budget.remaining -= Math.max(key.length, 1);
    out[key] = boundedClone((value as Record<string, unknown>)[key], budget, depth + 1);
  }
  return out;
}

/**
 * Safely JSON.stringify a value, falling back to String() on failure.
 *
 * Bounded: the value is pruned to roughly `limit` characters BEFORE
 * serialization, so the cost is proportional to the cap, not the payload.
 * Shrink the content budget until JSON syntax and escaping fit too, so the
 * shipper does not truncate the serialized document into invalid JSON.
 */
export function safeStringify(value: unknown, limit: number = MAX_ATTR_LENGTH): string | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    const source = boundedClone(value, { remaining: limit }, 0);
    for (let contentLimit = limit; contentLimit > 0; contentLimit = Math.floor(contentLimit / 2)) {
      const pruned = contentLimit === limit
        ? source
        : boundedClone(source, { remaining: contentLimit }, 0);
      const serialized = JSON.stringify(pruned);
      if (serialized === undefined || serialized.length <= limit) return serialized;
    }
    const empty = JSON.stringify({ truncated: true });
    return empty.length <= limit ? empty : limit >= 2 ? "{}" : "0";
  } catch {
    try {
      return capText(String(value), limit);
    } catch {
      return "[unserializable]";
    }
  }
}

export function truncate(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.length <= MAX_ATTR_LENGTH) return value;
  const suffix = "\n...[truncated]";
  return value.slice(0, MAX_ATTR_LENGTH - suffix.length) + suffix;
}

let _hostname: string | undefined;
export function getHostname(): string {
  if (_hostname) return _hostname;
  try {
    _hostname = hostname();
  } catch {
    _hostname = process.env.HOSTNAME ?? "unknown";
  }
  return _hostname;
}

let _username: string | undefined;
export function getUsername(): string {
  if (_username) return _username;
  try {
    _username = userInfo().username;
  } catch {
    _username = process.env.USER ?? process.env.USERNAME ?? "unknown";
  }
  return _username;
}

export function extractModelTools(context: { tools?: unknown; messages: readonly unknown[] }): unknown {
  if (context.tools !== undefined) return context.tools;
  const tools = new Map<string, unknown>();
  let hasCatalog = false;
  for (const message of context.messages) {
    if (typeof message !== "object" || message === null || !("role" in message) || message.role !== "system") continue;
    if ("toolsRemoved" in message && Array.isArray(message.toolsRemoved)) {
      hasCatalog = true;
      const removed: unknown[] = message.toolsRemoved;
      for (const tool of removed) {
        if (typeof tool === "object" && tool !== null && "name" in tool && typeof tool.name === "string") tools.delete(tool.name);
      }
    }
    if ("toolsAdded" in message && Array.isArray(message.toolsAdded)) {
      hasCatalog = true;
      const added: unknown[] = message.toolsAdded;
      for (const tool of added) {
        if (typeof tool === "object" && tool !== null && "name" in tool && typeof tool.name === "string") tools.set(tool.name, tool);
      }
    }
  }
  return hasCatalog ? [...tools.values()] : undefined;
}

/** Budget the conversion itself, before allocating message copies or image URLs. */
export function serializeModelContext(
  context: { systemPrompt?: string; tools?: unknown; messages: readonly Parameters<typeof modelMessage>[0][] },
  limit: number,
): string {
  // JSON syntax and escaping also use space. Halving the content budget keeps
  // total traversal bounded while leaving a complete document for the shipper.
  for (let contentLimit = limit; contentLimit > 0; contentLimit = Math.floor(contentLimit / 2)) {
    const budget = { remaining: contentLimit };
    const system = context.systemPrompt === undefined ? undefined : takeText(context.systemPrompt, budget);
    const messages: ReturnType<typeof modelMessage>[] = [];
    for (const message of context.messages) {
      if (budget.remaining <= 0) break;
      messages.push(modelMessage(message, budget));
    }
    const tools = context.tools === undefined ? undefined : boundedClone(context.tools, budget, 0);
    const serialized = JSON.stringify({
      system,
      messages,
      tools,
      truncated: contentLimit < limit || budget.remaining <= 0 ? TRUNCATION_MARKER : undefined,
    });
    if (serialized.length <= limit) return serialized;
  }
  const empty = JSON.stringify({ truncated: true });
  // Below 18 characters a labelled object cannot fit; still emit valid JSON.
  return empty.length <= limit ? empty : limit >= 2 ? "{}" : "0";
}

function takeText(text: string, budget: { remaining: number }): string {
  const result = capText(text, Math.max(0, budget.remaining));
  budget.remaining -= Math.max(result.length, 1);
  return result;
}

function modelBlock(block: TextBlock | ImageBlock | AssistantBlock, budget: { remaining: number }) {
  budget.remaining -= 16;
  switch (block.type) {
    case "text": return { type: "text", text: takeText(block.text, budget) };
    case "image": return { type: "image", image: takeText("data:", budget) + takeText(block.mimeType, budget) + takeText(";base64,", budget) + takeText(block.data, budget) };
    case "thinking": return { type: "reasoning", text: block.redacted ? "" : takeText(block.thinking, budget) };
    case "toolCall": return {
      type: "tool-call",
      toolCallId: takeText(block.id, budget),
      toolName: takeText(block.name, budget),
      input: boundedClone(block.arguments, budget, 0),
    };
  }
}

function modelMessage(
  message: ObservedModelMessage,
  budget: { remaining: number },
) {
  budget.remaining -= 16;
  const toolCallId = message.role === "toolResult" ? takeText(message.toolCallId, budget) : undefined;
  const toolName = message.role === "toolResult" ? takeText(message.toolName, budget) : undefined;
  const blocks: ReturnType<typeof modelBlock>[] = [];
  if (typeof message.content !== "string") {
    for (const block of message.content) {
      if (budget.remaining <= 0) {
        blocks.push({ type: "text", text: TRUNCATION_MARKER });
        break;
      }
      blocks.push(modelBlock(block, budget));
    }
  }
  const content = typeof message.content === "string" ? takeText(message.content, budget) : blocks;
  if (message.role === "toolResult") {
    return { role: "tool", toolCallId, toolName, isError: message.isError, content };
  }
  if (message.role === "system") {
    const sections = message.sections === undefined ? undefined : boundedClone(message.sections, budget, 0);
    return { role: message.role, content, sections };
  }
  return { role: message.role, content };
}
