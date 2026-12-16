# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Build and Development Commands

Use Bun for dependency installation, the lockfile, package scripts, and CI; do not use npm or package-lock.json. TypeScript execution is intentionally mixed: `run_ts()` file scripts, `scenario-runner.ts`, and `server.sh` use Bun 1.4.0+ when present with the version-gated tsx fallback in `lib/bun-gate.sh`; stdin/heredoc scripts and the test runner stay on Node/tsx. `DEV_BROWSER_FORCE_TSX=1` is the escape hatch. Never use `bun x tsx` — it launches tsx, which then spawns Node anyway.

```bash
# Install dependencies (from skills/dev-browser/ directory)
cd skills/dev-browser && bun install --frozen-lockfile

# Start the dev-browser server
cd skills/dev-browser && bun run start-server

# Run dev mode with watch
cd skills/dev-browser && bun run dev

# Run tests (uses vitest)
cd skills/dev-browser && bun run test

# Run TypeScript check
cd skills/dev-browser && bunx tsc --noEmit
```

## Important: Before Completing Code Changes

**Always run these checks before considering a task complete:**

1. **TypeScript check**: `bunx tsc --noEmit` - Ensure no type errors
2. **Tests**: `bun run test` - Ensure all tests pass

Common TypeScript issues in this codebase:

- Use `import type { ... }` for type-only imports (required by `verbatimModuleSyntax`)
- Browser globals (`document`, `window`) in `page.evaluate()` callbacks need `declare const document: any;` since DOM lib is not included

## Project Architecture

### Overview

This is a browser automation tool designed for developers and AI agents. It solves the problem of maintaining browser state across multiple script executions - unlike Playwright scripts that start fresh each time, dev-browser keeps pages alive and reusable.

### Structure

All source code lives in `skills/dev-browser/`:

- `src/index.ts` - Server: launches persistent Chromium context, exposes HTTP API for page management
- `src/client.ts` - Client: connects to server, retrieves pages by name via CDP
- `src/types.ts` - Shared TypeScript types for API requests/responses
- `src/dom/` - DOM tree extraction utilities for LLM-friendly page inspection
- `builtins/start-server.ts` - Entry point to start the server
- `builtins/` - the published command surface: one backend per dispatcher verb.
  Throwaway per-task scripts do NOT belong here — write them to the scratch dir
  (`dev-browser.sh --scratch-dir`, i.e. `~/claude-tmp/<slug>/dev-browser/`), and
  keep private reusable tools in `~/dev-browser-private/scripts/`.
- `tmp/` - Directory for temporary automation scripts

### Path Aliases

The project uses `@/` as a path alias to `./src/`. This is configured in both `package.json` (via `imports`) and `tsconfig.json` (via `paths`).

```typescript
// Import from src/client.ts
import { connect } from "@/client.js";

// Import from src/index.ts
import { serve } from "@/index.js";
```

### How It Works

1. **Server** (`serve()` in `src/index.ts`):
   - Launches Chromium with `launchPersistentContext` (preserves cookies, localStorage)
   - Exposes HTTP API on port 9222 for page management
   - Exposes CDP WebSocket endpoint on port 9223
   - Pages are registered by name and persist until explicitly closed

2. **Client** (`connect()` in `src/client.ts`):
   - Connects to server's HTTP API
   - Uses CDP `targetId` to reliably find pages across reconnections
   - Returns standard Playwright `Page` objects for automation

3. **Key API Endpoints**:
   - `GET /` - Returns CDP WebSocket endpoint
   - `GET /pages` - Lists all named pages
   - `POST /pages` - Gets or creates a page by name (body: `{ name: string }`)
   - `DELETE /pages/:name` - Closes a page

### Usage Pattern

```typescript
import { connect } from "@/client.js";

const client = await connect("http://localhost:9222");
const page = await client.page("my-page"); // Gets existing or creates new
await page.goto("https://example.com");
// Page persists for future scripts
await client.disconnect(); // Disconnects CDP but page stays alive on server
```

## Runtime Guidelines

- Use the local `./node_modules/.bin/tsx` when a TypeScript file must run under tsx; package-runner shims add avoidable startup cost
- Use `dotenv` or similar if you need to load `.env` files
- Use `node:fs` for file system operations
