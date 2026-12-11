# nexo

[![npm version](https://img.shields.io/npm/v/@hexdecimal16/nexo)](https://www.npmjs.com/package/@hexdecimal16/nexo)
[![test](https://github.com/hexdecimal16/nexo/actions/workflows/test.yml/badge.svg?event=push)](https://github.com/hexdecimal16/nexo/actions/workflows/test.yml)

nexo is an AI agent that runs on your machine. It tracks what each run costs, scores the results, and keeps every run inspectable. You can use it from the terminal, from a web run inspector, or from Node code.

Requires Node 22.19 or newer.

## Install

```sh
npm install -g @hexdecimal16/nexo
nexo init      # pick two models (s1, s2), store their API keys, make one test call
```

Running `nexo` for the first time also opens this setup. `nexo update` tells you when a newer version is out.

## Everyday use

```sh
nexo                                            # chat; type /settings to change anything
nexo run "summarize this folder" --budget 0.25  # one task, then exit
nexo ui                                         # run inspector: traces, costs, scores
nexo remote                                     # continue sessions from your phone
nexo cost --by day                              # what you spent
nexo doctor                                     # check Node, config, keys and tools
```

`nexo --help` lists every command. Data lives in `~/.nexo`. Set `NEXO_HOME` to move it.

Images (PNG, JPEG, GIF, WebP) work with every vision model, including the `agy-p`, `claude-p`, `codex-p` and `kiro-p` CLI providers. In the chat, drag an image file into the terminal or press ctrl+v to paste a screenshot; it shows as `[Image #1]`. `@shot.png` attaches an image in the project, `nexo run "…" --image shot.png` attaches one to a task, and the agent's `read` tool opens image files. Large images are scaled down to 2000 px, older images in a long run are replaced by a note (the file can be read again), and `nexo ui` shows the images each run saw.

## From your phone

`nexo remote` serves phone pages for the sessions on this Mac. From the phone you can continue a session or start one, watch thinking and tool output (the expand button does what ctrl+o does in the chat), steer or stop a running turn, and answer tool approvals and nexo's questions. The first start asks for a sign-in password of at least 12 characters; `nexo remote --password` changes it and signs out every phone.

The server listens on 127.0.0.1 only. When Tailscale is installed and signed in on the Mac, `nexo remote` runs `tailscale serve`, so the pages are at `https://<mac>.<tailnet>.ts.net` and only your own devices can open them. Install Tailscale on the phone and sign in with the same account. While it runs, the Mac stays awake when plugged in (`--no-caffeinate` turns that off). New sessions start only in folders you have used nexo in before.

A terminal chat shares its open session with the phone while `nexo remote` runs: the phone follows it live, and what you type, stop or approve on either side happens in the chat. An approval shows on both screens and the first answer counts. Resuming a session in a terminal (`nexo --resume` or `/resume`) while the phone has it open moves it there; a turn started from the phone finishes first. `nexo sessions`, `nexo ui` and the phone say where each session is open: `terminal`, `phone`, `app` (another program on the SDK, which keeps its sessions to itself), or `nexo` for a nexo older than 0.4.33.

## Settings and keys

Every option is in `/settings` inside a chat, or in `nexo settings` from the shell:

```sh
nexo settings keys                       # which keys are set and where from (never the values)
nexo settings set-key anthropic          # hidden prompt, or pipe the key on stdin
nexo settings set budgets.perRunUsd 0.5
```

Keys are stored in `~/.nexo/credentials.json` (mode 600) and redacted from logs. A provider's environment variable, such as `ANTHROPIC_API_KEY`, takes precedence over the stored key.

A settings change applies to sessions and runs started afterwards. An open session keeps the settings it started with, except the one you close `/settings` in, which uses the change from its next turn. Keys apply to every open session from its next turn.

## Optional tools

**Web search.** Set a [Brave Search](https://api-dashboard.search.brave.com) or [Tavily](https://app.tavily.com) key and the agent gets a `web_search` tool. With both keys, it queries both and merges the results.

```sh
nexo settings set-key brave              # or tavily
nexo search "node 22 release notes"      # try it without a model
```

**Browser control.** The agent can drive your own Chrome, with your signed-in sites, through [playwright-cli](https://github.com/microsoft/playwright-cli) and the Playwright Extension. It keeps page snapshots on disk and reads only the lines it needs, so browsing uses few tokens.

```sh
npm install -g @playwright/cli@latest
nexo settings set-key playwright-personal   # paste the token from the Playwright Extension in that Chrome profile
```

Add one key per Chrome profile, such as `playwright-work`. First-run setup and `/settings` offer the same step. The browser skill tells the agent to ask before sending, posting, buying or deleting anything. Its wrapper also blocks the commands that run arbitrary code in your pages.

## Use it from Node

```ts
import { createNexo } from "@hexdecimal16/nexo/sdk";

const nexo = createNexo();
try {
  const result = await nexo.run({ instruction: "Say hello", budgetUsd: 0.25 });
  console.log(result.output, result.costUsd);
} finally {
  await nexo.close();
}
```

- Pass keys in code without writing them to disk: `createNexo({ apiKeys: { anthropic: "…" } })`.
- `nexo.keys()`, `nexo.setKey()` and `nexo.removeKey()` manage stored keys. `nexo.webSearch(query)` searches without a model.
- `nexo.run()`, `nexo.createSession()` and `nexo.resumeSession()` read the current settings. An open session keeps its own until `session.refreshConfig()`.
- The SDK denies every tool approval by default, so a backend never waits on a person. Pass `allowAll: true` to `createNexo` or `run` to auto-approve tool actions in sandboxed environments. Always pass `budgetUsd`.
- `checkSetup()` runs the doctor checks without starting the engine, for a start-up pre-flight.
- Send images with `run({ instruction, images: [loadImageFile("shot.png").image] })`, `session.turn(text, { images })` or `session.steer(text, images)`.

## Security

nexo's tools run shell commands and edit files. Path confinement is not a sandbox. If you run nexo for other people, give each request its own workspace and use a container for real isolation.

## Develop

```sh
git clone https://github.com/hexdecimal16/nexo.git && cd nexo
npm ci
npm run nexo -- init     # run from source
npm run typecheck
npm test
npm run build            # release build into dist/
npm run bump -- patch    # set one version on every package
```

## License

[PolyForm Noncommercial 1.0.0](LICENSE). Free for any noncommercial use. Commercial use needs separate permission from the author.
