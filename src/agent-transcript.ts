// Claude Code and Codex transcript parser: finds transcript folders and normalizes both formats
// into one event list
import { basename, join } from "jsr:@std/path@^1";
import { exists } from "jsr:@std/fs@^1/exists";
import { walk } from "jsr:@std/fs@^1/walk";

// ── Transcript discovery ──────────────────────────────────────────────

/**
 * Windows has USERPROFILE instead of HOME. A machine using only Codex may have CODEX_HOME without a
 * home directory
 */
export const HOME = Deno.env.get("HOME") || Deno.env.get("USERPROFILE");
const CLAUDE_ROOT = HOME && join(HOME, ".claude", "projects");
const CODEX_HOME = Deno.env.get("CODEX_HOME") || (HOME && join(HOME, ".codex"));
const CODEX_ROOT = CODEX_HOME && join(CODEX_HOME, "sessions");

export async function findTranscripts(since: number) {
  const recent = [];
  for await (const path of transcripts()) {
    const { mtime } = await Deno.stat(path);
    if (mtime && mtime.getTime() >= since) recent.push(path);
  }
  return recent;
}

export async function locate(id: string) {
  let prefix: string | undefined;
  for await (const path of transcripts()) {
    const fileId = sessionIdOf(path);
    if (fileId === id) return path;
    if (fileId.startsWith(id)) prefix ??= path;
  }
  if (prefix) return prefix;
  throw new Error(`세션 없음: ${id}`);
}

/**
 * Claude's separate subagent folders are excluded since they already appear as the parent's tool
 * results. A machine using only one agent has no folder for the other
 */
async function* transcripts() {
  for (
    const [root, maxDepth] of [[CLAUDE_ROOT, 2], [CODEX_ROOT, 4]] as const
  ) {
    if (!root || !await exists(root)) continue;
    for await (const entry of walk(root, { maxDepth, exts: [".jsonl"] })) {
      if (entry.isFile) yield entry.path;
    }
  }
}

export function sessionIdOf(path: string) {
  return basename(path, ".jsonl").replace(/^rollout-[\dT-]{19}-/, "");
}

// ── Normalization ─────────────────────────────────────────────────────

export type Event =
  | { at: string; kind: "user"; text: string; auto?: boolean }
  | { at: string; kind: "say"; text: string }
  | {
    at: string;
    kind: "call";
    tool: string;
    input: string;
    failed?: boolean;
    rejected?: boolean;
    output?: string;
  }
  | { at: string; kind: "note"; text: string };

export interface Session {
  id: string;
  agent: "claude" | "codex";
  cwd: string;
  events: Event[];
  chars: number;
  automated?: boolean;
  /** Unknown format left events empty. Retro warns and skips it, a single lookup fails */
  unsupported?: boolean;
}

/** Without a given agent, decide by the default transcript folder */
export async function load(
  file: string,
  { agent }: { agent?: string } = {},
) {
  return parse(file, await Deno.readTextFile(file), { agent });
}

/**
 * Last user input excluding automated inputs, and last reply. With a single input the first
 * input is not repeated: delegated sessions have inputs of tens of thousands of characters, so
 * the querying session would read truncated output
 */
export function lastMessages({ events }: Session) {
  const inputs = events.filter((e) => e.kind === "user").filter((e) => !e.auto);
  return {
    ...(inputs.length > 1 && { first_prompt: inputs[0]!.text }),
    prompt: inputs.at(-1)?.text,
    reply: events.findLast((e) => e.kind === "say")?.text,
  };
}

/** All user inputs excluding automated inputs, and all replies */
export function conversation({ events }: Session) {
  return events.flatMap((e) =>
    e.kind === "say" || (e.kind === "user" && !e.auto)
      ? [{ at: e.at, kind: e.kind, text: e.text }]
      : []
  );
}

export function parse(
  file: string,
  raw: string,
  { agent = CODEX_ROOT && file.startsWith(CODEX_ROOT) ? "codex" : "claude" }: {
    agent?: string;
  } = {},
): Session {
  const lines = raw.split("\n").filter(Boolean);
  const records = lines.flatMap((line, i) => {
    try {
      return [JSON.parse(line)];
    } catch (error) {
      // A session in progress may still be writing its last line
      if (i === lines.length - 1 && !raw.endsWith("\n")) return [];
      throw new Error(`${file}:${i + 1} 기록 해석 실패`, { cause: error });
    }
  });
  const session = agent === "codex" ? parseCodex(file, records) : parseClaude(file, records);
  // Normalize the format since times are compared with cursors as strings, and sort since record
  // order differs from time order. E.g. a compaction summary is written after the boundary with an
  // earlier time
  const events = session.events
    .map((event) => ({ ...event, at: new Date(event.at).toISOString() }))
    .sort((a, b) => a.at.localeCompare(b.at));
  return { ...session, events, chars: raw.length };
}

// deno-lint-ignore no-explicit-any
type Json = any;

/**
 * Notices the harness puts in place of user input. Only those confirmed in real transcripts.
 * Slash commands (`<command-name>`) and `!` commands (`<bash-input>`) are user input
 */
export const HARNESS_NOTICE = /^<(task-notification|local-command-stdout|bash-stdout)>/;

