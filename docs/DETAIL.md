# DSH AG-UI gateway

Exposes the local DeepSeek Harness agent over the AG-UI protocol, so OpenBot and other AG-UI clients can register it as a remote bot.

## Endpoints

- `POST /run` — AG-UI run, SSE response. Requires `Authorization: Bearer <apiKey>` when `apiKey` is configured.
- `GET /capabilities` — capability declaration; includes OpenBot guidance and context window.
- `GET /health` — liveness probe.

## Configuration

`port` (4315), `host` (0.0.0.0), `apiKey` (""), `profile` (headless), `dshBin` (dsh), `contextWindowTokens` (1000000), `maxPromptChars` (60000), `runTimeoutMs` (0), `envFile` ("").

## How a run works

Every `POST /run` spawns `dsh --profile <profile> --json <flattened prompt>`, translates the NDJSON run events to AG-UI events, and streams them back as SSE. Text, reasoning, tool calls, and tool results map one-to-one; no DSH internals are touched.

## Limits

- Each run is stateless: one task, one `dsh` process. OpenBot keeps conversation state on its side and sends it back on every run.
- No message persistence on this side.
- Images and file parts in incoming messages are ignored (text only).