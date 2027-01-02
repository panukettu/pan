import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import nodePath from "node:path";

import { parseJson, wire } from "../shared/wire.ts";
import type {
  ContextUse,
  Group,
  OrchestratorPolicy,
  PermissionMode,
  PlanEvent,
  PullRequestRef,
  Worktree,
} from "../types.ts";

export interface SessionMeta {
  id: string;
  cwd: string | null;
  profile: string;
  groupId: string | null;
  parentId: string | null;
  ephemeral: boolean;
  createdAt: number;
  /** the mode pan last ran the session with; null for sessions it never ran */
  permissions: PermissionMode | null;
  orchestrator: boolean;
  readOnly?: boolean;
  appBound?: boolean;
  policy?: OrchestratorPolicy | null;
}

const OUTPUT_STATES = ["off", "active", "stale"] as const;
type OutputState = (typeof OUTPUT_STATES)[number];
export type OutputMode = "compact" | "task-list";

const OUTPUT_COLUMN: Record<OutputMode, "compact_output" | "task_list_output"> = {
  compact: "compact_output",
  "task-list": "task_list_output",
};

interface PlanRow {
  data: string;
}

interface MetaRow {
  id: string;
  cwd: string | null;
  profile: string;
  group_id: string | null;
  parent_id: string | null;
  ephemeral: number;
  created_at: number;
  permissions: PermissionMode | null;
  orchestrator: number;
  read_only: number;
  app_bound: number;
  compact_output: number;
  task_list_output: number;
  policy: string | null;
}

/** What the user last saw of a pull request. */
export interface SeenPull {
  /** those seen while GitHub gave the same time for its last change */
  heads: string[];
  updated: number;
}

/** What pan last saw of a session, for listings that don't tell. */
export interface Seen {
  lastMessage: string;
  context: ContextUse | null;
  model?: string | null;
  effort?: string | null;
}

interface SeenRow {
  id: string;
  last_message: string;
  used_tokens: number | null;
  window_tokens: number | null;
  model: string | null;
  effort: string | null;
}

interface WorktreeRow {
  id: string;
  repo: string;
  path: string;
  cwd: string;
  branch: string;
  base: string;
  base_commit: string;
  /** a `PullRequestRef` */
  pr: string | null;
  /** `Worktree.fork` */
  fork: string | null;
}

function toWorktree(row: WorktreeRow): Worktree {
  const { repo, path, cwd, branch, base, base_commit: baseCommit } = row;
  const pr = row.pr && { pr: wire<PullRequestRef>(parseJson(row.pr)) };
  const fork = row.fork && { fork: wire<Required<Worktree>["fork"]>(parseJson(row.fork)) };
  return { repo, path, cwd, branch, base, baseCommit, ...(pr || null), ...(fork || null) };
}

interface LeaseRow {
  pid: number;
  at: number;
}

interface GroupRow {
  id: string;
  title: string;
  created_at: number;
  session_ids: string;
}

const SCHEMA = `
create table if not exists arenas (
  id text primary key,
  data text not null,
  revealed integer not null
);
create table if not exists sessions (
  id text primary key,
  profile text not null,
  group_id text,
  parent_id text,
  ephemeral integer not null default 0,
  created_at integer not null
);
create table if not exists plans (
  id text primary key,
  data text not null
);
create table if not exists groups (
  id text primary key,
  title text not null,
  created_at integer not null,
  session_ids text not null
);
create table if not exists seen (
  id text primary key,
  last_message text not null default '',
  used_tokens integer,
  window_tokens integer,
  model text,
  effort text
);
create table if not exists names (
  id text primary key,
  name text not null
);
create table if not exists archived (
  id text primary key
);
create table if not exists worktrees (
  id text primary key,
  repo text not null,
  path text not null,
  cwd text not null,
  branch text not null,
  base text not null,
  base_commit text not null
);
create table if not exists seen_pulls (
  login text not null,
  pull text not null,
  heads text not null,
  updated integer not null,
  at integer not null,
  primary key (login, pull)
);
create table if not exists windows (
  model text primary key,
  window_tokens integer not null
);
create table if not exists leases (
  id text primary key,
  pid integer not null,
  at integer not null
);
`;

