# Updraft

Press **⌃Space**, say or type what you want, and Claude does it on your Mac while you watch.

Updraft is an original macOS app with its own name, look and code. It runs on **your Claude plan** through your own Claude Code (no API credits), or on the Claude API if you prefer. Its features follow what has been reported about OpenAI's ChatGPT Skydive (launched December 14, 2026): you control the computer in real time by voice or text, steer mid-task, take over with the mouse, see Claude point things out on screen, and approve risky actions before they happen. Some ideas also come from two open-source projects (see [Credits](#credits)).

## Your iPhone as the remote

`ios/` is a native SwiftUI app, **Updraft for iPhone**. Say or type what you want, watch your Mac's screen live, approve risky steps and stop Claude, all from your phone.

- **Connect iPhone window** (menu bar icon → Connect iPhone…): a QR code to scan with the iPhone's camera. It opens a page served by this Mac (`/pair`), where you choose **Use it in Safari** (`/remote`, no install needed, on the same Wi-Fi) or **Open the Updraft app**. The window also shows the 6-digit code, Wi-Fi and Bluetooth status, and your phones with how each is connected (Wi-Fi, Bluetooth or Safari).
- **Pairing:** a code is valid for 5 minutes, for one phone, and only while that window is open. The iPhone finds the Mac on your Wi-Fi (Bonjour, `_updraft._tcp`) and pairs once. The Mac keeps only a hash of the phone's token, and you can remove a phone anytime.
- **Wi-Fi or Bluetooth:** the phone tries Wi-Fi first and falls back to Bluetooth when the Mac isn't on the same network. On Bluetooth, the Mac's helper advertises an LE service and opens an encrypted L2CAP channel (iOS asks to pair the first time). It relays that channel to the same phone server, so one pairing works for both.
- **One connection:** a WebSocket (`src/ws.js`, `src/phone.js`) carries your requests, Claude's progress, approvals and live JPEG frames: about 6 a second on Wi-Fi, 3 small ones on Bluetooth. Password fields are blacked out in the frames too. Requests from web pages are refused.
- **Voice:** Apple speech recognition, on the iPhone when it can.
- **Demo mode:** a scripted pretend Mac, for trying the app and for App Review.

Building and shipping: see [ios/APP_STORE.md](ios/APP_STORE.md). This Mac's Xcode 15.2 builds and runs the app in the simulator. App Store builds need Xcode 26, so they go through Xcode Cloud. Privacy policy: [ios/PRIVACY.md](ios/PRIVACY.md).

## AI providers

Pick the AI and model in Settings (one page: AI, iPhone, permissions, instructions), or from your phone: tap the model name in the Safari remote or the iPhone app.

Each signs in with its own official app, so there's no API key to paste into Updraft:

| Provider | Through | Notes |
|---|---|---|
| **Claude** (default) | your Claude Code, signed in with your Claude plan | All Claude Code tools are off except Updraft's. |
| **ChatGPT** | OpenAI's Codex CLI, signed in with your ChatGPT plan | Codex's computer use, browser, plugins and apps are off. It runs in a read-only sandbox, but Codex can't switch off its read-only shell, so it could read files. |
| **OpenCode** | the OpenCode CLI, with the providers you added (OpenRouter, Google Gemini, ...) | A dedicated agent with every built-in tool denied except Updraft's. Settings lists only models that can see screenshots and call tools, marks free ones and the ones that worked or failed here, and failures (no credit, free limit, busy provider) come back in plain words. |
| **Gemini** | Google models in OpenCode | The Gemini CLI isn't required. |
| **Claude API** | `ant auth login` (Console OAuth) | Uses API credits. |

## Where Claude works

By default Claude works on **your screen**: it takes control of your real mouse and keyboard and can use any app. You can switch **Where Claude works** to the **Workspace** in Settings: Updraft's own browser window, apart from everything else on your Mac. Its clicks, typing and scrolling go straight into that window's page through the Chrome DevTools protocol, never through macOS input. So your pointer, keyboard, focus and clipboard stay yours, and you keep working while Claude goes. The window works hidden, minimized or behind other windows; close it and Claude carries on.

- **Web only.** It's a single-tab browser. Claude goes to sites with `open_url`; it can't open Mac apps there.
- **Its own sign-ins.** The Workspace keeps a separate, persistent browser profile. Sign in to the sites you want Claude to use, once, in that window. Some sites, Google's sign-in among them, may refuse to sign in inside an embedded browser like this one. Settings has a button that signs the Workspace out of every site.
- **Its own clipboard.** Cmd+C, Cmd+X and Cmd+V inside the Workspace use a private clipboard, so Claude never overwrites or reads yours.
- **Locked down.** Downloads, camera, microphone, location, notifications and hand-offs to other apps (`mailto:` and the like) are off. Password and card fields are blacked out of every frame.
- **No macOS permissions needed.** Accessibility and Screen Recording are only for working on your screen.

**Your screen** is the default because tasks there can use any Mac app. Switch to the Workspace when you want to keep working while Claude goes.

## Two ways to reach Claude

