import { assertEquals, assertRejects } from "@std/assert";
import { dirname, join } from "@std/path";
import { conversation, lastMessages, load, type Session } from "./agent-transcript.ts";

const CLAUDE_ID = "11111111-1111-4111-8111-111111111111";
const CODEX_ID = "22222222-2222-4222-8222-222222222222";
const OLD_ID = "33333333-3333-4333-8333-333333333333";
const SINCE = Date.parse("2026-10-01T00:00:00Z");

Deno.test("transcripts of both agents are found under HOME", async () => {
  await using fs = await createTempDir();
  const home = join(fs.path, "home");
  const claude = await writeClaudeTranscript(home);
  const codex = await writeCodexTranscript(join(home, ".codex"));

  const found = await findRecent({ HOME: home });

  assertEquals(found, [claude, codex].toSorted());
});

Deno.test("without HOME, transcripts are found under USERPROFILE and CODEX_HOME, and a session is opened by its id prefix", async () => {
  await using fs = await createTempDir();
  const profile = join(fs.path, "profile");
  const codexHome = join(fs.path, "codex-home");
  const claude = await writeClaudeTranscript(profile);
  const codex = await writeCodexTranscript(codexHome);
  // Subagent transcripts already appear as the parent's tool results
  await writeJsonl(
    join(profile, ".claude", "projects", "-home-user-app", CLAUDE_ID, "subagents", "agent-1.jsonl"),
    [
      userRecord("2026-10-14T10:00:00Z", "subagent task"),
    ],
  );
  const old = join(profile, ".claude", "projects", "-home-user-app", `${OLD_ID}.jsonl`);
  await writeJsonl(old, [userRecord("2026-09-01T00:00:00Z", "last month")]);
  await Deno.utime(old, new Date("2026-09-01"), new Date("2026-09-01"));

  const windows = { USERPROFILE: profile, CODEX_HOME: codexHome };

  assertEquals(await findRecent(windows), [claude, codex].toSorted());
  assertEquals(await openByIdPrefix(windows), {
    path: codex,
    agent: "codex",
    id: CODEX_ID,
    missing: "세션 없음: 99999999",
  });

  const codexOnly = await findRecent({ CODEX_HOME: codexHome });

  assertEquals(codexOnly, [codex], "without a home directory only Codex is searched");
});

