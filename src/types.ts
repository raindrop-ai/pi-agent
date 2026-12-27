import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { AppGitOptions, PromptToolsOverride, TransformSpanHook } from "@raindrop-ai/core";
import type { Attachment } from "./internal/shipper";
import type { ObservedAgentMessage, serializeModelContext } from "./internal/helpers";
import type { EventsApi, FlushResultCompat, RaindropClientOptions, WriteKey } from "@raindrop-ai/core";

export type { Attachment };
export type ObservedModelCall = [
  model: { id: string; provider: string },
  context: Parameters<typeof serializeModelContext>[0],
  ...rest: unknown[],
];
export type ObservedAgentEvent =
  | { type: "agent_start" | "agent_end" | "turn_start" | "turn_end" | "message_start" | "tool_execution_update" }
  | { type: "message_end"; message: ObservedAgentMessage }
  | { type: "message_update"; assistantMessageEvent: { type: string; delta?: unknown } }
  | Extract<AgentEvent, { type: "tool_execution_start" | "tool_execution_end" }>;
export type SubscribablePiAgent<Args extends ObservedModelCall, Result> = {
  subscribe(listener: (event: ObservedAgentEvent, signal: AbortSignal) => void): () => void;
  streamFunction: (...args: Args) => Result;
};

/**
 * Options for the Raindrop Pi Agent client.
 */
export interface RaindropPiAgentOptions extends Omit<RaindropClientOptions, "debug"> {
  /** Application Git identity. Local discovery requires an explicit sourceDirectory; false disables enrichment. */
  appGit?: AppGitOptions | false;
  /**
   * Write key for direct authentication.
   * Optional — replay traces do not require a write key.
   *
   * Also takes a function that returns the key, called again for each
   * request, for short-lived tokens such as a Vercel Marketplace resource
   * token: `writeKey: () => getIntegrationToken("raindrop")` with
   * `getIntegrationToken` from `@vercel/integrations`. If the function
   * throws or returns an empty string, that request is not sent.
   */
  writeKey?: WriteKey;
  /** API endpoint URL (defaults to production) */
  endpoint?: string;
  /**
   * Optional Raindrop project slug. When set, every outbound cloud request
   * carries an `X-Raindrop-Project-Id` header. Unset → no header (the project
   * resolves to `default` server-side; byte-identical to prior behavior).
   */
  projectId?: string;
  /** Default user ID for all events */
  userId?: string;
  /** Default conversation ID to group related events */
  convoId?: string;
  /** Default event name (default: "pi_agent_prompt") */
  eventName?: string;
  /**
   * Per-run event id source. Invoked once per agent run to mint that run's
   * event id (reused for the run's Raindrop event and every linked span). A
   * static string is intentionally not accepted: a long-lived client runs many
   * agent runs, and a fixed id would collide across them. Absent / throwing /
   * non-string / empty results fall back to a random UUID, so a caller's id
   * source never crashes telemetry.
   */
  eventId?: () => string;
  /** Default properties attached to every event */
  properties?: Record<string, unknown>;
  /**
   * Explicit Workshop / local debugger URL forwarded to both shippers as
   * their `localDebuggerUrl`. `null` opts out (overrides
   * `RAINDROP_LOCAL_DEBUGGER` / `RAINDROP_WORKSHOP` env vars and
   * auto-detect). `undefined` falls through to the env / auto-detect
   * resolution in `@raindrop-ai/core`.
   */
  localWorkshopUrl?: string | null;
  /** Maximum characters per captured text field (default: 1,000,000). */
  maxTextFieldChars?: number;
  /**
   * Overrides the tool catalog recorded as `ai.prompt.tools` on every model
   * span. Use when the integration cannot see the tools the model was given.
   * Replaces the inferred `context.tools` list entirely; `[]` records an
   * empty catalog. A `subscribe()`-level `tools` takes precedence.
   */
  tools?: PromptToolsOverride;
  /** Trace shipping configuration */
  traces?: {
    /** Enable trace shipping (default: true) */
    enabled?: boolean;
    /** Flush interval in milliseconds */
    flushIntervalMs?: number;
    /** Maximum batch size */
    maxBatchSize?: number;
    /** Maximum queue size */
    maxQueueSize?: number;
    /** Enable debug logging */
    debug?: boolean;
    /** Enable detailed span logging */
    debugSpans?: boolean;
    /** Transform a span before it is shipped. Return null to drop it. */
    transformSpan?: TransformSpanHook;
  };
  /** Event shipping configuration */
  events?: {
    /** Enable event shipping (default: true) */
    enabled?: boolean;
    /** Partial flush interval in milliseconds */
    partialFlushMs?: number;
    /** Enable debug logging */
    debug?: boolean;
  };
}

/**
 * Per-subscribe overrides for context.
 */
export interface PiAgentSubscribeOptions {
  /** Human-readable name for the root operation span. */
  runName?: string;
  /** Read the completed result when an agent finishes through a tool instead of text. */
  getOutput?: () => string | undefined;
  /** User ID override for this subscription */
  userId?: string;
  /** Conversation ID override */
  convoId?: string;
  /** Event name override */
  eventName?: string;
  /** Per-run event id source override (see RaindropPiAgentOptions.eventId) */
  eventId?: () => string;
  /** Additional properties */
  properties?: Record<string, unknown>;
  /** Tool catalog override for this subscription (see RaindropPiAgentOptions.tools) */
  tools?: PromptToolsOverride;
}

/**
 * The Raindrop Pi Agent client.
 * Exposes the full API surface: subscribe, events, users, signals, flush, shutdown.
 */
export interface RaindropPiAgentClient {
  /**
   * Subscribe to a Pi Agent instance for automatic telemetry.
   * Returns an unsubscribe function.
   *
   * @param agent - The Pi Agent instance to observe
   * @param options - Optional per-subscription overrides
   * @returns Unsubscribe function to stop tracking
   */
  subscribe<Args extends ObservedModelCall, Result>(
    agent: SubscribablePiAgent<Args, Result>, options?: PiAgentSubscribeOptions
  ): () => void;
  /**
   * Run `fn` with a per-call event context: `userId`, `convoId`, `eventName`,
   * `properties` and `attachments` (each with `type` and `role`) apply to
   * the agent run started inside it (`agent.prompt()`), sync or async. Returns `fn`'s result.
   */
  withContext<R>(context: import("@raindrop-ai/core").CallContext, fn: () => R): R;

  /** Event management methods */
  /**
   * Event id of the last turn this integration finished, or `undefined`
   * before the first. Use it to attach a signal or feedback to that turn.
   * Finishes made through `events.*` don't change it.
   */
  readonly lastEventId: string | undefined;
  /** Trace ID of the last completed agent run traced by this client. */
  readonly lastTraceId: string | undefined;
  events: EventsApi;

  /** User identification methods */
  users: {
    /** Identify a user with traits */
    identify(params: { userId: string; traits?: Record<string, unknown> }): Promise<void>;
  };

  /** Signal tracking methods */
  signals: {
    /** Track a signal (feedback, user action, etc.) */
    track(params: {
      eventId?: string;
      name: string;
      type?: "default" | "feedback" | "edit";
      sentiment?: "POSITIVE" | "NEGATIVE";
      timestamp?: string;
      attachmentId?: string;
      comment?: string;
      after?: string;
      [key: string]: unknown;
    }): Promise<void>;
  };

  /** Flush all pending events and traces */
  flush(): Promise<FlushResultCompat>;

  /** Shutdown the client, flushing all data */
  shutdown(): Promise<FlushResultCompat>;
}