function parseClaude(file: string, records: Json[]): Omit<Session, "chars"> {
  const events: Event[] = [];
  const calls = new Map<string, Extract<Event, { kind: "call" }>>();
  let cwd = "";
  for (const r of records) {
    cwd ||= r.cwd ?? "";
    const at = r.timestamp;
    if (!at) continue;
    if (r.type === "system" && r.subtype === "compact_boundary") {
      events.push({ at, kind: "note", text: "대화 압축" });
    }
    if (r.type === "user") {
      const content = r.message?.content;
      for (const part of Array.isArray(content) ? content : []) {
        if (part.type !== "tool_result") continue;
        const call = calls.get(part.tool_use_id);
        if (!call) continue;
        // Finish time, so a result arriving after review still counts as unreviewed
        call.at = at;
        call.output = textOf(part.content);
        call.failed = part.is_error === true;
        call.rejected = r.permissionDecision?.decision === "reject";
      }
      if (r.isMeta) continue;
      const text = messageText(content);
      if (text) events.push(userInput(at, text, { summary: r.isCompactSummary === true }));
    }
    if (
      r.type === "attachment" && r.attachment?.type === "queued_command" && !r.attachment.isMeta
    ) {
      const text = messageText(r.attachment.prompt);
      if (text) events.push(userInput(at, text));
    }
    if (r.type === "assistant") {
      const content = r.message?.content ?? [];
      const text = textBlocks(content);
      if (text) events.push({ at, kind: "say", text });
      for (const part of content) {
        if (part.type !== "tool_use") continue;
        const call = {
          at,
          kind: "call" as const,
          tool: part.name,
          input: describeClaudeInput(part.name, part.input),
        };
        calls.set(part.id, call);
        events.push(call);
      }
    }
  }
  return { id: basename(file, ".jsonl"), agent: "claude", cwd, events };
}

function userInput(at: string, text: string, { summary = false } = {}): Event {
  return {
    at,
    kind: "user",
    text,
    ...(summary || HARNESS_NOTICE.test(text) ? { auto: true } : {}),
  };
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? textBlocks(content) : "";
}

/** Text blocks in one record form one message */
function textBlocks(content: Json[]) {
  return content.filter((part) => part.type === "text")
    .map((part) => part.text).join("\n");
}

function describeClaudeInput(tool: string, input: Json): string {
  switch (tool) {
    case "Bash":
      return input.command;
    case "Read":
    case "Write":
    case "Edit":
      return input.file_path +
        (tool === "Edit" ? `\n- ${input.old_string}\n+ ${input.new_string}` : "");
    case "Skill":
      return [input.skill, input.args].filter(Boolean).join(" ");
    case "Agent":
      return `${input.subagent_type ?? ""} ${input.description}\n${input.prompt}`;
    default:
      return JSON.stringify(input);
  }
}

/**
 * Codex item_completed is the actual command unit so it takes precedence. Failures of a script
 * itself come from its output
 */
function parseCodex(file: string, records: Json[]): Omit<Session, "chars"> {
  const unsupported = isUnknownCodexFormat(records);
  if (unsupported) {
    console.error(`지원하지 않는 코덱스 기록 형식, 건너뜀: ${file}`);
  }
  const events: Event[] = [];
  const meta = records.find((r) => r.type === "session_meta")?.payload ?? {};
  const scripts = new Map<string, string>();
  for (const r of records) {
    const at = r.timestamp;
    const p = r.payload ?? {};
    if (r.type === "compacted") {
      events.push({ at, kind: "note", text: "대화 압축" });
    }
    if (r.type === "response_item" && p.type === "custom_tool_call") {
      scripts.set(p.call_id, p.input);
    }
    if (r.type === "response_item" && p.type === "custom_tool_call_output") {
      const output = textOf(p.output);
      if (/^Script (completed|running)/.test(output)) continue;
      events.push({
        at,
        kind: "call",
        tool: "script",
        input: scripts.get(p.call_id) ?? "",
        failed: true,
        output,
      });
    }
    if (r.type !== "event_msg" || p.type !== "item_completed") continue;
    const item = p.item;
    switch (item.type) {
      case "UserMessage":
        events.push({ at, kind: "user", text: textOf(item.content) });
        break;
      case "AgentMessage":
        events.push({ at, kind: "say", text: textOf(item.content) });
        break;
      case "CommandExecution":
        events.push({
          at,
          kind: "call",
          tool: "exec",
          input: Array.isArray(item.command) ? item.command.at(-1) : item.command,
          failed: item.exit_code !== 0,
          output: item.aggregated_output ?? item.stdout,
        });
        break;
      case "FileChange":
        events.push({
          at,
          kind: "call",
          tool: "patch",
          input: Object.entries(item.changes ?? {}).map(([path, c]) =>
            `${path}\n${(c as Json).unified_diff ?? ""}`
          ).join("\n"),
          failed: item.status === "failed",
        });
        break;
      case "Reasoning":
      case "ContextCompaction":
        break;
      default:
        events.push({
          at,
          kind: "call",
          tool: item.kind ?? item.type,
          input: item.query ?? JSON.stringify(item).slice(0, 500),
        });
    }
  }
  return {
    id: sessionIdOf(file),
    agent: "codex",
    cwd: meta.cwd ?? "",
    events,
    automated: (meta.thread_source ?? "user") !== "user",
    unsupported,
  };
}

/**
 * Messages without events mean the transcript format changed. Warn so retro does not silently come
 * up empty
 */
function isUnknownCodexFormat(records: Json[]) {
  const talked = records.some((r) => r.type === "response_item" && r.payload?.type === "message");
  const parsed = records.some((r) => r.payload?.type === "item_completed");
  return talked && !parsed;
}

function textOf(content: Json): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  return content.map((part) => part.text ?? "").join("\n");
}
