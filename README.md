> **Read-only mirror.** This repository is an automated export of the
> `@raindrop-ai/pi-agent` package source from Raindrop's SDK monorepo, published
> alongside each npm release; tag `vX.Y.Z` matches `@raindrop-ai/pi-agent@X.Y.Z`
> on npm. It depends on `@raindrop-ai/core`, an internal workspace package
> that is bundled into the npm tarball at build time and not published on its
> own, so this mirror is for reading rather than building. Pull requests and
> issues are not accepted here. For support see
> https://www.raindrop.ai/docs/support/; for security reports see
> [SECURITY.md](./SECURITY.md).

# @raindrop-ai/pi-agent

Automatic observability for [Pi Agent](https://github.com/earendil-works/pi) with [Raindrop](https://raindrop.ai). Captures agent runs, LLM generations, tool calls, and token usage.

Two entry points:

- **`@raindrop-ai/pi-agent`** — programmatic subscriber for `pi-agent-core` users
- **`@raindrop-ai/pi-agent/extension`** — pi-coding-agent CLI extension (auto-discovered via `pi install`)

Requires Pi **0.84.4 or later** and Node.js **22.19.0 or later**, matching Pi's runtime requirement. This requirement applies to the Pi integration, not other Raindrop SDKs.

## Quick Start — Programmatic

```typescript
import { Agent } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createRaindropPiAgent } from "@raindrop-ai/pi-agent";

const raindrop = createRaindropPiAgent({
  writeKey: "your-write-key",
  userId: "user-123",
});

const models = createModels();
models.setProvider(openaiProvider());
const model = models.getModel("openai", "gpt-4o-mini");
if (!model) throw new Error("Model unavailable");

const agent = new Agent({
  streamFn: models.streamSimple,
  initialState: {
    systemPrompt: "You are a helpful assistant.",
    model,
  },
});

raindrop.subscribe(agent);
await agent.prompt("Hello!");
await raindrop.shutdown();
```

## Quick Start — Pi Coding Agent CLI

```bash
pi install npm:@raindrop-ai/pi-agent
```

Set `RAINDROP_WRITE_KEY` in your environment. Traces appear automatically.

## On Vercel Marketplace

On a Vercel project connected to Raindrop from the Vercel Marketplace, `@raindrop-ai/pi-agent` 0.2.11 or later can send with short-lived Vercel resource tokens instead of a stored write key. Install `@vercel/integrations` and pass a function as `writeKey`:

```typescript
import { getIntegrationToken } from "@vercel/integrations";
import { createRaindropPiAgent } from "@raindrop-ai/pi-agent";

const raindrop = createRaindropPiAgent({
  writeKey: () => getIntegrationToken("raindrop"),
});
```

The SDK calls the function each time it sends, and `getIntegrationToken` caches the token and refreshes it before it expires. See [Tokens in every SDK](https://www.raindrop.ai/docs/integrations/vercel-marketplace#tokens-in-every-sdk).

This applies to `createRaindropPiAgent`; the Pi Coding Agent CLI extension reads its key from `RAINDROP_WRITE_KEY` or its config file.

## Shared client options

`createRaindropPiAgent(...)` also takes the options every Raindrop JS integration shares (the Pi Coding Agent CLI extension reads its settings from config files and env vars, so these apply to the programmatic client only):

| Option | Type | Default | Description |
|---|---|---|---|
| `redactPii` | `boolean` | `false` | Redact PII (emails, phone numbers, card numbers, addresses, secrets) from event input/output before it leaves the process |
| `redactPiiFields` | `PiiFieldMap` | - | More wire field paths to redact when `redactPii` is on, e.g. `{ event: ["properties.customer.email"] }`; add `properties["error.message"]` to also redact error messages |
| `flushTimeoutMs` | `number` | `10000` | Deadline for `flush()` / `shutdown()`. Both resolve to a result (`delivered`, `dropped`, `queued`, ...) and never reject |

`flush()` and `shutdown()` resolve to `{ delivered, timedOut, dropped, queued, inFlight }` and never reject; ignoring the result is fine.

## Projects

If your org has multiple projects, route events to a specific one by passing its slug as `projectId` programmatically:

```typescript
const raindrop = createRaindropPiAgent({
  writeKey: "your-write-key",
  projectId: "support-prod",
});
```

For the CLI extension, set the slug via the `RAINDROP_PROJECT_ID` env var (or the `project_id` config-file key). Either way this sets the `X-Raindrop-Project-Id` header on every event. Omit it (or use `"default"`) to use your org's default **Production** project — the existing behavior. Single-project orgs need nothing new.

## Model context and tool results

Programmatic subscriptions capture the system prompt, messages, and tools after
Pi applies `transformContext`. Model spans start before the provider call and
include reasoning and tool calls. Tool spans preserve the full result envelope,
including model-visible `content` and any `details`, for both successful and failed tools.

### Tool catalog capture

Each model span also records the agent's `context.tools` as `ai.prompt.tools`: one
JSON document per tool with `name`, `description` and the full TypeBox `parameters`
schema as `inputSchema`. Unlike the tools preview inside `ai.prompt`, this list is not
subject to the text budget, so schemas survive intact. Absent when the agent has no
tool list; set `tools` to record a catalog explicitly.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `tools` | `ToolDeclaration[]` | - | Overrides the tool catalog recorded as `ai.prompt.tools` on every model span. Use when the integration cannot see the tools the model was given. Accepted on `createRaindropPiAgent` and per subscription via `subscribe(agent, { tools })`; the subscription value wins. `tools: []` records an empty catalog. |

For agents that finish by committing a result through a tool, provide an output
reader. It runs at completion and cannot interrupt the agent if it throws:

```typescript
raindrop.subscribe(agent, {
  runName: "Simulate lookup",
  getOutput: () => JSON.stringify(committedResult),
});
```

## Payload size limits

Programmatic event and span text fields default to **1,000,000 characters**.
Set `maxTextFieldChars` on `createRaindropPiAgent` to use a different positive
limit across the subscriber and both shippers. For full capture of large replay
payloads, use `Number.MAX_SAFE_INTEGER`; transport and ingest limits still apply.
The CLI extension retains its existing event and span limits.

Oversized JSON tool payloads are pruned to fit the configured limit while staying
valid JSON. A stricter `OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT` can still truncate
serialized JSON afterward in the shared trace shipper.

## Per-call context

For one call, wrap
it in `raindrop.withContext(...)`: `userId`, `convoId`, `eventName`,
`properties` and `attachments` apply to every event captured inside the
callback, sync or async (nested calls merge; the inner value wins). Your
properties win over keys the integration sets itself (`ai.usage.*`,
`error.*`, ...).

```ts
const result = await raindrop.withContext(
  {
    userId: "user-123",
    properties: { tenant: "acme" },
    attachments: [{ type: "text", role: "input", name: "policy.txt", value: policyText }],
  },
  () => agent.prompt("Summarize the policy"),
);
```

Attachments need `type` (`text`, `image` or `iframe`) and `role` (`input` or
`output`); entries without them are dropped. Images go in as data URIs or URLs.

## Your properties win

Properties you pass (as defaults, per call, or through `events.setProperties` / `events.patch` / `events.finish`) are merged into the event. If one of your keys has the same name as a key the integration sets itself, such as `ai.usage.*`, `ai.provider`, `error.type` / `error.message`, or the integration's own prefixed keys, your value is kept, whatever order the updates are sent in. With `debug` on, the integration logs each key you override.

## Event ids

Pass your own id for a turn with `raindrop.withContext({ eventId }, () => ...)` around the call; the event and every span of the turn carry it. Use a fresh id per turn. After a turn finishes, `raindrop.lastEventId` holds its id, for attaching a signal or feedback:

```ts
await raindrop.signals.track({ eventId: raindrop.lastEventId!, name: "thumbs_up", type: "feedback", sentiment: "POSITIVE" });
```

Finishes you make through `raindrop.events.*` don't change `lastEventId`. It holds the last turn finished anywhere in the process, so on a client shared by concurrent turns, use the id you passed instead.

## Documentation

See the full [Pi Agent docs](https://www.raindrop.ai/docs/integrations/pi-agent/) for configuration, per-subscribe overrides, and extension settings.

## License

MIT

## Application Git identity

Set `appGit` on `createRaindropPiAgent` to override `commitSha`, `commitDirty`, and optional ordinary `branch`, or pass `false` to opt out. For the CLI extension, use `app_git` in `~/.pi/agent/raindrop.json` or `.pi/raindrop.json`, with `commit_sha`, `commit_dirty`, `branch`, `source_directory`, `detect_branch`, and `auto_detect`; `app_git: false` opts out. Pi may observe a coding workspace remotely, so the revision is unknown by default: ambient deploy/CI and observer working-directory metadata are ignored. Local Git discovery requires an explicit `sourceDirectory` / `source_directory` (or `RAINDROP_GIT_SOURCE_DIRECTORY`); explicit `RAINDROP_COMMIT_SHA` values are honored. Automatic branch discovery requires `detectBranch: true` / `detect_branch: true`.
