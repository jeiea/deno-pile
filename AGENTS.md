# AGENTS.md

## Overview

A pile of small Deno modules imported directly by URL, not published to JSR. Each module is a single
self-contained file under `src/` with its own tests.

Consumers pin a commit:

```ts ignore
import { load } from "https://raw.githubusercontent.com/jeiea/deno-pile/<commit>/src/agent-transcript.ts";
```

## Rules

- No relative imports between modules: each file must work when fetched alone by URL
- Use inline `jsr:` specifiers in modules, since URL consumers do not read this repo's `deno.json`
  import map. `no-import-prefix` lint rule is excluded for this reason
- Tests may use the import map
- Test fixtures are synthetic only: no real session content, personal paths, user names, or company
  information. Use neutral paths such as `/home/user`

## Commands

```bash
# Check fmt, lint, types, and tests. NO_COLOR=1 disables colored output
deno task ci
```