Deno.test("a Claude transcript becomes time-ordered user inputs, replies, finished tool calls, and notes", async () => {
  await using fs = await createTempDir();
  const file = join(fs.path, `${CLAUDE_ID}.jsonl`);
  await writeJsonl(file, [
    { type: "summary", summary: "records without a timestamp are skipped" },
    userRecord("2026-10-14T10:00:00Z", "Fix the header color", { cwd: "/home/user/app" }),
    userRecord("2026-10-14T10:00:01Z", "<command-caveat>meta</command-caveat>", { isMeta: true }),
    assistantRecord("2026-10-14T10:01:00Z", [
      { type: "text", text: "Replacing the color." },
      toolUse("t1", "Bash", { command: "sd old new a.css" }),
    ]),
    toolResult("2026-10-14T10:01:05Z", "t1", "error: no match", { isError: true }),
    {
      type: "queue-operation",
      timestamp: "2026-10-14T10:01:30Z",
      operation: "enqueue",
      content: "Use blue instead",
    },
    queuedInput("2026-10-14T10:01:30Z", "Use blue instead"),
    {
      type: "queue-operation",
      timestamp: "2026-10-14T10:01:31Z",
      operation: "remove",
      content: "Use blue instead",
    },
    queuedInput("2026-10-14T10:01:40Z", "<agent-message>review done</agent-message>", {
      isMeta: true,
    }),
    assistantRecord("2026-10-14T10:02:00Z", [
      toolUse("t2", "Edit", {
        file_path: "/home/user/app/a.css",
        old_string: "red",
        new_string: "blue",
      }),
      toolUse("t3", "Skill", { skill: "style-guide", args: "css" }),
      toolUse("t4", "Agent", {
        subagent_type: "Explore",
        description: "find usages",
        prompt: "Search",
      }),
      toolUse("t5", "Glob", { pattern: "**/*.css" }),
    ]),
    toolResult("2026-10-14T10:02:01Z", "t2", [{ type: "text", text: "updated" }]),
    assistantRecord("2026-10-14T10:03:00Z", [toolUse("t6", "Bash", { command: "python3 -c 1" })]),
    toolResult("2026-10-14T10:03:01Z", "t6", "denied", { isError: true, rejected: true }),
    userRecord("2026-10-14T10:04:00Z", "", {
      message: {
        role: "user",
        content: [{ type: "text", text: "<task-notification>build done</task-notification>" }],
      },
    }),
    queuedInput("2026-10-14T10:04:30Z", "<task-notification>test done</task-notification>"),
    // Compaction writes the summary after the boundary with an earlier time
    { type: "system", subtype: "compact_boundary", timestamp: "2026-10-14T10:05:00.765Z" },
    userRecord("2026-10-14T10:05:00.742Z", "Summary of earlier conversation", {
      isCompactSummary: true,
    }),
  ]);

  const session = await load(file);

  assertEquals(lastMessages(session), {
    first_prompt: "Fix the header color",
    prompt: "Use blue instead",
    reply: "Replacing the color.",
  });

  assertEquals({ ...session, events: [] }, {
    id: CLAUDE_ID,
    agent: "claude",
    cwd: "/home/user/app",
    events: [],
    chars: (await Deno.readTextFile(file)).length,
  });
  const events: Session["events"] = [
    { at: "2026-10-14T10:00:00.000Z", kind: "user", text: "Fix the header color" },
    { at: "2026-10-14T10:01:00.000Z", kind: "say", text: "Replacing the color." },
    {
      at: "2026-10-14T10:01:05.000Z",
      kind: "call",
      tool: "Bash",
      input: "sd old new a.css",
      output: "error: no match",
      failed: true,
      rejected: false,
    },
    { at: "2026-10-14T10:01:30.000Z", kind: "user", text: "Use blue instead" },
    { at: "2026-10-14T10:02:00.000Z", kind: "call", tool: "Skill", input: "style-guide css" },
    {
      at: "2026-10-14T10:02:00.000Z",
      kind: "call",
      tool: "Agent",
      input: "Explore find usages\nSearch",
    },
    { at: "2026-10-14T10:02:00.000Z", kind: "call", tool: "Glob", input: '{"pattern":"**/*.css"}' },
    {
      at: "2026-10-14T10:02:01.000Z",
      kind: "call",
      tool: "Edit",
      input: "/home/user/app/a.css\n- red\n+ blue",
      output: "updated",
      failed: false,
      rejected: false,
    },
    {
      at: "2026-10-14T10:03:01.000Z",
      kind: "call",
      tool: "Bash",
      input: "python3 -c 1",
      output: "denied",
      failed: true,
      rejected: true,
    },
    {
      at: "2026-10-14T10:04:00.000Z",
      kind: "user",
      text: "<task-notification>build done</task-notification>",
      auto: true,
    },
    {
      at: "2026-10-14T10:04:30.000Z",
      kind: "user",
      text: "<task-notification>test done</task-notification>",
      auto: true,
    },
    {
      at: "2026-10-14T10:05:00.742Z",
      kind: "user",
      text: "Summary of earlier conversation",
      auto: true,
    },
    { at: "2026-10-14T10:05:00.765Z", kind: "note", text: "대화 압축" },
  ];
  assertEquals(
    session.events,
    events,
    "an input sent mid-turn counts once from its attachment, not from the queue records repeating it",
  );
});

