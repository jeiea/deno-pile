import { basename, join } from "jsr:@std/path@^1";
import { exists } from "jsr:@std/fs@^1/exists";
import { walk } from "jsr:@std/fs@^1/walk";

export type Agent = "codex" | "claude" | "pi";

export type TranscriptErrorDetail =
  | { kind: "session_not_found"; id: string }
  | { kind: "invalid_json"; file: string; line: number }
  | { kind: "pi_entry_not_found"; id: string }
  | { kind: "pi_cycle"; id: string }
  | { kind: "pi_missing_entry_id" }
  | { kind: "pi_invalid_parent_id"; id: string };

export class TranscriptError extends Error {
  override name = "TranscriptError";

  constructor(readonly detail: TranscriptErrorDetail, options?: ErrorOptions) {
    super(detail.kind, options);
  }
}

export const HOME = Deno.env.get("HOME") || Deno.env.get("USERPROFILE");

function defaultRoots() {
  return sessionRoots({
    OS: Deno.env.get("OS"),
    HOME,
    USERPROFILE: Deno.env.get("USERPROFILE"),
    CLAUDE_CONFIG_DIR: Deno.env.get("CLAUDE_CONFIG_DIR"),
    CODEX_HOME: Deno.env.get("CODEX_HOME"),
    PI_CODING_AGENT_DIR: Deno.env.get("PI_CODING_AGENT_DIR"),
    PI_CODING_AGENT_SESSION_DIR: Deno.env.get("PI_CODING_AGENT_SESSION_DIR"),
  });
}

/**
 * Claude's separate subagent folders are excluded since they already appear as the parent's tool
 * results
 */
const SEARCH_DEPTHS: Record<Agent, number> = { claude: 2, codex: 4, pi: 2 };

// https://docs.pi.dev/latest/environment-variables#pi-process-configuration
export function sessionRoots(
  env: Record<string, string | undefined>,
): Record<Agent, string | undefined> {
  const home = env.OS === "Windows_NT" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE;
  const under = (...parts: string[]) => home ? join(home, ...parts) : undefined;
  const claude = env.CLAUDE_CONFIG_DIR || under(".claude");
  const codex = env.CODEX_HOME || under(".codex");
  const pi = env.PI_CODING_AGENT_DIR || under(".pi", "agent");
  return {
    claude: claude && join(claude, "projects"),
    codex: codex && join(codex, "sessions"),
    pi: env.PI_CODING_AGENT_SESSION_DIR || (pi && join(pi, "sessions")),
  };
}

export async function findTranscripts(since: number) {
  const recent = [];
  for await (const { path } of transcripts()) {
    const { mtime } = await Deno.stat(path);
    if (mtime && mtime.getTime() >= since) recent.push(path);
  }
  return recent;
}

export async function locate(id: string) {
  let prefix: string | undefined;
  for await (const { agent, path } of transcripts()) {
    const fileId = sessionIdOf(agent, path);
    if (fileId === id) return path;
    if (fileId.startsWith(id)) prefix ??= path;
  }
  if (prefix) return prefix;
  throw new TranscriptError({ kind: "session_not_found", id });
}

export function agentOf(path: string): Agent {
  const roots = defaultRoots();
  return (["codex", "pi"] as const).find((agent) =>
    roots[agent] && path.startsWith(join(roots[agent], "/"))
  ) ??
    "claude";
}

export function sessionIdOf(agent: Agent, path: string) {
  const name = basename(path, ".jsonl");
  switch (agent) {
    case "codex":
      return name.match(/^rollout-.*?-([a-f\d-]{36}(?:_[a-f\d-]{36})?)$/i)?.[1] ??
        name.replace(/^rollout-[\dT-]{19}-/, "");
    case "pi":
      return name.replace(/^[^_]*_/, "");
    case "claude":
      return name;
    default: {
      const _exhaustive: never = agent;
      return _exhaustive;
    }
  }
}

async function* transcripts() {
  const roots = defaultRoots();
  for (const [agent, maxDepth] of Object.entries(SEARCH_DEPTHS) as [Agent, number][]) {
    const root = roots[agent];
    if (!root || !await exists(root)) continue;
    for await (const entry of walk(root, { maxDepth, exts: [".jsonl"] })) {
      if (entry.isFile) yield { agent, path: entry.path };
    }
  }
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
  agent: Agent;
  cwd: string;
  events: Event[];
  chars: number;
  automated?: boolean;
  /** The format is unsupported. Callers decide whether to skip the transcript or fail. */
  unsupported?: boolean;
}

export type Message =
  | { kind: "user"; text: string; auto: boolean }
  | { kind: "assistant"; text: string; phase: "progress" | "final"; model?: string };

