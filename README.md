# pan

my **claude** / **codex** / **antigravity** entrypoint.  
view/group/steer sessions, cross-agent handoffs, usage etc.

## install

```sh
curl -fsSL https://2p.gs/pan.sh | bash
```

### requirements

- [Bun](https://bun.sh)
- `claude`, `codex`, `agy` (signed-in)

pan drives ToS-compliant vendor interfaces:

- claude-code: stream-json
- openai-codex: app-server
- antigravity: acp

the MCP server `pan` provides:

`ask_agents`, `handoff`, `start_sessions`, `list_sessions`, `read_session`, `send_to_sessions`, `configure_session`, `wait_sessions`, `interrupt_session`, `release_session`.

**no credentials or agent loops** BUT **use at your own risk**, read: [docs/architecture](docs/architecture.md)

### examples

```sh
pan                                   # TUI
pan ls                                # list, latest first, short id
pan new -p claude,codex,agy -w "review src/parser.ts"     # group + watch (1-line/agent)
pan send g:1a2b3c4d "now write the tests"                 # follow-up to the whole group
pan send 019a2b3c "only you: fix the lint"                # or to one (any unique id prefix)
pan show 6fac96 -f                    # output + live follow (needs host)
pan pending                           # permit/prompt/option ids
pan answer 6fac96 p1 allow            # allow a thing
pan model 6fac96 opus                 # model / effort from the next turn (one session)
pan effort 6fac96 high
pan perm 6fac96 auto                  # permission mode of a running or stopped session; kept on resume
pan rename 6fac96 release notes       # name shown in lists instead of its text; no name clears it
pan config --write                    # then "worktree": "worktree" runs each new session in its own git worktree
pan run 6fac96 compact                # a session's own command / skill as a turn
pan handoff 6fac96 agy "execute this plan"               # handoff to another agent
pan consult 6fac96 codex,agy "is this design sound?"      # claude uses codex/agy as read-only consult
pan chestrator "split and implement feature X"            # orchestrator session coordinating workers (-p, -m, --max-agents, --no-wait)
pan usage                             # check usages
pan ask -p codex,claude "why is the sky blue"             # 1shots
pan img a red paper boat on a pond    # 1shot gfx -> ~/.pan/img (-p agy|openrouter)
pan open 019a2b3c                     # native cli
pan config                            # config with defaults filled in; --write saves it to ~/.pan/config.json
pan help                              # duping: `pan ls --help`
pan version                           # pan + running host version (also -v, --version)
pan kill                              # stop the host and its sessions
```

### info

`ls`: ● live | ▶ running | ? waiting for you | ◆ open in its CLI (in the foreground or the background) | · not attached

`ID`: a short unique native-id, interchangeable with `provider:id`

text for humans with colors (24-bit when `COLORTERM` is `truecolor` or `24bit`, fallback 256 colors). pipes are plaintext.

`NO_COLOR` turns color off

`FORCE_COLOR` forces it (`FORCE_COLOR=0` off)

scripts use `--json` (`ls`, `pending`, `profiles`, `groups`, `usage`)

session commands start a daemon (port 7433, logs `~/.pan/daemon.log`). also started by `pan serve`.

it keeps sessions alive when TUI/CLI is quit. only one daemon is needed. client authentication uses a per-start bearer token (`~/.pan/daemon.json`, mode 0600).

- read: [docs/api.md](docs/api.md), config: [docs/api.md#config](docs/api.md#config-panconfigjson-pan_home-to-move-it)

plain `pan` opens host TUI (OpenTUI):

### TUI

- list:
  - ● live | ⠹ running | ◆ open elsewhere | ? waiting for you | ✓ marked.
  - a row: age, profile, short id (as `pan` commands take it), the name or latest message (32 cells), folder (24 cells) flush right against the model at the row's end (against the end itself with no model); short of room the model goes first, then the id, then the folder; the name's background
    fills with the context use (purple, yellow from 50%, red from 80%). a claude transcript has no window size: pan
    uses the one it last saw for the session or its model. narrow lists drop the model first, then the folder, then
    the age.
  - a session started from another (a handoff, a claude sub-agent, a panchestrator worker) lists right under it, its message marked `↳`. orchestrator sessions carry `◈`. while a session is working (`running` / `waiting`), its title column shows live activity (e.g. `Editing app.ts`, `waiting: Bash`) and unselected working rows get a subtle tint; when idle it reverts to its name or latest message. a claude sub-agent goes by its description; its transcript opens like any session's but takes no messages.
- usage panel
- live transcript (no border)
- info line in the composer's top border (like the `sessions (N)` title, which also shows `shown/total · filter "…"` when filtered): `folder@branch` (`repo/worktree` in a worktree) `●` dirty `↑`ahead `↓`behind, the target (`→ claude · <title>`, `→ 3 marked`), last notice; at the right end `↓ new output · end` while scrolled up, then the target's state (`⠹ running 12s`).
- composer
- status line: what has the keys (`list` / `groups` / `write` / `panchestrator`), `⚑ N waiting`, the selection as `[model@effort · 5h%:reset · 7d%]` (model fills with the context use; limits are its account's first two usage windows), key hints. the permission mode sits right after the mode chip (`[ write ] auto [opus 5.5 …]`): the selected session's, else the one new sessions start in (or launch permissions while in `opt+p` panchestrator mode).
- typing sends to the marked / selected sessions.
- `→` / `enter` on a row writes to it, `←` in an empty composer (or `esc`) goes back to the list; a click selects a row or the composer.
- the box that has the keys takes the color of the status line's mode chip.
- `/` on the list starts a command, `ctrl+f` the filter, `shift+tab` steps `/perm` (ask → auto → full) for the selected session and new sessions; the last two also work in the composer.

#### commands

- `?`: shows keys (`?`/`esc` to close)  
  `/new claude,codex,agy TEXT`: group with `permissions` from `/perm`
- `opt+p` (`π`) / `/chestrator PROMPT`: launch a panchestrator session in the cwd (`opt+p` switches the composer to panchestrator mode with its own draft, `shift+tab` launch permissions, `opt+↑` / `opt+↓` (or `hyper+↑` / `hyper+↓`) the launch's max agents, `enter` launches & auto-expands workers, `esc` cancels)
- `/handoff`: tbd
- `/consult`: tbd
- `/ask [P1,P2] QUESTION`: read-only answers from the named profiles, else from `askProfile`, shown above the composer
  (the transcript stays), its markdown rendered: `ctrl+y` ok (dismisses it, deletes its session; also when pan
  quits), `opt+o` (`œ`) continue (lists its session), `opt+shift+o` (`Œ`) open (lists and selects it). opt+shift+o
  sent as meta is `ESC O`, which terminals use as a key prefix: it works typed as `Œ` or with the kitty protocol
- `/img PROMPT`: generates an image into `img.dir` via `img.provider` (`openrouter` or `agy`'s `image-generator` subagent)
- `/cd`: tbd
- `/rename [NAME]`: the selected session's name, shown in the list instead of its latest message; alone clears it
- `/filter` (`ctrl+f`): words combine. A profile or provider (`codex`, `work,agy`) keeps its sessions; an age keeps
  sessions active within it, its last unit included (`12h`: under 13 hours, `2d`: under 3 days; `m` `h` `d` `w`); quoted
  text (`"my phrase"`, `"--json"`) matches literally; a bare number keeps that many most recent sessions (their
  sub-sessions included; groups in the groups view), after the other words (`/filter codex 10`); the rest are words the name, title, latest message, folder or
  profile must all contain. `/filter codex 2d`. `--set-default agy 12h` applies a filter and saves it as `filter` in the
  config, so the list starts with it; `--clear-default` drops the saved one, `--clear` both. `/filter` alone clears the
  list's filter.
- `o`: opens the session in its own
  CLI.
- `O`: in Rex, opens it in its own CLI in a pane beside pan's (`pan open ID`), pan keeps running.
- `/model NAME`, `/effort LEVEL`: the selected session's model / reasoning effort from its next turn (one session per
  call; a group needs one per session). checked by the provider: claude `set_model` (effort: low…max), codex
  `model/list`, agy the session's config options.
- `/perm ask|auto|full`: the selected session's permission mode (running or not; kept when it resumes) and the
  mode new sessions start in.
- `/NAME ARGS`: one of the selected session's own commands or skills (claude slash commands, codex skills +
  `/compact`, agy commands), run as a turn; suggested after pan's own. `//NAME` sends it even when pan's own command
  has that name or the session doesn't list it.
- `/amphetamine [on|off]`: toggles keeping macOS awake via `caffeinate -dimsu` (and blocks lid-closed sleep via `pmset -a disablesleep 1/0` when a passwordless sudoers rule is configured, automatically restoring sleep on toggle-off or daemon exit/crash; `⚡ awake` / `⚡ awake+lid` in the status line; CLI: `pan amphetamine [on|off|status]`).
- `/version`: TUI + host version

#### prompts

selected session has prompt shown above input (max. 3-lines of detail; the info line under it names the session):  
(`⚠ run Bash`, `? Which database?`)

- opts work: (`/1 Allow ctrl+y /2 Deny ctrl+n`). `/1 /2 … /10 …`, the ctrl key next to an option, and
  `/answer TEXT` provides a free text answer.

sessions awaiting input shown below:  
(`profile · title, count`)

- `w` (or ctrl+g, also in the composer) jumps to the next prompt.
- also displayed with `⚑ N waiting`, and in terminals: `pan · N waiting`

`new prompt`: does the bell (unless focused)

terminals that answer the OSC 7501 query (Rex) get pan's status: `blocked` (permission or question, naming the
sessions), `working`, `error` (a failed turn), `done` once everything is quiet again.

#### composer

the info line above it names where a message is sent (`→ claude · <title>`, its state at the right end; `→ 3 marked`); the
composer itself stays empty (with no session, it suggests `/new`). a message to several sessions notes
`sent to N sessions`.

- pasted text keeps its lines, alt+enter adds a line, the composer supports max 4 rows.
- images: `ctrl+v` attaches the clipboard's image (a screenshot taken to the clipboard; macOS), and image files
  dropped on the terminal (or their absolute paths pasted) attach instead of going into the text. they show as
  `▣ name.png` above the composer and go with the next message, `/new` or `/ask`; `⌫` in an empty composer drops the
  last. other files dropped stay paths in the text, for the agent to read.
- ↑ on the first line / ↓ on the last recall lines sent
- typing `/` suggests commands with descriptions, the selected session's own after pan's
- tab completes commands, and after `/model ` / `/effort ` the selected session's models / its model's efforts
  (listed as you type)
- `opt+a` selects the whole draft: `opt+c` copies it, backspace clears it
- each session keeps its own unsent draft: selecting another session shows its draft, coming back restores yours
- `opt+j` / `opt+k` select the session below / above, `opt+h` / `opt+l` go back / forward through the sessions
  selected this run (the list too)
- `opt+-` expands / collapses the selected session's sub-agents (`-` in the list)

#### copy

- dragging over text (the transcript, say) selects it and copies it when you let go (OSC 52 clipboard write;
  some terminals need it allowed). `opt+c` copies a selection again.
- option keys work whether the terminal sends option as meta or types the Finnish Mac layout's character
  (opt+a ``, opt+c `ç`, opt+u `ü`, opt+j `√`, opt+k `ª`, opt+h `˛`, opt+l `ﬁ`, opt+o `œ`, opt+shift+o `Œ`, opt+p `π`, opt+- `–`).

#### output/thinking

- the work between messages collapses to its latest thought and a row per run of similar calls (`✓ Explored 3 files,
  1 search  a.ts · b.ts · TODO`, `✓ Ran 2 commands  make · ls`, `✓ Edited 1 file  plan.md`); a failed call shows its
  input and first+last lines. `e` expands / collapses every call and thought for the selected session.
- groups: `G` toggles group view
  - `space` marks a group session for input
  - `enter` marks + opens composer
  - in the sessions view: `g` marks the selected session's group

#### layout/misc

- layout follows terminal size
- listing pane size equals it's rows (max. 42% of the screen)
- usage panel shrinks <130 columns; below 100 it moves above the sessions, a source's windows side by side,
  wrapping under its label; window labels too long for the panel beside the list get their own row
  - `opt+u` steps: panel → a one-line summary in the sessions box's bottom border → no usage → panel. without rows
    for the panel, the summary goes to the border too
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