Deno.test("a Codex transcript keeps completed items and script failures, and marks automated or unknown sessions", async () => {
  await using fs = await createTempDir();
  const file = join(fs.path, `rollout-2026-10-14T10-00-00-${CODEX_ID}.jsonl`);
  await writeJsonl(file, [
    { type: "session_meta", payload: { id: CODEX_ID, cwd: "/home/user/app" } },
    item("2026-10-14T11:00:00Z", { type: "UserMessage", content: [{ text: "Run the tests" }] }),
    item("2026-10-14T11:00:30Z", { type: "Reasoning", text: "thinking" }),
    item("2026-10-14T11:01:00Z", {
      type: "CommandExecution",
      command: ["bash", "-lc", "deno test"],
      exit_code: 1,
      aggregated_output: "1 FAILED",
    }),
    item("2026-10-14T11:02:00Z", {
      type: "CommandExecution",
      command: "git status",
      exit_code: 0,
      stdout: "clean",
    }),
    item("2026-10-14T11:03:00Z", {
      type: "FileChange",
      changes: { "/home/user/app/a.ts": { unified_diff: "-a\n+b" } },
      status: "completed",
    }),
    responseItem("2026-10-14T11:04:00Z", {
      type: "custom_tool_call",
      call_id: "c1",
      input: "const x = 1",
    }),
    responseItem("2026-10-14T11:04:01Z", {
      type: "custom_tool_call_output",
      call_id: "c1",
      output: "SyntaxError: unexpected token",
    }),
    responseItem("2026-10-14T11:04:02Z", {
      type: "custom_tool_call_output",
      call_id: "c2",
      output: "Script completed",
    }),
    item("2026-10-14T11:05:00Z", { type: "WebSearch", query: "deno walk maxDepth" }),
    { type: "compacted", timestamp: "2026-10-14T11:06:00Z", payload: {} },
    item("2026-10-14T11:07:00Z", {
      type: "AgentMessage",
      content: [{ text: "Fixed the failure" }],
    }),
  ]);

  const session = await load(file, { agent: "codex" });

  assertEquals({ ...session, events: [], chars: 0 }, {
    id: CODEX_ID,
    agent: "codex",
    cwd: "/home/user/app",
    events: [],
    chars: 0,
    automated: false,
    unsupported: false,
  });
  assertEquals(session.events, [
    { at: "2026-10-14T11:00:00.000Z", kind: "user", text: "Run the tests" },
    {
      at: "2026-10-14T11:01:00.000Z",
      kind: "call",
      tool: "exec",
      input: "deno test",
      failed: true,
      output: "1 FAILED",
    },
    {
      at: "2026-10-14T11:02:00.000Z",
      kind: "call",
      tool: "exec",
      input: "git status",
      failed: false,
      output: "clean",
    },
    {
      at: "2026-10-14T11:03:00.000Z",
      kind: "call",
      tool: "patch",
      input: "/home/user/app/a.ts\n-a\n+b",
      failed: false,
    },
    {
      at: "2026-10-14T11:04:01.000Z",
      kind: "call",
      tool: "script",
      input: "const x = 1",
      failed: true,
      output: "SyntaxError: unexpected token",
    },
    {
      at: "2026-10-14T11:05:00.000Z",
      kind: "call",
      tool: "WebSearch",
      input: "deno walk maxDepth",
    },
    { at: "2026-10-14T11:06:00.000Z", kind: "note", text: "대화 압축" },
    { at: "2026-10-14T11:07:00.000Z", kind: "say", text: "Fixed the failure" },
  ]);

  const guardian = join(fs.path, "guardian.jsonl");
  await writeJsonl(guardian, [
    { type: "session_meta", payload: { cwd: "/home/user/app", thread_source: "guardian_review" } },
    item("2026-10-14T12:00:00Z", { type: "UserMessage", content: [{ text: "Review" }] }),
  ]);
  assertEquals((await load(guardian, { agent: "codex" })).automated, true);

  // Older format with messages but no completed items
  const legacy = join(fs.path, "legacy.jsonl");
  await writeJsonl(legacy, [
    responseItem("2026-10-14T13:00:00Z", {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Old format" }],
    }),
  ]);
  const unknown = await load(legacy, { agent: "codex" });
  assertEquals([unknown.unsupported, unknown.events], [true, []]);
});

Deno.test("a half-written last line is skipped until finished, and a broken line names its file and line", async () => {
  await using fs = await createTempDir();
  const file = join(fs.path, `${CLAUDE_ID}.jsonl`);
  await writeJsonl(file, [userRecord("2026-10-14T10:00:00Z", "Fix the header")]);
  await Deno.writeTextFile(file, `{"type":"user","timestamp":"2026-10-14T10:01:00Z"`, {
    append: true,
  });

  assertEquals((await load(file)).events.length, 1);

  await Deno.writeTextFile(file, ",\n", { append: true });

  await assertRejects(() => load(file), Error, `${file}:2 기록 해석 실패`);
});

Deno.test("conversation and last messages leave out automated inputs and repeat the first prompt only when there are several", () => {
  const session = (events: Session["events"]): Session => ({
    id: CLAUDE_ID,
    agent: "claude",
    cwd: "/home/user/app",
    chars: 0,
    events,
  });
  const notice = {
    at: "2026-10-14T10:00:30.000Z",
    kind: "user" as const,
    text: "<task-notification>done</task-notification>",
    auto: true,
  };
  const call = { at: "2026-10-14T10:00:40.000Z", kind: "call" as const, tool: "Bash", input: "ls" };
  const single = session([
    { at: "2026-10-14T10:00:00.000Z", kind: "user", text: "First request" },
    notice,
    call,
    { at: "2026-10-14T10:01:00.000Z", kind: "say", text: "Done" },
  ]);
  const several = session([
    ...single.events,
    { at: "2026-10-14T10:02:00.000Z", kind: "user", text: "Second request" },
  ]);

  assertEquals(lastMessages(single), { prompt: "First request", reply: "Done" });
  assertEquals(lastMessages(several), {
    first_prompt: "First request",
    prompt: "Second request",
    reply: "Done",
  });
  assertEquals(conversation(several), [
    { at: "2026-10-14T10:00:00.000Z", kind: "user", text: "First request" },
    { at: "2026-10-14T10:01:00.000Z", kind: "say", text: "Done" },
    { at: "2026-10-14T10:02:00.000Z", kind: "user", text: "Second request" },
  ]);
});