export type ToolEvent =
  | { kind: "call"; id: string; tool: string; input: string }
  | {
    kind: "result";
    id: string;
    tool: string;
    status: "success" | "failed" | "rejected";
    output: string;
  };

export type Branch = "current" | "all";

/** Without a given agent, decide by the default transcript folder */
export async function load(
  file: string,
  options: { agent?: Agent; branch?: Branch } = {},
) {
  return parse(file, await Deno.readTextFile(file), options);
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
  { agent = agentOf(file), branch = "current" }: { agent?: Agent; branch?: Branch } = {},
): Session {
  const records = parseLines(file, raw);
  const session = SESSION_READERS[agent](file, records, branch);
  // Normalize the format since times are compared with cursors as strings, and sort since record
  // order differs from time order. E.g. a compaction summary is written after the boundary with an
  // earlier time
  const events = session.events
    .map((event) => ({ ...event, at: new Date(event.at).toISOString() }))
    .sort((a, b) => a.at.localeCompare(b.at));
  return { ...session, events, chars: raw.length };
}

// https://docs.pi.dev/latest/session-format
export function piBranch<T extends { value: unknown }>(
  records: readonly T[],
  { leafId }: { leafId?: string } = {},
): T[] {
  const entries = new Map(
    records.filter(({ value }) => !isPiHeader(value)).map((record) => [entryOf(record).id, record]),
  );
  const onBranch = new Set<string>();
  let id = leafId ?? [...entries.keys()].at(-1);
  while (id != null) {
    const record = entries.get(id);
    if (!record) throw new TranscriptError({ kind: "pi_entry_not_found", id });
    if (onBranch.has(id)) throw new TranscriptError({ kind: "pi_cycle", id });
    onBranch.add(id);
    id = entryOf(record).parentId ?? undefined;
  }
  return records.filter((record) => isPiHeader(record.value) || onBranch.has(entryOf(record).id));
}

export function messageOf(agent: Agent, record: unknown): Message | undefined {
  return MESSAGE_READERS[agent](record);
}

export function toolEvents<T extends { value: unknown }>(
  agent: Agent,
  records: Iterable<T>,
): Iterable<{ record: T; event: ToolEvent }> {
  return TOOL_READERS[agent](records);
}

// deno-lint-ignore no-explicit-any
type Json = any;

/**
 * Notices the harness puts in place of user input. Only those confirmed in real transcripts.
 * Slash commands (`<command-name>`) and `!` commands (`<bash-input>`) are user input
 */
export const HARNESS_NOTICE = /^<(task-notification|local-command-stdout|bash-stdout)>/;

const SYNTHETIC_MODEL = "<synthetic>";

const SESSION_READERS: Record<
  Agent,
  (file: string, records: Json[], branch: Branch) => Omit<Session, "chars">
> = { codex: parseCodex, claude: parseClaude, pi: parsePi };

const MESSAGE_READERS: Record<Agent, (record: Json) => Message | undefined> = {
  claude: claudeMessage,
  codex: codexMessage,
  pi: piMessage,
};

const TOOL_READERS: Record<
  Agent,
  <T extends { value: unknown }>(records: Iterable<T>) => Iterable<{ record: T; event: ToolEvent }>
> = { claude: claudeTools, codex: codexTools, pi: piTools };

function parseLines(file: string, raw: string): Json[] {
  const lines = raw.split("\n");
  return lines.flatMap((line, i) => {
    if (!line) return [];
    try {
      return [JSON.parse(line)];
    } catch (error) {
      // A session in progress may still be writing its last line
      if (i === lines.length - 1 && !raw.endsWith("\n")) return [];
      throw new TranscriptError({ kind: "invalid_json", file, line: i + 1 }, { cause: error });
    }
  });
}

function eventsOf(agent: Agent, values: Json[]): Event[] {
  const records = values.map((value) => ({ value }));
  const tools = Map.groupBy(toolEvents(agent, records), ({ record }) => record);
  const events: Event[] = [];
  const calls = new Map<string, Extract<Event, { kind: "call" }>>();
  for (const record of records) {
    const at = record.value?.timestamp;
    if (!at) continue;
    if (isCompaction(record.value)) events.push({ at, kind: "note", text: "대화 압축" });
    const message = messageOf(agent, record.value);
    if (message) events.push(messageEvent(at, message));
    for (const { event } of tools.get(record) ?? []) {
      if (event.kind === "call") {
        const call = { at, kind: "call" as const, tool: event.tool, input: event.input };
        calls.set(event.id, call);
        events.push(call);
        continue;
      }
      const call = calls.get(event.id);
      if (!call) continue;
      call.at = at;
      if (event.output) call.output = event.output;
      call.failed = event.status !== "success";
      if (event.status === "rejected") call.rejected = true;
    }
  }
  return events;
}

