# deno-pile

A pile of small Deno modules, imported by URL. Not published to JSR.

## Usage

Pin a commit hash so the module never changes under you:

```ts ignore
import { load } from "https://raw.githubusercontent.com/jeiea/deno-pile/<commit>/src/agent-transcript.ts";
```

## Modules

### agent-transcript

Find Claude Code, Codex, and Pi transcript files and normalize all formats into one event list.

- `findTranscripts(since)`, `locate(id)`: search the folders from `sessionRoots(env)`:
  `$CLAUDE_CONFIG_DIR/projects` (`~/.claude/projects` by default), `$CODEX_HOME/sessions`
  (`~/.codex/sessions`), and `$PI_CODING_AGENT_SESSION_DIR` (`$PI_CODING_AGENT_DIR/sessions`, or
  `~/.pi/agent/sessions`). The home directory is `HOME`, or `USERPROFILE` on Windows
- `agentOf(path)`, `sessionIdOf(agent, path)`: the agent of a found file and its session id. A
  forked Codex file keeps both ids
- `load(file, { agent, branch })`: parse a transcript into a session of user inputs, replies, tool
  calls, and notes. For Pi, `branch: "current"` (default) follows the last entry, `"all"` lists
  every branch with shared ancestors once
- `conversation(session)`, `lastMessages(session)`: user inputs and replies without automated inputs
- `messageOf(agent, record)`: one record's visible message with its progress or final phase and
  answering model when recorded on the message. Codex records the model on the turn instead. Private
  reasoning is left out
- `toolEvents(agent, records)`: tool calls and results with the records they come from. A Codex
  script appears only when it fails, since its commands appear on their own
- `piBranch(records, { leafId })`: the Pi records from the root to the leaf, as given

## License

MIT
