import {
  createAppGitContext,
  currentReplayTraceDestination,
  resolveLocalDebuggerBaseUrl,
  createEventsApi,
  type CallContext,
  withCallContext,
  eventShipperOptions,
  flushShippers,
  shutdownShippers,
  traceShipperOptions,
  hasWriteKey,
} from "@raindrop-ai/core";
import { EventShipper, TraceShipper } from "./internal/shipper";
import { createSubscriber } from "./internal/subscriber";
import type {
  Attachment,
  PiAgentSubscribeOptions,
  RaindropPiAgentClient,
  RaindropPiAgentOptions,
} from "./types";

export type {
  Attachment,
  PiAgentSubscribeOptions,
  RaindropPiAgentClient,
  RaindropPiAgentOptions,
};

function envDebugEnabled(): boolean {
  if (typeof process === "undefined") return false;
  const flag = process.env?.RAINDROP_AI_DEBUG;
  return flag === "1" || flag === "true";
}

/**
 * Create a Raindrop Pi Agent client for automatic telemetry capture.
 *
 * @example
 * ```typescript
 * import { Agent } from "@earendil-works/pi-agent-core";
 * import { createRaindropPiAgent } from "@raindrop-ai/pi-agent";
 *
 * const raindrop = createRaindropPiAgent({
 *   writeKey: "your-write-key",
 *   userId: "user-123",
 *   convoId: "session-abc",
 * });
 *
 * const agent = new Agent({ ... });
 * const unsub = raindrop.subscribe(agent);
 *
 * await agent.prompt("Hello!");
 * await raindrop.shutdown();
 * ```
 */
export function createRaindropPiAgent(
  opts: RaindropPiAgentOptions,
): RaindropPiAgentClient {
  const keyed = hasWriteKey(opts.writeKey);
  // Resolve here so the env / auto-detect signals also gate shipper construction
  // (otherwise local-only mode requires an explicit localWorkshopUrl ctor option).
  const resolvedLocalUrl = resolveLocalDebuggerBaseUrl(opts.localWorkshopUrl);
  const hasLocalDestination = resolvedLocalUrl !== null;
  const hasShippingDestination = Boolean(keyed || opts.endpoint || hasLocalDestination);
  const eventsEnabled = opts.events?.enabled !== false;
  const tracesEnabled = opts.traces?.enabled !== false;

  if (!hasShippingDestination && !currentReplayTraceDestination()) {
    console.warn(
      "[raindrop-ai/pi-agent] writeKey not provided; telemetry shipping is disabled",
    );
  }

  const envDebug = envDebugEnabled();
  const debug = opts.events?.debug === true || opts.traces?.debug === true || envDebug;
  const hasDestination = keyed || hasLocalDestination;
  const appGitContext = createAppGitContext(
    hasDestination && (eventsEnabled || tracesEnabled) ? opts.appGit : false,
    { allowLocalGit: false },
  );

  const eventShipper =
    eventsEnabled && hasShippingDestination
      ? new EventShipper(
          eventShipperOptions(opts, {
            enabled: true,
            debug: opts.events?.debug === true || envDebug,
            partialFlushMs: opts.events?.partialFlushMs,
            localDebuggerUrl: opts.localWorkshopUrl,
            appGitContext,
          }),
        )
      : null;

  const traceShipper =
    tracesEnabled
      ? new TraceShipper(
          traceShipperOptions(opts, {
            enabled: hasShippingDestination,
            debug: opts.traces?.debug === true || envDebug,
            debugSpans: opts.traces?.debugSpans === true || envDebug,
            flushIntervalMs: opts.traces?.flushIntervalMs,
            maxBatchSize: opts.traces?.maxBatchSize,
            maxQueueSize: opts.traces?.maxQueueSize,
            localDebuggerUrl: opts.localWorkshopUrl,
            transformSpan: opts.traces?.transformSpan,
            appGitContext,
          }),
        )
      : null;

  const defaultOptions = {
    userId: opts.userId,
    convoId: opts.convoId,
    eventName: opts.eventName,
    eventId: opts.eventId,
    properties: opts.properties,
    tools: opts.tools,
  };
  let lastTraceId: string | undefined;

  return {
    subscribe(agent, options?: PiAgentSubscribeOptions): () => void {
      return createSubscriber(
        agent,
        eventShipper,
        traceShipper,
        defaultOptions,
        options ?? {},
        debug,
        hasShippingDestination,
        (traceId) => { lastTraceId = traceId; },
        opts.maxTextFieldChars,
      );
    },

    withContext<R>(context: CallContext, fn: () => R): R {
      return withCallContext(context, fn);
    },

    get lastEventId(): string | undefined {
      return eventShipper?.lastFinishedEventId;
    },

    get lastTraceId(): string | undefined {
      return lastTraceId;
    },

    events: createEventsApi(eventShipper),

    users: {
      async identify(params: { userId: string; traits?: Record<string, unknown> }) {
        if (!eventShipper) return;
        await eventShipper.identify([
          { userId: params.userId, traits: params.traits ?? {} },
        ]);
      },
    },

    signals: {
      async track(params: {
        eventId?: string;
        name: string;
        type?: "default" | "feedback" | "edit";
        sentiment?: "POSITIVE" | "NEGATIVE";
        timestamp?: string;
        attachmentId?: string;
        comment?: string;
        after?: string;
        [key: string]: unknown;
      }) {
        if (!eventShipper) return;
        if (!params.name || !params.name.trim()) {
          console.warn("[raindrop-ai/pi-agent] signal name is required");
          return;
        }
        const {
          eventId,
          name,
          type,
          sentiment,
          timestamp,
          attachmentId,
          comment,
          after,
          ...otherProperties
        } = params;
        await eventShipper.trackSignal({
          eventId: eventId ?? "",
          name,
          type,
          sentiment,
          timestamp,
          attachmentId,
          comment,
          after,
          properties: otherProperties,
        });
      },
    },

    async flush() {
      return flushShippers(eventShipper, traceShipper);
    },

    async shutdown() {
      try {
        return await shutdownShippers(eventShipper, traceShipper);
      } finally {
        try { appGitContext.dispose(); } catch { /* optional metadata cleanup is best-effort */ }
      }
    },
  };
}
