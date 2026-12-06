# pan

my **Claude Code**, **Codex** and **Antigravity** entrypoint

view sesssions, group sessions, steer sesssions, permits, cross-agent handoffs, usage etc.

a MCP server `pan` is provided with
`ask_agents`, `handoff`, `start_sessions`, `list_sessions`, `read_session`, `send_to_sessions`.

pan only drives ToS-compliant vendor interfaces:

- claude-code: stream-json
- openai-codex: app-server
- antigravity: acp

**no credentials or agent loops** but **use at your own risk**

- read: [docs/architecture](docs/architecture.md)

## install

- `claude`, `codex`, `agy` (signed-in)

release binary (macOS arm64) into `~/.pan/bin/pan` (`PAN_INSTALL_DIR` overrides, `PAN_VERSION=v0.1.0` pins):

```sh
curl -fsSL https://github.com/panukettu/pan/releases/latest/download/install.sh | bash
export PATH="$HOME/.pan/bin:$PATH"   # once, in ~/.zshrc
```

from source ([Bun](https://bun.com)):

```sh
bun install
ln -s "$PWD/src/cli/cli.ts" ~/.local/bin/pan   # or: bun run pan …
```

release: bump `version` in package.json, push tag `v<version>`, the workflow tests, builds (`bun run build`) and publishes.

## Use

```sh
pan                                   # TUI
pan ls                                # list, latest first, short id
pan new -p claude,codex,agy -w "review src/parser.ts"     # group + watch (1-line/agent)
pan send g:1a2b3c4d "now write the tests"                 # follow-up to the whole group
pan send 019a2b3c "only you: fix the lint"                # or to one (any unique id prefix)
pan show 6fac96 -f                    # output + live follow (needs host)
pan pending                           # permit/prompt/option ids
pan answer 6fac96 p1 allow            # allow a thing
pan handoff 6fac96 agy "execute this plan"               # handoff to another agent
pan consult 6fac96 codex,agy "is this design sound?"      # claude uses codex/agy as read-only consult
pan usage                             # check usages
pan ask -p codex,claude "why is the sky blue"             # 1shots
pan img a red paper boat on a pond    # 1shot gfx -> ~/.pan/img
pan open 019a2b3c                     # native cli
pan help                              # duping: `pan ls --help`
pan version                           # pan + running host version (also -v, --version)
pan kill                              # stop the host and its sessions
```

`ls`: ● live | ▶ running | ? waiting for you | ◆ open in CLI | · not attached

`ID`: a short unique native-id, interchangeable with `provider:id`

text for humans with colors (24-bit when `COLORTERM` is `truecolor` or `24bit`, fallback 256 colors). pipes are plaintext.

`NO_COLOR` turns color off

`FORCE_COLOR` forces it (`FORCE_COLOR=0` off)

scripts use `--json` (`ls`, `pending`, `profiles`, `groups`, `usage`)

session commands start a daemon (port 7433, logs `~/.pan/daemon.log`). also started by `pan serve`.

it keeps sessions alive when TUI/CLI is quit. only one daemon is needed. client authentication uses a per-start bearer token (`~/.pan/daemon.json`, mode 0600).

- read: [docs/api.md](docs/api.md)

plain `pan` opens host TUI (OpenTUI):

### TUI

- list:
  - ● live | ⠹ running | ◆ open elsewhere | ? waiting for you | ✓ marked.
  - each row shows its model; the name's background fills with the context use (purple, yellow from 50%, red from 80%).
- usage panel
- live transcript (no border)
- info line in the composer's top border (like the `sessions (N)` title): folder (`repo/worktree` in a worktree) + git branch `●` dirty `↑`ahead `↓`behind, the target and its state (`→ claude · <title> · ⠹ running 12s`, `→ 3 marked`), filter, last notice, `↓ new output · end` while scrolled up.
- composer
- status line: what has the keys (`list` / `groups` / `write`), `⚑ N waiting`, the selection as `[model · effort · 5h%:reset · week%]` (model fills with the context use; limits are its account's first two usage windows), `perm MODE`, key hints.
- typing sends to the marked / selected sessions.
- `→` / `enter` on a row writes to it, `←` in an empty composer (or `esc`) goes back to the list; a click selects a row or the composer.
- the box that has the keys takes the color of the status line's mode chip.
- `/` on the list starts a command, `ctrl+f` the filter, `shift+tab` steps `/perm` (ask → auto → full); the last two also work in the composer.

#### commands

- `?`: shows keys (`?`/`esc` to close)  
  `/new claude,codex,agy TEXT`: group with `permissions` from `/perm`
- `/handoff`: tbd
- `/consult`: tbd
- `/ask`: tbd
- `/img`: tbd
- `/cd`: tbd
- `/filter`: tbd
- `o`: opens the session in its own
  CLI.
- `/ask`: 1shot, markdown render
- `/version`: TUI + host version

#### prompts

selected session has prompt shown above input (max. 3-lines of detail):  
(`⚠ claude · <title> wants to run Bash`)

- opts work: (`/1 Allow /2 Deny`). `/1 /2 … /10 …` (or ctrl+y / ctrl+n) and `/answer TEXT` provides a free text answer.

sessions awaiting input shown below:  
(`profile · title, count`)

- `w` (or ctrl+g, also in the composer) jumps to the next prompt.
- also displayed with `⚑ N waiting`, and in terminals: `pan · N waiting`

`new prompt`: does the bell (unless focused)

#### composer

the placeholder indicates where message is sent:  
(`message claude · <title>`, `message 3 marked sessions`);

- pasted text keeps its lines, alt+enter adds a line, the composer supports max 4 rows.
- ↑ on the first line / ↓ on the last recall lines sent
- typing `/` suggests commands with descriptions
- tab completes commands

#### output/thinking

- tools collapse to a count, failed calls show first+last line, one line thinkings: `e` expands / collapses all of it for the selected session.
- groups: `G` toggles group view
  - `space` marks a group session for input
  - `enter` marks + opens composer
  - in the sessions view: `g` marks the selected session's group

#### layout/misc

- layout follows terminal size
- listing pane size equals it's rows (max. 42% of the screen)
- usage panel shrinks <130 columns, hides below 100
  - status line shows a one-line usage summary
- narrow lines drop parts by priority: status line keeps the mode chip + bracket, info line keeps target + notice
- `q` or `ctrl+c` quits

### dev

```sh
bun run lint && bun run fmt
bun test test/core.e2e.test.ts               # offline, fake providers
bun test test/tui.unit.test.ts test/tui.render.test.ts test/tui.pty.test.ts   # TUI: pure, in-process, PTY
PAN_LIVE=1 bun test test/live.e2e.test.ts # real CLIs, tiny prompts
bun run gen:codex                            # regenerate codex app-server types after a codex upgrade
```
