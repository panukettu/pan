export type ProviderId = "claude" | "codex" | "agy";

/** ask: provider asks pan before acting. auto: provider's own auto/accept-edits mode. full: no prompts. */
export type PermissionMode = "ask" | "auto" | "full";

export type SessionState = "starting" | "idle" | "running" | "waiting" | "closed" | "error";

export interface ProviderStatus {
  provider: ProviderId;
  installed: boolean;
  version: string | null;
  profiles: { id: string; models: SessionModel[] }[];
}

export interface Profile {
  id: string;
  provider: ProviderId;
  model?: string;
  env?: Record<string, string>;
  args?: string[];
  /** claude only: its config dir (login, settings, sessions); `~/.claude` unless an isolated profile's own */
  config?: string;
  /** claude only: plugins disabled on worker and ephemeral sessions (`true` skips all enabled plugins; string[] skips matching names or ids) */
  skipWorkerPlugins?: boolean | string[];
}

export interface SessionInfo {
  /** `${provider}:${nativeId}` */
  id: string;
  provider: ProviderId;
  profile: string;
  nativeId: string;
  title: string;
  /** the name given with `rename`, which lists show instead of the title; null when unnamed */
  name: string | null;
  /** the latest user or agent message in one line; empty while unknown */
  lastMessage: string;
  cwd: string;
  updatedAt: number;
  state: SessionState;
  /** pan holds a live process for this session */
  attached: boolean;
  /** an interactive native CLI elsewhere has this session open */
  busyElsewhere: boolean;
  groupId: string | null;
  parentId: string | null;
  model: string | null;
  /** the reasoning effort the session runs at, as its provider names it */
  effort: string | null;
  context: ContextUse | null;
  /** the mode pan runs the session in; null for sessions pan never ran */
  permissions: PermissionMode | null;
  ephemeral: boolean;
  /** a transcript pan shows but can't send to: a Claude sub-agent's */
  transcriptOnly: boolean;
  /** a panchestrator session that coordinates worker sessions over MCP */
  orchestrator: boolean;
  /** orchestrators only: profiles the coordinator may spawn; null means all configured profiles */
  allowedProfiles?: string[] | null;
  archived: boolean;
  /** live one-line activity while the session is working; empty when idle or detached */
  status: string;
}

/** A command or skill a running session's agent offers; `runCommand` runs it as a turn. */
export interface SessionCommand {
  name: string;
  description: string;
  /** what to type after the name; empty when it takes nothing */
  hint: string;
}

/** A model a running session's agent can switch to; `configure` takes its name. */
export interface SessionModel {
  name: string;
  label: string;
  /** the model the session reports once it runs this one */
  id: string;
  /** the efforts it takes; empty when it takes none */
  efforts: string[];
}

/** How full a session's context window is, as its provider last reported it. */
export interface ContextUse {
  usedTokens: number;
  /** Total prompt tokens including cache reads and writes. */
  inputTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number;
  /** the model's window; null when the provider doesn't report it */
  windowTokens: number | null;
}

interface ItemBase {
  id: string;
  at: number;
}

export interface PlanStep {
  title: string;
  status: "pending" | ToolStatus;
}

export interface TaskChange {
  id?: string;
  title?: string;
  status?: PlanStep["status"] | "deleted";
}

export interface TextItem extends ItemBase {
  /** Another user message within the same provider turn. */
  steer?: true;
  plan?: PlanStep[];
  commentary?: boolean;
  kind: "user" | "assistant" | "reasoning";
  text: string;
}

export type ToolStatus = "running" | "done" | "failed";

/** What a tool call does, so a transcript can sum up a run of calls by kind. */
export type ToolAction = "read" | "search" | "edit" | "run" | "web" | "delegate" | "other";

export interface ToolItem extends ItemBase {
  plan?: PlanStep[];
  task?: TaskChange;
  kind: "tool";
  name: string;
  action: ToolAction;
  /** the input in one line */
  summary: string;
  /** what the call is about: the files it reads or edits, a pattern, a command, a URL */
  targets: string[];
  status: ToolStatus;
  exitCode?: number;
  output: string;
}

export interface NoticeItem extends ItemBase {
  kind: "notice";
  level: "info" | "error";
  text: string;
}

export type Item = TextItem | ToolItem | NoticeItem;

/** Markdown-lite as agents write it, parsed for terminal rendering. */
export type MdStyle = "plain" | "bold" | "italic" | "code" | "link";

export interface MdSpan {
  text: string;
  style: MdStyle;
  url?: string;
}

export type MdBlock =
  | { kind: "paragraph"; spans: MdSpan[] }
  | { kind: "heading"; level: number; spans: MdSpan[] }
  /** marker: "•" for -, * and + bullets, the number as written ("1.") for ordered items */
  | { kind: "item"; depth: number; marker: string; spans: MdSpan[] }
  | { kind: "quote"; spans: MdSpan[] }
  | { kind: "code"; lang: string; lines: string[] }
  | { kind: "rule" }
  | { kind: "blank" };

export type CodeBlock = Extract<MdBlock, { kind: "code" }>;

export type NamedStyle =
  | "bold"
  | "dim"
  | "italic"
  | "underline"
  | "red"
  | "green"
  | "yellow"
  | "magenta"
  | "cyan";

/** A 24-bit foreground, `#rrggbb`. */
export type Hex = `#${string}`;

/** How a terminal paints text; where colors conflict, the later one wins. */
export type Style = NamedStyle | Hex;

/** A run of styled text: the CLI paints it as ANSI, the TUI as a text chunk. */
export interface Segment {
  text: string;
  styles: Style[];
  url?: string;
}