| | **My Claude plan** (default) | **API credits** |
| --- | --- | --- |
| How | Updraft runs your own, unmodified Claude Code in headless mode | Updraft calls the Claude API itself |
| Sign-in | Claude Code's own login with your Claude account (Pro, Max, Team…). Updraft never sees it. | `ant auth login` (Console OAuth) or an API key |
| Cost | Counts toward your plan's usage limits | Billed to your Console organization |
| Fastest mode, safety reviewer model | Not available | Available |

Anthropic's terms let you sign in to the official Claude Code with your own subscription and script it on your own machine. They don't allow other apps to take a Claude.ai login or its tokens, so Updraft doesn't. It starts `claude -p` with every built-in tool (shell, files, web) turned off. It gives Claude Code only Updraft's screen tools, from a localhost endpoint whose token only that process gets. Use this mode for yourself. Don't ship it as a product that runs on other people's plans.

Screen work is heavy on usage, because every step sends a screenshot. Pro limits go fastest; Max lasts longer. Max, Ultra and Team plans also include monthly API credits that you can claim on claude.ai under Settings → Billing, if you'd rather use API mode.

## Quick start

```bash
npm install
```

For **My Claude plan**: install Claude Code from claude.com/claude-code, run `claude` once, and type `/login` with your Claude account. That's all.

For **API credits**, install Anthropic's CLI, `ant`, with Homebrew:

```bash
brew install anthropics/tap/ant
```

If Homebrew isn't usable on your Mac, install it with Go instead:

```bash
go install github.com/anthropics/anthropic-cli/v2/cmd/ant@latest
```

Then build and open the app:

```bash
npm run app
```

`npm run app` builds `dist/Updraft.app` and opens it. The first time, Settings walks you through four steps:

1. **Choose how Updraft reaches Claude.** With **My Claude plan**, Settings checks that Claude Code is signed in to your plan. With **API credits**, Updraft runs `ant auth login`. Your browser opens so you can approve, and you never paste a code or a key. The token is stored under `~/.config/anthropic/` and refreshes on its own, and the Anthropic SDK reads it directly. You can paste an API key instead if you prefer; it is saved in the macOS keychain.
2. **Accessibility**, so Claude can move the pointer and press keys.
3. **Screen Recording**, so Claude can see the screen. Restart Updraft after you allow it.
4. **Microphone and Speech Recognition** (optional), for voice.

`npm start` runs Updraft from Terminal without packaging it. In that mode, macOS grants permissions to Terminal instead of Updraft, and voice doesn't work. Use the packaged app, or press Fn twice to dictate.

## Using it

| Do this | How |
| --- | --- |
| Open the bar | ⌃Space (change it in Settings → Behavior) |
| Give a task | Type and press Return, or click the mic and talk |
| Steer mid-task | Type or say something new. It goes into Claude's next step, and the newest instruction wins. |
| Take over | Move the mouse. Claude pauses until you stop, then looks at the screen again. |
| Stop | Say or type "stop", press Esc twice, press the hotkey again, or click ■ |
| Learn instead | Settings → Mode → **Show me how**: Claude circles and points, and you click |
| Approve every step | Settings → Approvals → **Every step**: each click is marked on screen first, and you choose Allow, Allow for this task, or Don't allow |
| Remember things | "Remember that I use Arc." Edit or reset this in Settings → Instructions & memory. |

### Instant commands

Short, unambiguous phrases run right away on your Mac, without calling a model (a few milliseconds):

> scroll down · scroll up 3 · page down · scroll to the top · again · a little more
> new tab · close tab · reopen tab · next tab · back · forward · reload · find · zoom in · zoom out
> undo · redo · copy · paste · select all · save · press cmd+shift+t · hit enter · type "hello"
> click · double click · right click · open Safari · open github.com

Anything fuzzier, such as "open settings and turn on dark mode" or "type a reply to Sam", goes to Claude. An app name macOS doesn't recognize also goes to Claude. Instant commands are off in Show me how mode, and you can turn them off in Settings.

### Passwords stay on your Mac

Before any frame is sent, Updraft asks macOS Accessibility where the password fields are, and blacks them out with a box labeled "hidden". When a password manager is in front (1Password, Bitwarden, Keychain Access, Passwords and others), its windows are blacked out entirely. Claude is told something is hidden, so it asks you instead of guessing. This is best effort: an app that doesn't report its fields to Accessibility can't be masked. You can turn this off in Settings.

## How Skydive's features map to Claude