function isCompaction(record: Json) {
  return record.type === "compacted" || record.type === "compaction" ||
    (record.type === "system" && record.subtype === "compact_boundary");
}

function messageEvent(at: string, message: Message): Event {
  return message.kind === "user"
    ? { at, kind: "user", text: message.text, ...(message.auto && { auto: true }) }
    : { at, kind: "say", text: message.text };
}

function userMessage(text: string, { summary = false } = {}): Message {
  return { kind: "user", text, auto: summary || HARNESS_NOTICE.test(text) };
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

function textOf(content: Json): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  return content.map((part) => part.text ?? "").join("\n");
}

function arrayOf(value: unknown): Json[] {
  return Array.isArray(value) ? value : [];
}

function parseClaude(file: string, records: Json[]): Omit<Session, "chars"> {
  return {
    id: basename(file, ".jsonl"),
    agent: "claude",
    cwd: records.find((r) => r.cwd)?.cwd ?? "",
    events: eventsOf("claude", records),
  };
}

function claudeMessage(r: Json): Message | undefined {
  if (r?.type === "attachment" && r.attachment?.type === "queued_command") {
    const text = !r.attachment.isMeta && messageText(r.attachment.prompt);
    return text ? userMessage(text) : undefined;
  }
  if (r?.type === "user") {
    const text = !r.isMeta && messageText(r.message?.content);
    return text ? userMessage(text, { summary: r.isCompactSummary === true }) : undefined;
  }
  if (r?.type !== "assistant") return undefined;
  const text = textBlocks(arrayOf(r.message?.content));
  if (!text) return undefined;
  const { model, stop_reason } = r.message;
  return {
    kind: "assistant",
    text,
    phase: stop_reason == null || stop_reason === "tool_use" ? "progress" : "final",
    ...(model && model !== SYNTHETIC_MODEL && { model }),
  };
}