/** The colors a terminal shows: none, the xterm 256-color palette, or 24-bit. */
export type ColorMode = "none" | "256" | "truecolor";

export type OptionKind = "allow" | "allow_always" | "deny" | "answer";

export interface PromptOption {
  id: string;
  label: string;
  kind: OptionKind;
}

/** Something a running session waits on: a permission request or a question. */
export interface PendingPrompt {
  id: string;
  sessionId: string;
  kind: "permission" | "question";
  title: string;
  detail: string;
  options: PromptOption[];
  at: number;
}

export interface UsageWindow {
  label: string;
  usedPercent: number;
  resetsAt: number | null;
}

export interface UsageReport {
  source: string;
  label: string;
  windows: UsageWindow[];
  /** free-form extra line, e.g. credit balance */
  note: string | null;
  error: string | null;
  fetchedAt: number;
}

export interface Group {
  id: string;
  sessionIds: string[];
  createdAt: number;
  title: string;
}

export interface TerminalCommand {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** names starting with these leave the spawner's own env before `env` is layered over it */
  clearPrefixes: string[];
}

/** Whether pan is keeping the host awake: off, idle-only (caffeinate), or lid-closed too (pmset disablesleep). */
export interface AmphetamineState {
  active: boolean;
  lidClosed: boolean;
}

export type PromptOutcome = "allowed" | "denied" | "cancelled";

export interface BootstrapSetup {
  copy: string[];
  commands: string[][];
}

export interface BootstrapProject {
  repo: string;
  path: string;
  setup: BootstrapSetup;
}

export type BootstrapRequest =
  | { action: "watch" }
  | { action: "approve" | "cancel"; id: string }
  | { action: "edit"; cwd: string; json?: string };

export interface SwarmHop {
  type: "swarm";
  kind: "spawn" | "send" | "steer" | "update" | "handoff";
  from: string;
  to: string;
}

export interface PlanEvent {
  type: "plan";
  sessionId: string;
  itemId: string;
  steps: PlanStep[];
}

export type PanEvent =
  | SwarmHop
  | { type: "bootstrap"; id: string; project: BootstrapProject | null }
  | { type: "shell"; id: string; chunk: string }
  | { type: "session"; session: SessionInfo }
  | { type: "followups"; sessionId: string; followups: Followups }
  | PlanEvent
  | { type: "item"; sessionId: string; item: Item; replayed?: true }
  | { type: "delta"; sessionId: string; itemId: string; text: string }
  | { type: "prompt"; prompt: PendingPrompt }
  | { type: "prompt_resolved"; sessionId: string; promptId: string; outcome?: PromptOutcome }
  | { type: "turn"; sessionId: string; phase: "started" | "ended"; error: string | null }
  | { type: "usage"; usage: UsageReport }
  | { type: "group"; group: Group }
  | { type: "amphetamine"; state: AmphetamineState }
  | { type: "experimental"; values: ExperimentalConfig }
  /** the commands a running session offers now, replacing those it offered before */
  | { type: "commands"; sessionId: string; commands: SessionCommand[] }
  /** the models a running session can switch to now, replacing those it offered before */
  | { type: "models"; sessionId: string; models: SessionModel[] }
  /** On `open`, `resync` means events were lost. On `disconnected`, `reason` explains why retries stopped. */
  | { type: "connection"; state: ConnectionState; resync?: boolean; reason?: string };

export type ConnectionState = "open" | "reconnecting" | "disconnected" | "closed";

export interface Input {
  text: string;
  /** absolute image paths */
  images?: string[];
}

export interface SessionQuery {
  limit?: number;
  /** a session listed even when it is older than the newest `limit` */
  keep?: string;
  provider?: ProviderId;
  cwd?: string;
  search?: string;
  /** only archived sessions, or only the rest; omitted lists both */
  archived?: boolean;
}

/** Text to find in the user and agent messages of listed sessions, whatever its case. */
export interface TranscriptQuery {
  query: string;
  provider?: ProviderId;
  cwd?: string;
  /** most hits returned (default 40, at most 200) */
  limit?: number;
}

/** A user or agent message that contains a search's text. */
export interface TranscriptHit {
  sessionId: string;
  provider: ProviderId;
  /** the session's name, else its title */
  title: string;
  cwd: string;
  kind: "user" | "assistant";
  /** when the message was written; 0 where the provider's store doesn't say */
  at: number;
  /** the message around the match, on one line */
  excerpt: string;
  /** the match within `excerpt` */
  start: number;
  end: number;
}

/** A profile to start; `all` stands for the three agents. Its first turn runs on the model and effort given. */
export interface StartAgent {
  profile: string;
  model?: string;
  effort?: string;
}

export interface ArenaStart {
  action: "start";
  cwd: string;
  prompt: string;
  agents: StartAgent[];
  parentId?: string;
}

export type ArenaDecision = { id: string; callerId?: string } & (
  | { action: "read"; versions?: string[] }
  | { action: "stop" }
  | { action: "pick"; winner: string | null }
);

export type ArenaRequest = ArenaStart | ArenaDecision;

export interface ArenaIdentity extends StartAgent {
  sessionId: string | null;
  branch: string;
  cwd: string;
}

export interface ArenaEntry {
  label: string;
  state: "running" | "idle" | "failed" | "stopped";
  reply: string;
  diff?: string;
  diffVersion?: string;
  cleanupError?: string;
  identity?: ArenaIdentity;
}

export interface ArenaSummary {
  id: string;
  prompt: string;
  revealed: boolean;
  winner: string | null;
}