| Skydive feature (as reported) | Updraft |
| --- | --- |
| Live video of the screen, not screenshot polling | A hidden window keeps a continuous screen stream running, so a "screenshot" is just the latest frame. After each action, Updraft waits only until the screen stops changing, then looks. |
| Starts acting before you finish | Each action runs as soon as its tool call finishes streaming, while Claude is still writing the rest. The screen is already in the first request. Simple commands skip the model altogether. |
| Default / Fastest model speed | **Default**, or **Fastest**, which uses Claude fast mode (`speed: "fast"`, on Opus 5.5 and Fable 5.2) |
| Mouse speed | Pointer speed: Deliberate, Balanced or Fast |
| Voice and typing, switchable | On-device macOS speech recognition, or text. It keeps listening, so you can talk over Claude to steer or stop it. |
| Pointers, circles, notes on screen | An `annotate` tool draws on a click-through overlay. The overlay is hidden from screen capture, so Claude never sees its own drawings. |
| Pauses before sending or deleting | Claude must call `confirm_with_user` first. A quick Claude Haiku 5.5 check also runs on the live screen before any Enter-style key that could send or delete something. |
| Custom instructions and memory | Both are in Settings, and both go into the system prompt |
| Usage limits | Weekly active time and estimated cost appear in Settings → Usage. Each task's timings go to a local log. |

## Coding agents (MCP)

Turn on **Settings → Behavior → Coding agents (MCP)**, then add Updraft to Claude Code:

```bash
npm run mcp:config
```

That prints the `claude mcp add updraft -- node …/mcp/server.mjs` command and a JSON snippet for other clients. The server provides four tools: `updraft_status`, `updraft_screenshot`, `updraft_do` (hand Updraft a task) and `updraft_stop`.

Tasks that come in this way follow your rules. The bar shows them as coming from a coding agent, risky steps still wait for your approval, and Stop and mouse takeover still work. The bridge listens on 127.0.0.1 only, needs a random token from `bridge.json` (readable only by you), and refuses requests from web pages. Other apps running as your user can read that token while the setting is on.

## Under the hood

- **Model:** Claude Opus 5.5 by default, with adaptive thinking at low effort for speed. Progress updates (`display: "updates"`) appear in the bar as Claude works. Server-side refusal fallbacks are on.
- **Computer use:** `computer_toolset_20260801`, with all 17 members implemented, including `zoom`. Batches run in order, and a failure halts the rest of the batch with the documented halt text.
- **Message threads (beta):** each step uploads only the new screenshot, not the whole history, so later steps don't slow down. Updraft keeps its own copy and replays it whenever a thread expires.
- **Degrades safely:** if your account lacks a beta feature (threads, progress updates, fallbacks, fast mode), Updraft turns that feature off and retries instead of failing.
- **Native helper** (`native/helper.swift`): posts mouse and keyboard events tagged with a marker, so an event tap can tell Claude's input from yours. That's how "move the mouse to take over" works. The helper also finds password fields through Accessibility.
- **Timings:** every request appends one line to `~/Library/Application Support/Updraft/runs.jsonl`: total time, time to first action, step count and cost. The line has no task text and no screen content.

```
src/main.js          windows, hotkey, tray, IPC, permissions, displays
src/agent.js         the Claude computer-use loop, steering, takeover, approvals
src/instant.js       instant-command grammar (no model)
src/conversation.js  streaming, message threads, replay, cost tracking
src/executor.js      toolset actions -> native helper, scaling, password masks
src/safety.js        commit-key reviewer (Claude Haiku 5.5)
src/claude-code.js   subscription engine: runs your Claude Code with Updraft's tools
src/auth.js          API mode: OAuth via `ant auth login`, API-key fallback
src/bridge.js        localhost bridge: Updraft's tools for Claude Code, and MCP for agents
mcp/server.mjs       stdio MCP server for coding agents
native/helper.swift  CGEvent input, event tap, Accessibility, speech
ui/                  bar, overlay, live capture, settings
```

## Tests

```bash
npm test
```

There are 59 tests. They run the agent loop against a fake Claude stream and a fake Mac, and cover:

- batch order and `toolset_name` echoing, and halting after a failure
- steering, confirmation denials and teach mode
- mouse takeover, and stopping mid-step or mid-stream
- thread replay and beta-feature degradation
- the instant grammar and "every step" approvals
- password-mask placement and coordinate scaling
- a real MCP handshake against a fake bridge
- the subscription engine end to end, with a fake `claude` calling Updraft's real MCP endpoint
- the Workspace: key mapping, clicks, typing, scrolling, the private clipboard, refused shortcuts, masks and the messaging-site check
- the phone link: pairing codes, wrong-code lockout, token reconnects, commands, approvals, video frames, removing a phone, refusing web pages
- the Bluetooth relay in the native helper, driven over a local socket in place of the radio

`electron . --smoke` also drives a test page in the real, hidden Workspace window and checks what the page received.

## Limits

- macOS only. On your screen, one display at a time (pick which one in Settings). In the Workspace, the web only, in a single tab.
- Claude sees whatever is on screen that isn't masked. Close sensitive windows. Claude won't type passwords or card numbers for you.
- It is slower than Skydive's claims. Each Claude step is a round trip to the API, and apps and websites take as long as they take to load.

## Credits

Updraft's code is its own. Several ideas came from reading two open-source Skydive alternatives:

- **Freefall** (MIT): instant commands that skip the model, blacking out password fields before frames leave the Mac, an MCP server for coding agents, and per-step timing logs.
- **Open Skydive** (Apache 2.0): approval modes with an on-screen target before each click, choosing which display to share, and a stop phrase you can say out loud.