const BUSY_TIMEOUT_MS = 5000;
const LEASE_REFRESH_MS = 10_000;
const LEASE_STALE_MS = 3 * LEASE_REFRESH_MS;
const EPHEMERAL_TTL_MS = 24 * 60 * 60 * 1000;
const SEEN_PULL_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CHECKPOINT_EVERY = 30;
const MCP_CONFIG_FILE = /^(?<pid>\d+)-.+\.json$/u;

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

function isStaleMcpConfig(name: string) {
  const pid = Number(MCP_CONFIG_FILE.exec(name)?.groups?.["pid"]);
  return Number.isInteger(pid) && pid > 0 && pid !== process.pid && !alive(pid);
}

/** Removes `<home>/mcp/<pid>-*.json` files left behind by dead pan processes. */
export function sweepStaleMcpConfigs(home: string) {
  const dir = nodePath.join(home, "mcp");
  if (!existsSync(dir)) {
    return 0;
  }
  const stale = readdirSync(dir).filter(isStaleMcpConfig);
  for (const name of stale) {
    rmSync(nodePath.join(dir, name), { force: true });
  }
  return stale.length;
}

/** Holders refresh their leases; one that stopped (or whose pid now belongs to another process) is stale. */
function held(lease: LeaseRow) {
  return Date.now() - lease.at < LEASE_STALE_MS && alive(lease.pid);
}

function pullKey({ login, owner, repo, number }: PullRequestRef): [string, string] {
  return [login.toLowerCase(), `${owner}/${repo}#${number}`.toLowerCase()];
}

function toSeen(r: SeenRow): Seen {
  const context =
    r.used_tokens === null ? null : { usedTokens: r.used_tokens, windowTokens: r.window_tokens };
  return { lastMessage: r.last_message, context, model: r.model, effort: r.effort };
}

function parsePolicy(raw: string | null): OrchestratorPolicy | null {
  if (!raw) {
    return null;
  }
  const parsed = parseJson(raw);
  return parsed && typeof parsed === "object" ? wire<OrchestratorPolicy>(parsed) : null;
}

function toMeta(r: MetaRow): SessionMeta {
  return {
    id: r.id,
    cwd: r.cwd,
    profile: r.profile,
    groupId: r.group_id,
    parentId: r.parent_id,
    ephemeral: r.ephemeral === 1,
    createdAt: r.created_at,
    permissions: r.permissions,
    orchestrator: r.orchestrator === 1,
    readOnly: r.read_only === 1,
    appBound: r.app_bound === 1,
    policy: parsePolicy(r.policy),
  };
}

/**
 * pan's own bookkeeping: which profile, group, parent and permission mode a session has, and which pan
 * process holds it live (leases). Transcripts stay native. Shared by the daemon and in-process CLI runs.
 */
export class Store {
  private readonly db: Database;
  private readonly heartbeat: Timer;
  private readonly leaseTimes = new Map<string, number>();
  private ticks = 0;

  constructor(home: string, onLeaseLost?: (id: string) => void) {
    mkdirSync(home, { recursive: true });
    this.db = new Database(nodePath.join(home, "pan.db"), { create: true });
    this.db.exec(`pragma busy_timeout = ${BUSY_TIMEOUT_MS};`);
    this.db.exec("pragma journal_mode = wal;");
    this.db.exec(SCHEMA);
    this.migrate();
    this.db.query("delete from seen_pulls where at < ?1").run(Date.now() - SEEN_PULL_TTL_MS);
    this.heartbeat = setInterval(() => this.onHeartbeat(onLeaseLost), LEASE_REFRESH_MS);
    this.heartbeat.unref();
  }

  private onHeartbeat(onLeaseLost?: (id: string) => void) {
    this.refreshLeases(onLeaseLost);
    this.ticks += 1;
    if (this.ticks % CHECKPOINT_EVERY === 0) {
      this.checkpoint();
    }
  }

  private migrate() {
    this.addColumns("sessions", [
      ["cwd", "text"],
      ["permissions", "text"],
      ["orchestrator", "integer not null default 0"],
      ["policy", "text"],
      ["app_bound", "integer not null default 0"],
      ["compact_output", "integer not null default 0"],
      ["task_list_output", "integer not null default 0"],
      ["read_only", "integer not null default 0"],
    ]);
    this.addColumns("seen", [
      ["model", "text"],
      ["effort", "text"],
    ]);
    this.addColumns("worktrees", [
      ["head_commit", "text"],
      ["pr", "text"],
      ["fork", "text"],
    ]);
  }