export interface ArenaRun extends ArenaSummary {
  entries: ArenaEntry[];
}

/** A private Streamable HTTP endpoint on the daemon host, valid for one live session. */
export interface AppMcp {
  name: string;
  url: string;
  headers: Record<string, string>;
}

export interface StartRequest extends Input {
  agentOutput?: AgentOutput;
  /** One read-only agent with worktree none and permissions ask. */
  appMcp?: AppMcp;
  /** Instructions for this app MCP session. */
  systemPrompt?: string;
  agents: StartAgent[];
  cwd: string;
  /** default: the parent's mode when `parentId` is set, else the config's */
  permissions?: PermissionMode;
  title?: string;
  /** the session starting these; a `bridge:<token>` id resolves to it */
  parentId?: string;
  /** overrides config / orchestrator worktree mode (`"none"` runs in `cwd` directly) */
  worktree?: WorktreeMode;
  /** run read-only (no edits); defaults `worktree` to `"none"` unless explicitly set */
  readOnly?: boolean;
}

export interface StartResult {
  group: Group | null;
  sessions: SessionInfo[];
  /** one line per profile that failed to start */
  errors: string[];
}

export interface QueuedMessage extends Input {
  id: string;
}

export interface Followups {
  canSteer: boolean;
  messages: QueuedMessage[];
  paused: string | null;
}

export type QueueUpdate =
  | { id: string; action: "resume" }
  /** `steer` sends it into the running turn */
  | { id: string; messageId: string; action: "remove" | "up" | "down" | "steer" }
  | { id: string; messageId: string; action: "edit"; text: string };

export type Delivery = "queue" | "steer";

export interface SendRequest extends Input {
  agentOutput?: AgentOutput;
  /** Omit for direct provider delivery. */
  delivery?: Delivery;
  ids: string[];
  /** calling session (`bridge:<token>` or id); a child it messages reports the result back */
  callerId?: string;
}

/** A session's model, reasoning effort and permission mode for its next turns; a field left out stays as it is. */
export interface SessionSettings {
  model?: string;
  effort?: string;
  permissions?: PermissionMode;
}

export interface CommandRequest {
  id: string;
  /** a name from the session's commands, without the slash */
  name: string;
  args?: string;
}

export interface ConfigureRequest extends SessionSettings {
  id: string;
  /** orchestrators only: worker profiles this coordinator may spawn */
  allowedProfiles?: string[];
}

export interface RenameRequest {
  id: string;
  /** empty clears the name */
  name: string;
}

export interface ArchiveRequest {
  ids: string[];
  archived: boolean;
}

export interface CurateRequest {
  /** the sessions, as `/filter` matches them (`all`: every unarchived one); ignored when `ids` is given */
  filter: string;
  ids?: string[];
  /** enables filing with the classifier. Levels 1 and 2 use these existing labels and allow new ones */
  categories?: string[];
  /** session IDs to name only, skipping category prompt and classifier */
  skipCategoryIds?: string[];
}

export interface CurateEntry {
  id: string;
  name: string | null;
  /** the chosen label, or null when filing was skipped, failed or found no match */
  category: string | null;
  error: string | null;
}

export interface CurateResult {
  entries: CurateEntry[];
}

export interface EnhanceRequest {
  draft: string;
  cwd: string;
}

export interface AnswerRequest {
  sessionId: string;
  promptId: string;
  optionId: string;
  text?: string;
}

export type HandoffWorkers = "none" | "same-profile" | "all";

export interface HandoffRequest {
  agentOutput?: AgentOutput;
  from: string;
  to: string;
  instruction: string;
  permissions?: PermissionMode;
  workers?: HandoffWorkers;
}

export interface ConsultRequest {
  id: string;
  profiles: string[];
  question: string;
  /** share the source's conversation with them (default true); without it they get the bare question */
  context?: boolean;
  /** send the collected answers back into the source session as a user message */
  deliver: boolean;
  /** the source's running turn waits on it: cancel when that turn ends or the session detaches */
  withTurn?: boolean;
}

export interface AskRequest extends Input {
  /** the config's askProfile when absent */
  profile?: string;
  cwd: string;
  /** the answer's session is saved, unlisted until `keep(id)` */
  keep?: boolean;
  /** WebSocket only. Discard a saved answer if the socket drops the reply. */
  discardIfUndelivered?: boolean;
  /** text files whose contents are appended to the prompt */
  files?: string[];
}

export interface AskResult {
  profile: string;
  ok: boolean;
  text: string;
  /** the saved session of an ask with `keep` */
  id?: string;
}

export interface ImgRequest {
  prompt: string;
  /** overrides `img.provider` */
  provider?: ImgProvider;
  /** OpenRouter model ids; defaults to the config's img.model */
  models?: string[];
  dir?: string;
  aspectRatio?: string;
}

export interface ImgResult {
  model: string;
  path: string | null;
  error: string | null;
}

export interface OrchestrateRequest extends Input {
  agentOutput?: AgentOutput;
  cwd: string;
  profile?: string;
  model?: string;
  effort?: string;
  permissions?: PermissionMode;
  maxAgents?: number;
  allowedProfiles?: string[];
}

export type WaitMode = "any" | "all";

export interface WaitRequest {
  ids: string[];
  mode?: WaitMode;
  timeoutSec?: number;
  /** calling session (`bridge:<token>` or id); aborting its turn cancels the wait */
  callerId?: string;
}

export interface WaitEntry {
  /** how many turns in a row only updates from other machines set off, this one included */
  chain?: number;
  id: string;
  profile: string;
  state: SessionState;
  attached: boolean;
  reply: string;
  error: string | null;
  prompt: string | null;
}

