# deno-pile

A pile of small Deno modules, imported by URL. Not published to JSR.

## Usage

Pin a commit hash so the module never changes under you:

```ts ignore
import { load } from "https://raw.githubusercontent.com/jeiea/deno-pile/<commit>/src/agent-transcript.ts";
```

## Modules

### agent-transcript

Find Claude Code and Codex transcript files and normalize both formats into one event list.

- `findTranscripts(since)`, `locate(id)`: search `~/.claude/projects` and `$CODEX_HOME/sessions`
  (`~/.codex/sessions` by default). The home directory is `HOME`, or `USERPROFILE` on Windows
- `load(file)`: parse a transcript into a session of user inputs, replies, tool calls, and notes
- `conversation(session)`, `lastMessages(session)`: user inputs and replies without automated inputs

## License

MIT