  private addColumns(table: "sessions" | "seen" | "worktrees", specs: [string, string][]) {
    const columns = this.db.query<{ name: string }, []>(`pragma table_info(${table})`).all();
    for (const [name, type] of specs) {
      if (!columns.some((c) => c.name === name)) {
        this.db.exec(`alter table ${table} add column ${name} ${type}`);
      }
    }
  }

  putMeta(meta: SessionMeta) {
    this.db
      .query(
        `insert into sessions (id, profile, group_id, parent_id, ephemeral, created_at, permissions, orchestrator, policy, read_only, cwd, app_bound)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         on conflict(id) do update set profile = ?2, group_id = coalesce(?3, group_id),
           parent_id = coalesce(?4, parent_id), ephemeral = ?5, permissions = coalesce(?7, permissions),
           orchestrator = max(orchestrator, ?8), policy = coalesce(?9, policy),
           read_only = ?10, cwd = ?11, app_bound = ?12`,
      )
      .run(
        meta.id,
        meta.profile,
        meta.groupId,
        meta.parentId,
        meta.ephemeral ? 1 : 0,
        meta.createdAt,
        meta.permissions,
        meta.orchestrator ? 1 : 0,
        meta.policy ? JSON.stringify(meta.policy) : null,
        meta.readOnly ? 1 : 0,
        meta.cwd,
        meta.appBound ? 1 : 0,
      );
  }

  setPolicy(id: string, policy: OrchestratorPolicy) {
    this.db.query("update sessions set policy = ?2 where id = ?1").run(id, JSON.stringify(policy));
  }

  reparentChildren(fromId: string, toId: string, excludeIds: readonly string[] = []) {
    if (excludeIds.length === 0) {
      this.db.query("update sessions set parent_id = ?2 where parent_id = ?1").run(fromId, toId);
      return;
    }
    const placeholders = excludeIds.map((_, i) => `?${i + 3}`).join(", ");
    this.db
      .query(
        `update sessions set parent_id = ?2 where parent_id = ?1 and id not in (${placeholders})`,
      )
      .run(fromId, toId, ...excludeIds);
  }

  setParent(id: string, parentId: string | null) {
    this.db.query("update sessions set parent_id = ?2 where id = ?1").run(id, parentId);
  }

  savePlan(event: PlanEvent) {
    this.db
      .query("insert or replace into plans (id, data) values (?1, ?2)")
      .run(event.sessionId, JSON.stringify(event));
  }

  plan(id: string) {
    const row = this.db.query<PlanRow, [string]>("select data from plans where id = ?1").get(id);
    return row ? wire<PlanEvent>(JSON.parse(row.data)) : null;
  }

  dropMeta(id: string) {
    this.db.query("delete from plans where id = ?1").run(id);
    this.db.query("delete from sessions where id = ?1").run(id);
  }

  outputState(id: string, mode: OutputMode) {
    const col = OUTPUT_COLUMN[mode];
    const row = this.db
      .query<{ state: number }, [string]>(`select ${col} as state from sessions where id = ?1`)
      .get(id);
    return OUTPUT_STATES[row?.state ?? 0] ?? "off";
  }

  setOutputState(id: string, mode: OutputMode, state: OutputState) {
    const col = OUTPUT_COLUMN[mode];
    this.db
      .query(`update sessions set ${col} = ?2 where id = ?1`)
      .run(id, OUTPUT_STATES.indexOf(state));
  }

  setPermissions(id: string, permissions: PermissionMode) {
    this.db.query("update sessions set permissions = ?2 where id = ?1").run(id, permissions);
  }

  allMeta() {
    const rows = this.db.query<MetaRow, []>("select * from sessions").all();
    return new Map(rows.map((r) => [r.id, toMeta(r)]));
  }

  meta(id: string) {
    const row = this.db.query<MetaRow, [string]>("select * from sessions where id = ?1").get(id);
    return row ? toMeta(row) : undefined;
  }