export interface OrchestratorPolicy {
  maxAgents: number;
  allowedProfiles: string[] | null;
  worktree: WorktreeMode;
}

export interface InterruptOptions {
  /** also interrupt attached descendants that are starting, running or waiting when the target is an orchestrator (default false) */
  cascade?: boolean;
}

export interface WaitResult {
  entries: WaitEntry[];
  timedOut: boolean;
  /** true when a new message arrived for the waiting session and ended the wait early */
  interrupted?: boolean;
}

export interface SessionDetail {
  followups?: Followups;
  session: SessionInfo;
  items: Item[];
  prompts: PendingPrompt[];
  /** what the session offers while pan runs it; empty otherwise */
  commands: SessionCommand[];
  models: SessionModel[];
}

export interface FolderRequest {
  cwd: string;
  path: string;
}

export interface FolderEntry {
  name: string;
  directory: boolean;
}

export interface FileChange {
  path: string;
  kind: "staged" | "unstaged" | "untracked";
  status: string;
}

export interface PreviewRequest extends FolderRequest {
  kind: "file" | FileChange["kind"];
}

/** A commit a session's branch holds beyond the commit it started from. */
export interface BranchCommit {
  id: string;
  subject: string;
}

/** A file the branch's commits changed, by its path in the repository. */
export type BranchFile = Pick<FileChange, "path" | "status">;

/** A session's committed work: its worktree branch against `baseCommit`, newest commit first. */
export interface BranchReview {
  branch: string;
  base: string;
  baseCommit: string;
  /** false once the worktree is removed: the branch is what is left to look at */
  checkedOut: boolean;
  commits: BranchCommit[];
  files: BranchFile[];
}

/** One commit's patch, or one file's across the whole branch. */
export type BranchDiffRequest = { id: string } & ({ commit: string } | { path: string });

/** A working tree as `git status` reports it. */
export interface GitInfo {
  /** the branch, or a short commit id when detached */
  branch: string;
  dirty: boolean;
  upstream: boolean;
  ahead: number;
  behind: number;
}

export interface HostInfo {
  protocol: number;
  capabilities: string[];
  homeDir: string;
  username: string;
  permissions: PermissionMode;
  panchestrator: PanchestratorConfig;
  experimental: ExperimentalConfig;
}

export interface ResolveDirRequest {
  path: string;
  base?: string;
}

export interface ShellRequest {
  id?: string;
  command: string;
  cwd: string;
}

export interface ShellResult {
  command: string;
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  cancelled: boolean;
}

export interface RemoteHost {
  alias: string;
  homeDir: string;
  username: string;
}

/** The whole surface a UI needs. Implemented in-process by the core and remotely by the client. */
export interface PanApi {
  hostInfo: () => Promise<HostInfo>;
  resolveDir: (req: ResolveDirRequest) => Promise<string>;
  listFiles: (cwd: string) => Promise<string[]>;
  listFolder: (req: FolderRequest) => Promise<FolderEntry[]>;
  fileChanges: (cwd: string) => Promise<FileChange[] | null>;
  previewFile: (req: PreviewRequest) => Promise<string>;
  /** the commits of a session's worktree branch, read without a checkout; null without such a branch */
  branchReview: (id: string) => Promise<BranchReview | null>;
  branchDiff: (req: BranchDiffRequest) => Promise<string>;
  gitStatus: (cwd: string) => Promise<GitInfo | null>;
  shell: (req: ShellRequest) => Promise<ShellResult>;
  cancelShell: (id: string) => Promise<boolean>;
  sessions: (query?: SessionQuery) => Promise<SessionInfo[]>;
  /** messages containing the query, newest session first, a few per session */
  searchTranscripts: (query: TranscriptQuery) => Promise<TranscriptHit[]>;
  detail: (id: string) => Promise<SessionDetail>;
  arena: (req: ArenaRequest) => Promise<ArenaRun>;
  arenas: (callerId?: string) => Promise<ArenaSummary[]>;
  start: (req: StartRequest) => Promise<StartResult>;
  orchestrate: (req: OrchestrateRequest) => Promise<SessionInfo>;
  wait: (req: WaitRequest, signal?: AbortSignal) => Promise<WaitResult>;
  send: (req: SendRequest) => Promise<void>;
  updateQueue: (req: QueueUpdate) => Promise<void>;
  interrupt: (id: string, options?: InterruptOptions) => Promise<void>;
  configure: (req: ConfigureRequest) => Promise<void>;
  rename: (req: RenameRequest) => Promise<void>;
  archive: (req: ArchiveRequest) => Promise<string[]>;
  curate: (req: CurateRequest) => Promise<CurateResult>;
  enhance: (req: EnhanceRequest) => Promise<string>;
  runCommand: (req: CommandRequest) => Promise<void>;
  answer: (req: AnswerRequest) => Promise<void>;
  release: (id: string) => Promise<void>;
  handoff: (req: HandoffRequest) => Promise<SessionInfo>;
  consult: (req: ConsultRequest) => Promise<AskResult[]>;
  ask: (req: AskRequest) => Promise<AskResult>;
  /** lists the saved session of an ask made with `keep` */
  keep: (id: string) => Promise<void>;
  /** deletes the saved session of an ask made with `keep`; where the provider can't, it stays unlisted */
  discard: (id: string) => Promise<void>;
  img: (req: ImgRequest) => Promise<ImgResult[]>;
  usage: (refresh?: boolean) => Promise<UsageReport[]>;
  profiles: () => Promise<Profile[]>;
  providerStatus: () => Promise<ProviderStatus[]>;
  updateProvider: (provider: ProviderId) => Promise<ProviderStatus>;
  groups: () => Promise<Group[]>;
  pending: () => Promise<PendingPrompt[]>;
  terminal: (id: string) => Promise<TerminalCommand>;
  amphetamine: (active?: boolean) => Promise<AmphetamineState>;
  /** the host's `/settings` values, the given ones changed first (for this run; the config file is the caller's) */
  settings: (patch?: Partial<HostSettings>) => Promise<HostSettings>;
  /** removes clean, unused pan worktrees and branches already merged into their base */
  pruneWorktrees: () => Promise<PruneResult>;
  /** what `pruneWorktrees` would return now, without changing anything */
  previewPrune: () => Promise<PruneResult>;
  bootstrap: (request: BootstrapRequest) => Promise<BootstrapProject | null>;
  /** the models each profile offered when it last ran */
  catalog: () => Promise<ModelCatalogMap>;
  /** typed answers about a state from TypeSafe's Jev (needs `TYPESAFE_API_KEY`) */
  classify: (req: ClassifyRequest) => Promise<ClassifyResult>;
  /** web search via the configured primary provider (`web.provider`: Exa or Z.AI) with fallback */
  webSearch: (req: WebSearchRequest, signal?: AbortSignal) => Promise<WebToolResult>;
  /** fetch webpage content via the configured primary provider (`web.provider`: Exa or Z.AI) with fallback */
  webReader: (req: WebReaderRequest, signal?: AbortSignal) => Promise<WebToolResult>;
  /** tools discovered from configured `mcpServers` relays */
  mcpTools: (signal?: AbortSignal) => Promise<McpRelayTool[]>;
  /** invoke a tool on a configured `mcpServers` relay */
  mcpCall: (req: McpRelayCallRequest, signal?: AbortSignal) => Promise<McpRelayCallResult>;
  /** configured MCP servers (secrets masked) with env readiness; optional patch updates them live */
  mcpServers: (patch?: McpServersPatch) => Promise<McpServerStatus[]>;
  mcpOAuth: (input: McpOAuthRequest) => Promise<McpOAuthResult>;
  version: () => Promise<string>;
}