function findRecent(env: Record<string, string>) {
  return runWithEnv(env, `return (await findTranscripts(${SINCE})).toSorted();`);
}

/** The Codex session by its id prefix, and the error for an unknown id */
function openByIdPrefix(env: Record<string, string>) {
  return runWithEnv(
    env,
    `
    const path = await locate(${JSON.stringify(CODEX_ID.slice(0, 8))});
    const { agent, id } = await load(path);
    const missing = await locate("99999999").catch((error) => error.message);
    return { path, agent, id, missing };
  `,
  );
}

/**
 * Runs the body in a subprocess with only the given environment, since search roots are read at
 * module load, and returns its JSON result
 */
async function runWithEnv(env: Record<string, string>, body: string) {
  const module = new URL("./agent-transcript.ts", import.meta.url).href;
  const script = `
    import { findTranscripts, load, locate } from ${JSON.stringify(module)};
    console.log(JSON.stringify(await (async () => { ${body} })()));
  `;
  const { success, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["eval", "--no-config", script],
    clearEnv: true,
    env: { DENO_DIR, ...env },
  }).output();
  const decoder = new TextDecoder();
  if (!success) throw new Error(decoder.decode(stderr));
  return JSON.parse(decoder.decode(stdout));
}

/** Keeps the dependency cache when the subprocess has no home directory */
const DENO_DIR: string = Deno.env.get("DENO_DIR") ?? JSON.parse(
  new TextDecoder().decode(
    (await new Deno.Command(Deno.execPath(), { args: ["info", "--json"] }).output()).stdout,
  ),
).denoDir;

async function createTempDir() {
  const path = await Deno.realPath(await Deno.makeTempDir());
  return { path, [Symbol.asyncDispose]: () => Deno.remove(path, { recursive: true }) };
}

async function writeClaudeTranscript(home: string) {
  const path = join(home, ".claude", "projects", "-home-user-app", `${CLAUDE_ID}.jsonl`);
  await writeJsonl(path, [userRecord("2026-10-14T10:00:00Z", "Fix the header")]);
  return path;
}

async function writeCodexTranscript(codexHome: string) {
  const path = join(
    codexHome,
    "sessions",
    "2026",
    "10",
    "14",
    `rollout-2026-10-14T10-00-00-${CODEX_ID}.jsonl`,
  );
  await writeJsonl(path, [
    { type: "session_meta", payload: { id: CODEX_ID, cwd: "/home/user/app" } },
    item("2026-10-14T11:00:00Z", { type: "UserMessage", content: [{ text: "Run the tests" }] }),
  ]);
  return path;
}

async function writeJsonl(path: string, records: unknown[]) {
  await Deno.mkdir(dirname(path), { recursive: true });
  await Deno.writeTextFile(path, records.map((r) => JSON.stringify(r) + "\n").join(""));
}

function userRecord(at: string, text: string, extra: Record<string, unknown> = {}) {
  return { type: "user", timestamp: at, message: { role: "user", content: text }, ...extra };
}

function queuedInput(at: string, prompt: string, { isMeta = false } = {}) {
  return {
    type: "attachment",
    timestamp: at,
    attachment: { type: "queued_command", prompt, ...(isMeta && { isMeta }) },
  };
}

function assistantRecord(at: string, content: unknown[]) {
  return { type: "assistant", timestamp: at, message: { content } };
}

function toolUse(id: string, name: string, input: unknown) {
  return { type: "tool_use", id, name, input };
}

function toolResult(
  at: string,
  id: string,
  content: unknown,
  { isError = false, rejected = false }: { isError?: boolean; rejected?: boolean } = {},
) {
  return {
    type: "user",
    timestamp: at,
    message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
    ...(rejected ? { permissionDecision: { decision: "reject" } } : {}),
  };
}

function item(at: string, body: Record<string, unknown>) {
  return { type: "event_msg", timestamp: at, payload: { type: "item_completed", item: body } };
}

function responseItem(at: string, payload: Record<string, unknown>) {
  return { type: "response_item", timestamp: at, payload };
}