  /**
   * Take the live lease on a session for `pid`. Fails (returns the holder's pid) while another process holds it;
   * a stale lease (see `held`) is taken over.
   */
  claim(id: string, pid = process.pid): number | null {
    const now = Date.now();
    const take = this.db.transaction(() => {
      const row = this.db
        .query<LeaseRow, [string]>("select pid, at from leases where id = ?1")
        .get(id);
      if (row && row.pid !== pid && held(row)) {
        return row.pid;
      }
      this.db
        .query("insert or replace into leases (id, pid, at) values (?1, ?2, ?3)")
        .run(id, pid, now);
      return null;
    });
    const holder = take.immediate();
    if (holder === null && pid === process.pid) {
      this.leaseTimes.set(id, now);
    }
    return holder;
  }

  hasLease(id: string) {
    return this.leaseTimes.has(id);
  }

  unclaim(id: string, pid = process.pid) {
    if (pid === process.pid && !this.leaseTimes.delete(id)) {
      return;
    }
    this.db.query("delete from leases where id = ?1 and pid = ?2").run(id, pid);
  }

  private renewLeases(now: number) {
    const renew = this.db.transaction(() => {
      const update = this.db.query("update leases set at = ?1 where id = ?2 and pid = ?3");
      const lost = new Set<string>();
      for (const id of this.leaseTimes.keys()) {
        if (update.run(now, id, process.pid).changes === 0) {
          lost.add(id);
        }
      }
      return lost;
    });
    try {
      return renew.immediate();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      process.stderr.write(`pan: lease heartbeat failed: ${text}\n`);
      return null;
    }
  }

  private refreshLeases(onLeaseLost?: (id: string) => void) {
    if (!this.leaseTimes.size) {
      return;
    }
    const now = Date.now();
    const lost = this.renewLeases(now);
    for (const [id, at] of this.leaseTimes) {
      if (lost ? lost.has(id) : Date.now() - at >= LEASE_STALE_MS) {
        this.leaseTimes.delete(id);
        onLeaseLost?.(id);
      } else if (lost) {
        this.leaseTimes.set(id, now);
      }
    }
  }

  unclaimAll(pid = process.pid) {
    this.db.query("delete from leases where pid = ?1").run(pid);
    if (pid === process.pid) {
      this.leaseTimes.clear();
    }
  }

  pruneLeases() {
    const rows = this.db
      .query<LeaseRow & { id: string }, []>("select id, pid, at from leases")
      .all();
    const stale = rows.filter((row) => row.pid !== process.pid && !held(row));
    if (stale.length === 0) {
      return 0;
    }
    const drop = this.db.query("delete from leases where id = ?1 and pid = ?2 and at = ?3");
    this.db.transaction(() => {
      for (const row of stale) {
        drop.run(row.id, row.pid, row.at);
      }
    })();
    return stale.length;
  }

  private pruneExpiredEphemeral(cutoff: number) {
    const rows = this.db
      .query<{ id: string }, [number]>(
        "select id from sessions where ephemeral = 1 and created_at < ?1 and id not in (select id from leases)",
      )
      .all(cutoff);
    if (rows.length === 0) {
      return;
    }
    const tables = ["sessions", "plans", "seen", "names", "archived", "worktrees"] as const;
    this.db.transaction(() => {
      for (const table of tables) {
        const del = this.db.query(`delete from ${table} where id = ?1`);
        for (const { id } of rows) {
          del.run(id);
        }
      }
    })();
  }

  private pruneDeadWorktrees() {
    const rows = this.db
      .query<
        { id: string; repo: string; path: string; head_commit: string | null; tracked: number },
        []
      >(
        `select w.id, w.repo, w.path, w.head_commit,
           case when s.id is null then 0 else 1 end as tracked
         from worktrees w left join sessions s on s.id = w.id`,
      )
      .all();
    const dead = rows.filter(
      (r) => !existsSync(r.path) && (!existsSync(r.repo) || (r.tracked === 0 && !r.head_commit)),
    );
    if (dead.length === 0) {
      return;
    }
    const del = this.db.query("delete from worktrees where id = ?1");
    this.db.transaction(() => {
      for (const { id } of dead) {
        del.run(id);
      }
    })();
  }