export type PanMethod = keyof PanApi;

/** Text a classifier reads: plain, or structured when it has labelled parts. */
export type ClassifyText = string | Record<string, unknown> | unknown[] | null;

/** A typed question for TypeSafe's Jev: pick one choice, score on ordered levels, or a yes/no ("noul") probability. */
export type ClassifyQuestion =
  | { type: "choice"; instructions?: ClassifyText; criteria: Record<string, ClassifyText> }
  | { type: "score"; instructions?: ClassifyText; criteria: ClassifyText[] }
  | {
      type: "noul";
      instructions?: ClassifyText;
      criteria?: { true: ClassifyText; false: ClassifyText } | null;
    };

export interface ClassifyRequest {
  /** what the questions are about: text, or an object with named parts */
  state: unknown;
  questions: Record<string, ClassifyQuestion>;
  /** the config's `classifierModel` unless given */
  model?: string;
}

export type ClassifyAnswer =
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | {
      type: "score";
      /** the probability-weighted level: it may fall between two */
      score: number;
      confidence: number;
      legend: Record<string, unknown>;
      probabilities: Record<string, number>;
    }
  | { type: "noul"; /** the probability of yes */ noul: number };

export interface ClassifyResult {
  /** the versioned model that answered */
  model: string;
  answers: Record<string, ClassifyAnswer>;
  usage: { inputTokens: number; outputTokens: number };
}

export type Listener = (event: PanEvent) => void;

export interface PanClient extends PanApi {
  latencyMs: () => number | null;
  disconnect?: (reason?: string) => void;
  reconnect?: () => void;
  subscribe: (listener: Listener) => () => void;
  close: () => void;
}

/** The session methods agents here may call on another machine's pan. */
export type PeerMethod =
  | "resolveDir"
  | "start"
  | "sessions"
  | "detail"
  | "send"
  | "wait"
  | "interrupt"
  | "configure"
  | "release";

/** Session ids are the remote pan's own; `parentId` and `callerId` stay here. */
export type PeerApi = Pick<PanApi, PeerMethod>;

/** The pans in `config.remoteHosts`, dialed over SSH on first use. */
export interface Peers {
  hosts: readonly string[];
  api: (host: string, callerId: string, signal?: AbortSignal) => Promise<PeerApi>;
  dispose: () => void;
}

export interface PeerParent {
  id: string;
  permissions: PermissionMode;
}

export interface PeerWait {
  /** aborts when the waiting session's turn ends */
  turn: AbortSignal;
  /** aborts when a message reaches the waiting session */
  wake: AbortSignal;
  leave: () => void;
}

/** What the core here asks about the sessions its own follow on one other machine, written `HOST/ID`. */
export interface PeerWork {
  /** what a session here wasn't told yet, as it stands now */
  news: (parentId: string) => WaitEntry[];
  /** drops those of `news` that got there */
  told: (entries: WaitEntry[]) => void;
  /** whether a session here has news coming */
  owes: (parentId: string) => boolean;
  /** for a session here that is gone */
  dropParent: (parentId: string) => void;
}

/** What peers need of the core here; it tracks one `PeerWork` per machine. */
export interface PeerParents {
  trackPeers: (work: PeerWork) => void;
  /** the caller, or an error if it may not use other machines */
  peerParent: (callerId: string) => PeerParent;
  peerWait: (parentId: string) => PeerWait;
  /** there may be `news` to deliver */
  peerNews: (parentId: string) => void;
}