function* claudeTools<T extends { value: unknown }>(records: Iterable<T>) {
  const names = new Map<string, string>();
  for (const record of records) {
    const r: Json = record.value;
    for (const part of arrayOf(r?.message?.content)) {
      if (r.type === "assistant" && part.type === "tool_use") {
        names.set(part.id, part.name);
        const event: ToolEvent = {
          kind: "call",
          id: part.id,
          tool: part.name,
          input: describeClaudeInput(part.name, part.input),
        };
        yield { record, event };
      }
      if (r.type === "user" && part.type === "tool_result") {
        const status = r.permissionDecision?.decision === "reject"
          ? "rejected"
          : part.is_error === true
          ? "failed"
          : "success";
        const event: ToolEvent = {
          kind: "result",
          id: part.tool_use_id,
          tool: names.get(part.tool_use_id) ?? "",
          status,
          output: textOf(part.content),
        };
        yield { record, event };
      }
    }
  }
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

function parseCodex(file: string, records: Json[]): Omit<Session, "chars"> {
  const meta = records.find((r) => r.type === "session_meta")?.payload ?? {};
  return {
    id: sessionIdOf("codex", file),
    agent: "codex",
    cwd: meta.cwd ?? "",
    events: eventsOf("codex", records),
    automated: (meta.thread_source ?? "user") !== "user",
    unsupported: isUnknownCodexFormat(records),
  };
}

function isUnknownCodexFormat(records: Json[]) {
  const talked = records.some((r) => r.type === "response_item" && r.payload?.type === "message");
  const parsed = records.some((r) => r.payload?.type === "item_completed" || codexMessage(r));
  return talked && !parsed;
}

const CODEX_AUTHORS: Record<string, Message["kind"] | undefined> = {
  UserMessage: "user",
  user_message: "user",
  AgentMessage: "assistant",
  agent_message: "assistant",
};

function codexMessage(r: Json): Message | undefined {
  if (r?.type !== "event_msg") return undefined;
  const wrapped = r.payload?.type === "item_completed";
  const body = (wrapped ? r.payload.item : r.payload) ?? {};
  const kind = CODEX_AUTHORS[body.type];
  if (!kind || body.phase === "analysis") return undefined;
  const text = wrapped ? textOf(body.content) : body.message;
  if (!text) return undefined;
  if (kind === "user") return userMessage(text);
  return { kind, text, phase: body.phase === "final_answer" ? "final" : "progress" };
}

const SCRIPT_COMPLETED = /^Script completed/;
const SCRIPT_RUNNING = /^Script running/;

function* codexTools<T extends { value: unknown }>(
  records: Iterable<T>,
): Iterable<{ record: T; event: ToolEvent }> {
  const scripts = new Map<string, T>();
  const running = new Set<string>();
  for (const record of records) {
    const r: Json = record.value;
    const p = r?.payload ?? {};
    if (r?.type === "response_item" && p.type === "custom_tool_call") {
      scripts.set(p.call_id, record);
    }
    if (r?.type === "response_item" && p.type === "custom_tool_call_output") {
      const output = textOf(p.output);
      if (SCRIPT_RUNNING.test(output)) running.add(p.call_id);
      if (running.has(p.call_id) || SCRIPT_COMPLETED.test(output)) continue;
      const call = scripts.get(p.call_id) ?? record;
      const source: Json = call.value;
      const input = source.payload?.input ?? "";
      yield { record: call, event: { kind: "call", id: p.call_id, tool: "script", input } };
      const event: ToolEvent = {
        kind: "result",
        id: p.call_id,
        tool: "script",
        status: "failed",
        output,
      };
      yield { record, event };
    }
    if (r?.type === "event_msg" && p.type === "item_completed") {
      for (const event of codexItemTools(p.item ?? {})) yield { record, event };
    }
  }
}

function codexItemTools(item: Json): ToolEvent[] {
  const id = item.id ?? "";
  const call = (tool: string, input: string): ToolEvent => ({ kind: "call", id, tool, input });
  const result = (tool: string, failed: boolean, output = ""): ToolEvent => ({
    kind: "result",
    id,
    tool,
    status: failed ? "failed" : "success",
    output,
  });
  switch (item.type) {
    case "CommandExecution":
      return [
        call("exec", Array.isArray(item.command) ? item.command.at(-1) : item.command),
        result("exec", item.exit_code !== 0, item.aggregated_output ?? item.stdout),
      ];
    case "FileChange":
      return [
        call(
          "patch",
          Object.entries<Json>(item.changes ?? {}).map(([path, c]) =>
            `${path}\n${c.unified_diff ?? ""}`
          ).join("\n"),
        ),
        result("patch", item.status === "failed"),
      ];
    case "WebSearch":
    case "ImageView":
    case "Extension":
    case "McpToolCall":
      return [call(item.kind ?? item.type, item.query ?? JSON.stringify(item).slice(0, 500))];
    default:
      return [];
  }
}

function parsePi(file: string, records: Json[], branch: Branch): Omit<Session, "chars"> {
  const header = records[0];
  const session = { id: sessionIdOf("pi", file), agent: "pi" as const, cwd: header?.cwd ?? "" };
  if (!isPiHeader(header)) {
    return { ...session, events: [], unsupported: true };
  }
  const shown = branch === "all"
    ? records
    : piBranch(records.map((value) => ({ value }))).map(({ value }) => value);
  return { ...session, events: eventsOf("pi", shown) };
}

function isPiHeader(value: Json) {
  return value?.type === "session" && value.version === 3;
}

function entryOf({ value }: { value: unknown }) {
  if (
    typeof value !== "object" || !value || !("id" in value) || typeof value.id !== "string" ||
    !value.id
  ) {
    throw new TranscriptError({ kind: "pi_missing_entry_id" });
  }
  const parentId = "parentId" in value ? value.parentId : null;
  if (parentId !== null && typeof parentId !== "string") {
    throw new TranscriptError({ kind: "pi_invalid_parent_id", id: value.id });
  }
  return { id: value.id, parentId };
}

const PI_FINAL_STOPS = new Set(["stop", "length"]);

function piMessage(r: Json): Message | undefined {
  if (r?.type !== "message") return undefined;
  const { role, content, stopReason, model } = r.message ?? {};
  const text = messageText(content);
  if (!text) return undefined;
  if (role === "user") return userMessage(text);
  if (role !== "assistant") return undefined;
  return {
    kind: "assistant",
    text,
    phase: PI_FINAL_STOPS.has(stopReason) ? "final" : "progress",
    ...(model && { model }),
  };
}

function* piTools<T extends { value: unknown }>(
  records: Iterable<T>,
): Iterable<{ record: T; event: ToolEvent }> {
  for (const record of records) {
    const r: Json = record.value;
    if (r?.type !== "message") continue;
    const message = r.message ?? {};
    if (message.role === "assistant") {
      for (const part of arrayOf(message.content)) {
        if (part.type !== "toolCall") continue;
        const input = describePiInput(part.name, part.arguments ?? {});
        yield { record, event: { kind: "call", id: part.id, tool: part.name, input } };
      }
    }
    if (message.role === "toolResult") {
      const event: ToolEvent = {
        kind: "result",
        id: message.toolCallId,
        tool: message.toolName,
        status: message.isError === true ? "failed" : "success",
        output: messageText(message.content),
      };
      yield { record, event };
    }
  }
}

function describePiInput(tool: string, input: Json): string {
  switch (tool) {
    case "bash":
      return input.command;
    case "read":
    case "write":
    case "edit":
      return input.path;
    default:
      return JSON.stringify(input);
  }
}