  pruneDeadRows(now = Date.now()) {
    this.pruneLeases();
    this.pruneExpiredEphemeral(now - EPHEMERAL_TTL_MS);
    this.db.query("delete from plans where id not in (select id from sessions)").run();
    this.pruneDeadWorktrees();
  }

  checkpoint() {
    try {
      this.db.exec("pragma wal_checkpoint(truncate);");
    } catch {
      // busy reader; next checkpoint or close retries
    }
  }

  sweep(now = Date.now()) {
    this.pruneDeadRows(now);
    this.checkpoint();
  }

  /** An empty message or unknown context/model keeps what was seen before. */
  putSeen(id: string, seen: Seen) {
    this.db
      .query(
        `insert into seen (id, last_message, used_tokens, window_tokens, model, effort)
         values (?1, ?2, ?3, ?4, ?5, ?6)
         on conflict(id) do update set
           last_message = coalesce(nullif(excluded.last_message, ''), seen.last_message),
           used_tokens = coalesce(excluded.used_tokens, seen.used_tokens),
           window_tokens = coalesce(excluded.window_tokens, seen.window_tokens),
           model = coalesce(excluded.model, seen.model),
           effort = case when excluded.model is not null and excluded.model != coalesce(seen.model, '') then excluded.effort else coalesce(excluded.effort, seen.effort) end
         where
           seen.last_message is not coalesce(nullif(excluded.last_message, ''), seen.last_message)
           or seen.used_tokens is not coalesce(excluded.used_tokens, seen.used_tokens)
           or seen.window_tokens is not coalesce(excluded.window_tokens, seen.window_tokens)
           or seen.model is not coalesce(excluded.model, seen.model)
           or seen.effort is not (case when excluded.model is not null and excluded.model != coalesce(seen.model, '') then excluded.effort else coalesce(excluded.effort, seen.effort) end)`,
      )
      .run(
        id,
        seen.lastMessage,
        seen.context?.usedTokens ?? null,
        seen.context?.windowTokens ?? null,
        seen.model ?? null,
        seen.effort ?? null,
      );
  }

  allSeen() {
    const rows = this.db.query<SeenRow, []>("select * from seen").all();
    return new Map(rows.map((r) => [r.id, toSeen(r)]));
  }

  /** An empty name clears it. */
  setName(id: string, name: string) {
    if (name) {
      this.db.query("insert or replace into names (id, name) values (?1, ?2)").run(id, name);
    } else {
      this.db.query("delete from names where id = ?1").run(id);
    }
  }