export interface RpcRequest<M extends PanMethod = PanMethod> {
  id: number;
  method: M;
  params: Parameters<PanApi[M]>;
}

/** Which events a remote client receives: every one, none, or those of these session ids plus global ones. */
export type EventFilter = "all" | "none" | string[];

export interface Endpoint {
  url: string;
  token: string;
  close?: () => void;
}

export type EndpointResolver = (signal?: AbortSignal) => Promise<Endpoint>;

export interface ConnectOptions {
  /** Defaults to all events. */
  events?: EventFilter;
  /** Runs on each new socket before it accepts application calls. */
  verify?: (api: PanApi) => Promise<void>;
}

export type McpHandler = (request: Request, sessionToken: string) => Promise<Response>;

export interface AhpSocket {
  send: (data: string) => number;
  close: (code?: number, reason?: string) => void;
}

export interface ClientToolBridge {
  list: (sessionToken: string) => McpRelayTool[];
  call: (
    sessionToken: string,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<McpRelayCallResult>;
}

export interface AhpHandler {
  clientTools?: ClientToolBridge;
  open: (socket: AhpSocket) => void;
  message: (socket: AhpSocket, raw: string) => void;
  close: (socket: AhpSocket) => void;
  dispose: () => void;
}

export interface ServeOptions {
  ahp?: AhpHandler;
  ahpToken?: string;
  /** required as `Authorization: Bearer <token>` or the `pan.bearer.<token>` WebSocket subprotocol */
  token: string;
  /** app-level heartbeat period (default 10 s); clients drop a socket after three silent periods */
  heartbeatMs?: number;
  /** optional Streamable HTTP MCP handler mounted at `/mcp` */
  mcp?: McpHandler;
  mcpToken?: string;
}

/** Position in the server's event stream: `epoch` changes when the core restarts, `seq` counts its events. */
export interface StreamCursor {
  epoch: string;
  seq: number;
}

/** First frame on every socket. `seq` is where the client resumes; replayed events follow unless `resync`. */
export interface StreamHello extends StreamCursor {
  appMcp?: boolean;
  resync: boolean;
  heartbeatMs: number;
}

export type RpcResponse =
  | { id: number; result: unknown }
  | { id: number; error: string }
  | { event: PanEvent; seq: number }
  | { hello: StreamHello }
  /** the stream's current seq: every earlier event for this socket was already sent */
  | { heartbeat: number };

/** `<home>/daemon.json`, written by the serving process. */
export interface DaemonInfo {
  port: number;
  pid: number;
  token: string;
  home: string;
}

/* ---------- core <-> driver ---------- */

export interface NativeSession {
  nativeId: string;
  title: string;
  /** the latest user or agent message in one line; empty when the listing doesn't tell */
  lastMessage: string;
  cwd: string;
  updatedAt: number;
  model: string | null;
  effort: string | null;
  context: ContextUse | null;
  busyElsewhere: boolean;
  /** Claude only: the config dir holding the session, so it maps back to the profile using that dir. */
  configDir?: string;
  /** Claude only: the session a sub-agent ran in; a sub-agent's transcript takes no messages. */
  parent?: string;
}

/** What a driver looks for in its saved sessions, newest first. */
export interface NativeSearch {
  /** matches the text, whatever its case */
  pattern: RegExp;
  text: string;
  nativeIds: string[];
  /** Sessions whose first user turn can carry a hidden coordinator prompt. */
  orchestrators?: ReadonlySet<string>;
  /** most messages returned */
  limit: number;
}

/** A saved message that contains a search's text. */
export interface NativeMatch extends Pick<TranscriptHit, "kind" | "at"> {
  nativeId: string;
  text: string;
}

export type DriverEvent =
  | { type: "plan"; steps: PlanStep[] }
  | { type: "item"; item: Item; compacted?: true }
  | { type: "delta"; itemId: string; text: string }
  | { type: "prompt"; prompt: Omit<PendingPrompt, "sessionId"> }
  | { type: "prompt_resolved"; promptId: string; outcome?: PromptOutcome }
  | { type: "turn"; phase: "started" | "ended"; error: string | null; interrupted?: boolean }
  | {
      type: "meta";
      title?: string;
      model?: string;
      /** null: the model runs with no effort setting */
      effort?: string | null;
      context?: ContextUse;
      permissions?: PermissionMode;
    }
  | { type: "commands"; commands: SessionCommand[] }
  | { type: "models"; models: SessionModel[] }
  | { type: "usage"; usage: UsageReport }
  | { type: "exit"; error: string | null };

export type DriverSink = (event: DriverEvent) => void;

export type DriverPrompt = Omit<PendingPrompt, "sessionId">;

/** One question of a provider's multi-question request; drivers ask them as one prompt each, in turn. */
export interface Question {
  question: string;
  header: string;
  /** option labels */
  options: string[];
}

export interface McpBridge {
  url: string;
  headers: Record<string, string>;
  /** MCP tool guidance for bridged sessions */
  instructions: string;
}

export interface OpenOptions {
  appMcp?: AppMcp;
  appSignal?: AbortSignal;
  cwd: string;
  profile: Profile;
  resume: string | null;
  permissions: PermissionMode;
  bridge: Pick<McpBridge, "url" | "headers"> | null;
  /** Instructions for this open, independent of the MCP connection. */
  systemPrompt?: string;
  ephemeral: boolean;
  readOnly: boolean;
  worker?: boolean;
  model: string | null;
}

export interface PreparedPrompt {
  input: Input;
  delivered?: () => void;
}

export interface Handle {
  /** A driver with its own queue prepares a prompt only when it reaches the provider. */
  enqueue?: (input: Input, prepare: () => PreparedPrompt) => Promise<void>;
  nativeId: string;
  send: (input: Input) => Promise<void>;
  steer?: (input: Input) => Promise<void>;
  canSteer?: () => boolean;
  interrupt: () => Promise<void>;
  configure: (settings: SessionSettings) => Promise<void>;
  /** runs one of the commands the driver reported, as a turn */
  runCommand: (name: string, args: string) => Promise<void>;
  answer: (promptId: string, optionId: string, text?: string) => Promise<void>;
  close: () => Promise<void>;
}

export type NativeListMode = "storeOnly" | "withFallback";

export interface Driver {
  provider: ProviderId;
  list: (mode?: NativeListMode) => Promise<NativeSession[]>;
  history: (nativeId: string, cwd: string) => Promise<Item[]>;
  /** reads the provider's store directly, without starting its CLI */
  search: (search: NativeSearch) => Promise<NativeMatch[]>;
  open: (opts: OpenOptions, sink: DriverSink) => Promise<Handle>;
  usage: (profile: Profile, refresh?: boolean) => Promise<UsageReport>;
  terminal: (nativeId: string, profile: Profile) => string[];
  /** deletes a saved session; null where the provider can't */
  remove: ((nativeId: string, profile: Profile) => Promise<void>) | null;
  dispose: () => Promise<void>;
}

/* ---------- config ---------- */

/** `openrouter`: OpenRouter image-output models; `agy`: an ephemeral Antigravity session using `image-generator`. */
export type ImgProvider = "openrouter" | "agy";

export interface ImgConfig {
  provider: ImgProvider;
  model: string;
  dir: string;
  aspectRatio?: string;
}

/** `exa`: Exa MCP (`EXA_API_KEY`); `zai`: Z.AI Coding Plan MCP (`ZAI_API_KEY`). */
export type WebProvider = "exa" | "zai";

export interface WebConfig {
  provider: WebProvider;
}

export type WebRecency = "oneDay" | "oneWeek" | "oneMonth" | "oneYear" | "noLimit";
export type WebLocation = "us" | "cn";
export type WebReturnFormat = "markdown" | "text";

export interface WebSearchRequest {
  query: string;
  objective?: string;
  numResults?: number;
  domain?: string;
  recency?: WebRecency;
  location?: WebLocation;
  provider?: WebProvider;
}

export interface WebReaderRequest {
  urls: string[];
  maxCharacters?: number;
  offset?: number;
  returnFormat?: WebReturnFormat;
  provider?: WebProvider;
}

export interface WebToolResult {
  provider: WebProvider;
  text: string;
}

export interface McpOAuthConfig {
  clientId: string;
  /** Reference to a host environment variable. */
  clientSecret?: string;
  authorizationUrl: string;
  tokenUrl: string;
  scopes: string[];
  redirectPort?: number;
}

export interface McpOAuthStatus {
  state: "disconnected" | "pending" | "connected" | "error";
  error?: string;
}

export interface McpOAuthRequest {
  server: string;
  action: "login" | "logout";
}

export interface McpOAuthResult {
  /** Open in a browser on the same machine as the host. */
  url?: string;
}

export interface HttpMcpRelay {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
}

export interface StdioMcpRelay {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export type McpRelayConfig = HttpMcpRelay | StdioMcpRelay;

export interface McpContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface McpRelayTool {
  /** exposed name in pan's MCP server: `<server>__<tool>` */
  name: string;
  server: string;
  tool: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpRelayCallRequest {
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
}

export interface McpRelayCallResult {
  content: McpContentBlock[];
  isError?: boolean;
}

/** Masked MCP server entry as shown in settings UIs, with live env readiness. */
export interface McpServerStatus {
  name: string;
  config: McpRelayConfig;
  oauth?: McpOAuthStatus;
  /** true for built-in web backends (`exa`, `zai-search`, `zai-reader`) */
  builtin: boolean;
  /** true for custom servers or built-in servers overridden from their default */
  custom: boolean;
  /** `$VAR` / `${VAR}` names referenced by the config that are currently unset on the host */
  missingEnv: string[];
}

/** Upsert or remove named entries in `mcpServers` (`null` deletes a custom entry or resets a default one). */
export type McpServersPatch = Record<string, McpRelayConfig | null>;

/** `none`: new sessions run in the folder they are started in; `worktree`: each in a git worktree of its own. */
export type WorktreeMode = "none" | "worktree";

/** When a session's worktree is removed, unless it has changes. */
export interface WorktreeCleanup {
  release: boolean;
  /** archiving also releases the sessions, unless one of them still works */
  archive: boolean;
}

/** A session's worktree: a branch off `base` at `baseCommit`, checked out at `path` beside the `repo` it came from. */
export interface Worktree {
  repo: string;
  path: string;
  /** the session's folder: `path`, or the same subfolder of it the session was started from */
  cwd: string;
  branch: string;
  base: string;
  baseCommit: string;
}

export interface PruneResult {
  removed: string[];
  kept: number;
}

export type AgentOutput = "default" | "compact" | "task-list";

/** How the TUI lays out its composer; "classic" keeps the info line in the top border and the status line under it. */
export type ComposerStyle =
  | "classic"
  | "docked"
  | "docked-chips"
  | "docked-tinted"
  | "docked-borders"
  | "chips-border"
  | "chips-toolbar"
  | "chips-soft";

/** The side of the composer the pan mascot sits on. */
export type PanLocation = "left" | "right";

export interface PanchestratorConfig {
  profile: string;
  model?: string;
  effort?: string;
  permissions?: PermissionMode;
  maxAgents: number;
  allowedProfiles?: string[];
  worktree: WorktreeMode;
}

export interface HandymanConfig {
  profile: string;
  model?: string | null;
  effort?: string;
}

/** Prompt text pan's own model runs follow; the context it adds stays out of it. */
export interface InstructionsConfig {
  compact: string;
  /** how `curate` names a session: its reply's first line (bar a `category:` line) is the name */
  curator: string;
  /** system instructions for the initial `ask` or `consult` answer, empty to omit */
  ask: string;
  /** opens a `consult` prompt, before the source session's transcript */
  consult: string;
  /** the `consult` question when none is given */
  consultQuestion: string;
  /** opens a `handoff` prompt, before the source session's transcript */
  handoff: string;
  /** the `handoff` task when none is given */
  handoffTask: string;
  /** how the handyman summarizes older turns that exceed handoffChars */
  handoffSummary: string;
  /** system instructions for child sessions, including read-only workers */
  worker: string;
  /** coordinator instructions added to the system prompt on start, handoff, and resume */
  orchestrator: string;
  /** added to `orchestrator` when workers run in worktrees */
  orchestratorWorktree: string;
  /** added to `orchestrator` when workers share the working folder */
  orchestratorShared: string;
  /** how `enhance` rewrites a draft; the draft follows it */
  enhance: string;
  /** the question curate's classifier answers, choosing among the categories (or none) for a session */
  category: string;
  /** how Agy generates an image before Pan adds the brief and output path */
  image: string;
  /** MCP tool guidance. An empty string leaves coordinator and worker instructions in place. */
  bridge: string;
}

export type SessionBackgrounds = Record<
  "category" | "active" | "inactive" | "selected",
  Hex | "none"
>;

export interface ExperimentalConfig {
  arena: boolean;
  mascotReactions: boolean;
  swarmMap: boolean;
}

export interface Config {
  home: string;
  port: number;
  bridge: boolean;
  permissions: PermissionMode;
  askProfile: string;
  /** how often the TUI re-reads the session list, for sessions started outside pan */
  listRefreshMs: number;
  profiles: Profile[];
  img: ImgConfig;
  web: WebConfig;
  experimental: ExperimentalConfig;
  /** MCP servers pan relays to its sessions, by name; their tools show as `<name>__<tool>` */
  mcpServers: Record<string, McpRelayConfig>;
  /** SSH aliases of the machines whose pan agents here may start sessions on */
  remoteHosts: string[];
  panchestrator: PanchestratorConfig;
  handyman: HandymanConfig;
  instructions: InstructionsConfig;
  handoffChars: number;
  /** most characters of the source session's transcript a consult (or `ask_agents` with context) carries */
  consultChars: number;
  /** context use (%) at which a finished turn is followed by the agent's own `/compact`; null leaves it to the agent */
  compactAt: number | null;
  /** the TypeSafe model `classify` and curate's category pick run on */
  classifierModel: string;
  categorizationLevel: 0 | 1 | 2;
  worktree: WorktreeMode;
  worktreeCleanup: WorktreeCleanup;
  /** extra browser origins the server accepts besides loopback, e.g. `views://` (a bare `scheme://` matches any) */
  allowedOrigins?: string[];
  /** the TUI's session-list filter at start, as `/filter` takes it */
  filter?: string;
  sessionBackgrounds: SessionBackgrounds;
  composerStyle: ComposerStyle;
  panLocation: PanLocation;
  /** the TUI draws a bar in the provider's color left of each reply */
  assistantBorder: boolean;
  agentOutput: AgentOutput;
  /** what Enter does with a message while a turn runs */
  midTurn: Delivery;
}

/** The config values `/settings` changes that only the TUI reads: they are this machine's. */
export type LocalSettings = Pick<
  Config,
  "composerStyle" | "panLocation" | "listRefreshMs" | "assistantBorder" | "agentOutput" | "midTurn"
>;

export type ExperimentalSettings = Record<`experimental.${keyof ExperimentalConfig}`, boolean>;

/** Those the host applies as it runs; a nested key is written `parent.key`. */
export type GeneralSettings = Pick<
  Config,
  | "worktree"
  | "permissions"
  | "askProfile"
  | "handoffChars"
  | "consultChars"
  | "compactAt"
  | "categorizationLevel"
> & {
  "worktreeCleanup.release": boolean;
  "worktreeCleanup.archive": boolean;
  "img.provider": ImgProvider;
  /** null: no fixed aspect ratio */
  "img.aspectRatio": string | null;
  "web.provider": WebProvider;
  "handyman.profile": string;
  "handyman.model": string | null;
  "handyman.effort": string | null;
  "panchestrator.profile": string;
  /** null: the profile's default model */
  "panchestrator.model": string | null;
  /** null: the model's default effort */
  "panchestrator.effort": string | null;
  /** null: inherit `permissions` */
  "panchestrator.permissions": PermissionMode | null;
  "panchestrator.maxAgents": number;
  "panchestrator.worktree": WorktreeMode;
};

export type HostSettings = GeneralSettings & ExperimentalSettings;

/** The models each profile last offered, by profile id. */
export type ModelCatalogMap = Record<string, SessionModel[]>;

/** The config values the TUI's `/settings` shows and changes. */
export type Settings = LocalSettings & HostSettings;

/** Keys the TUI and desktop write to the config file. */
export type ConfigPatch = Partial<Settings> & {
  filter?: string | null;
  mcpServers?: McpServersPatch;
};
