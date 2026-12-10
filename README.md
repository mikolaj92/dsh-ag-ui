# dsh-ag-ui

Expose [DeepSeek Harness](https://github.com/CopilotKit/dsh) agents over the [AG-UI protocol](https://github.com/ag-ui-protocol/ag-ui), so [OpenBot](https://github.com/CopilotKit/openbot) and any other AG-UI client can register them as remote bots.

Zero dependencies. The plugin starts a small HTTP/SSE server; every `POST /run` spawns `dsh --profile <profile> --json`, translates the NDJSON run-event stream into AG-UI events, and streams it back. The only contract with DSH is the CLI, so plugin and DSH versions stay independent.

## Install

**As a DSH plugin:** in DSH, go to **Plugins > Add plugin** and point it at a checkout of this repository (or install the bundle from its directory with the plugin manager).

**As a standalone gateway** (no DSH plugin manager):

```sh
node index.js # reads env overrides, see Configuration
```

The plugin module is loaded by the DSH host; the standalone path boots the same server with defaults. When run standalone, set `DSH_PROFILE`-style options through environment variables (`DSH_AGUI_PORT`, `DSH_AGUI_HOST`, `DSH_AGUI_API_KEY`, `DSH_AGUI_PROFILE`, `DSH_AGUI_DSH_BIN`).

## Endpoints

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/capabilities` | AG-UI agent capabilities, including OpenBot guidance declaration |
| `POST` | `/run` | AG-UI run: SSE stream of run events (requires `Bearer` key when configured) |
| `GET` | `/health` | Liveness probe |

## Configuration

Options live in the plugin row config (or env for standalone runs):

| Option | Default | What it does |
| --- | --- | --- |
| `port` | `4315` | HTTP port to listen on |
| `host` | `0.0.0.0` | Bind address |
| `apiKey` | `""` | When set, `POST /run` requires `Authorization: Bearer <apiKey>` |
| `profile` | `headless` | DSH profile name passed to `dsh --profile` |
| `dshBin` | `dsh` | Path to the DSH CLI |
| `contextWindowTokens` | `1000000` | Declared to OpenBot as `openbot.contextWindow` |
| `maxPromptChars` | `60000` | Cap on the flattened prompt sent to `dsh` |
| `runTimeoutMs` | `0` | Kill a run after this many ms (0 = never) |
| `envFile` | `""` | Optional `KEY=VALUE` file merged into the spawned `dsh` env (provider keys, e.g. `OMNIROUTE_API_KEY`) |

## Use with OpenBot

1. Install the plugin on each machine running DSH.
2. In OpenBot, create a Bot of type **remote AG-UI** with the endpoint `http://<host>:4315` and, if `apiKey` is set, the same key in the Bot settings.
3. Add the bots to a coordinator bot's agents list; delegation now flows to each machine.

## How translation works

```
OpenBot ── POST /run (AG-UI RunAgentInput) ──▶ plugin
                                               │ dsh --profile headless --json "<task>"
                                               ▼
OpenBot ◀── SSE: RUN_STARTED / TEXT_MESSAGE_* / TOOL_CALL_* / RUN_FINISHED ── NDJSON events
```

OpenBot sends its standing role and tool guidance as AG-UI context when the gateway declares `openbot.runGuidance` (it does, via `/capabilities`), and the gateway folds them into the flattened prompt.

## License

MIT — see [LICENSE](LICENSE).