  allNames() {
    const rows = this.db.query<{ id: string; name: string }, []>("select * from names").all();
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  setArchived(ids: string[], archived: boolean) {
    const update = this.db.transaction(() => {
      const sql = archived
        ? "insert or ignore into archived (id) values (?1)"
        : "delete from archived where id = ?1";
      const stmt = this.db.query(sql);
      for (const id of ids) {
        stmt.run(id);
      }
    });
    update();
  }

  allArchived() {
    const rows = this.db.query<{ id: string }, []>("select id from archived").all();
    return new Set(rows.map((r) => r.id));
  }

  putWorktree(id: string, tree: Worktree) {
    const { repo, path, cwd, branch, base, baseCommit, pr, fork } = tree;
    this.db
      .query(
        `insert or replace into worktrees (id, repo, path, cwd, branch, base, base_commit, pr, fork)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
      )
      .run(
        id,
        repo,
        path,
        cwd,
        branch,
        base,
        baseCommit,
        pr ? JSON.stringify(pr) : null,
        fork ? JSON.stringify(fork) : null,
      );
  }

  dropWorktree(id: string) {
    this.db.query("delete from worktrees where id = ?1").run(id);
  }

  worktree(id: string): Worktree | undefined {
    const row = this.db
      .query<WorktreeRow, [string]>("select * from worktrees where id = ?1")
      .get(id);
    return row ? toWorktree(row) : undefined;
  }

  allWorktrees(): Worktree[] {
    return this.db.query<WorktreeRow, []>("select * from worktrees").all().map(toWorktree);
  }

  /** A restored branch is live again: the tip kept from a deleted one no longer applies, even at the same base. */
  updateWorktreeBase(repo: string, branch: string, baseCommit: string) {
    this.db
      .query(
        "update worktrees set base_commit = ?3, head_commit = null where repo = ?1 and branch = ?2",
      )
      .run(repo, branch, baseCommit);
  }

  /** The tip a deleted branch had, for every session that worked on it; null when it held no commits. */
  updateWorktreeHead(repo: string, branch: string, head: string | null) {
    this.db
      .query("update worktrees set head_commit = ?3 where repo = ?1 and branch = ?2")
      .run(repo, branch, head);
  }

  /** The tip kept when Pan deleted the session's branch; null while the branch lives or held nothing. */
  worktreeHead(id: string) {
    const row = this.db
      .query<{ head_commit: string | null }, [string]>(
        "select head_commit from worktrees where id = ?1",
      )
      .get(id);
    return row?.head_commit ?? null;
  }

  worktreeBranches() {
    const rows = this.db.query<{ branch: string }, []>("select branch from worktrees").all();
    return new Set(rows.map((r) => r.branch));
  }

  /** The context window a model reported, for sessions of it whose listing doesn't tell. */
  seenPull(pr: PullRequestRef): SeenPull | null {
    const row = this.db
      .query<{ heads: string; updated: number }, [string, string, number]>(
        "select heads, updated from seen_pulls where login = ?1 and pull = ?2 and at >= ?3",
      )
      .get(...pullKey(pr), Date.now() - SEEN_PULL_TTL_MS);
    return row && { heads: row.heads.split(" "), updated: row.updated };
  }

  /** Never replaces what was seen with something older; at the same time, both were seen. */
  seePull(pr: PullRequestRef, { head, updated }: { head: string; updated: number }) {
    this.db
      .query(
        `insert into seen_pulls (login, pull, heads, updated, at) values (?1, ?2, ?3, ?4, ?5)
         on conflict (login, pull) do update set at = excluded.at, updated = excluded.updated,
           heads = case
             when excluded.updated > updated then excluded.heads
             when instr(heads, excluded.heads) > 0 then heads
             else heads || ' ' || excluded.heads
           end
         where excluded.updated >= updated`,
      )
      .run(...pullKey(pr), head, updated, Date.now());
  }

  putWindow(model: string, windowTokens: number) {
    this.db
      .query(
        `insert into windows (model, window_tokens) values (?1, ?2)
         on conflict(model) do update set window_tokens = excluded.window_tokens
         where windows.window_tokens is not excluded.window_tokens`,
      )
      .run(model, windowTokens);
  }

  allWindows() {
    const rows = this.db
      .query<{ model: string; window_tokens: number }, []>("select * from windows")
      .all();
    return new Map(rows.map((r) => [r.model, r.window_tokens]));
  }

  saveArena(id: string, data: string) {
    this.db
      .query("insert into arenas values (?1,?2,0) on conflict(id) do update set data=?2")
      .run(id, data);
  }

  finishArena(id: string, data: string) {
    // Replace gives the report a new rowid, ordering decisions by completion.
    this.db.query("insert or replace into arenas values (?1,?2,1)").run(id, data);
    this.trimArenas();
  }

  private trimArenas() {
    this.db.run(
      "delete from arenas where rowid in (select rowid from arenas where revealed=1 order by rowid desc limit -1 offset 20)",
    );
  }

  blindArenas() {
    this.trimArenas();
    return this.db
      .query<{ data: string }, []>("select data from arenas where revealed=0 order by rowid")
      .all();
  }

  arenaResult(id: string) {
    return this.db
      .query<{ data: string }, [string]>("select data from arenas where id=?1 and revealed=1")
      .get(id);
  }

  putGroup(group: Group) {
    this.db
      .query(
        `insert into groups (id, title, created_at, session_ids) values (?1, ?2, ?3, ?4)
         on conflict(id) do update set title = ?2, session_ids = ?4`,
      )
      .run(group.id, group.title, group.createdAt, JSON.stringify(group.sessionIds));
  }

  groups(): Group[] {
    const rows = this.db.query<GroupRow, []>("select * from groups order by created_at desc").all();
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      createdAt: r.created_at,
      sessionIds: wire<string[]>(JSON.parse(r.session_ids)),
    }));
  }

  close() {
    clearInterval(this.heartbeat);
    this.checkpoint();
    this.db.close();
  }
}
