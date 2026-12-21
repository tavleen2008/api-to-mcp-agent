# api-to-mcp + MCP Error Doctor

An automated TypeScript pipeline that converts **OpenAPI / Swagger JSON specifications** into tested, **Docker-sandboxed Model Context Protocol (MCP) servers**—with an LLM **self-repair loop**, **PostgreSQL run logging**, an **interactive chat client**, and **MCP Error Doctor**, a middleware wrapper that rewrites raw tool errors into agent-actionable recovery instructions.

---

## Why This Exists

Two common friction points show up when connecting LLMs to external APIs through MCP:

1. **Generated MCP servers break at runtime.** LLM-generated servers frequently hit subtle bugs (relative base URLs, bad path/query params, mismatched response handling, or `404`s on sample inputs) that only surface when the tools are actually invoked.
2. **Developer-facing errors stall chat-based agents.** Motivated by *"MCP Error Messages Written for Developers Hurt the Most Capable Agents Most"* (arXiv preprint, Sept 2026), chat agents **have no terminal access**. Returning errors like *"run `gh auth login` in your terminal"* or *"try again later"* provides no actionable MCP step. In the paper's findings:
   - Expired auth with CLI instructions: **45%** recovery vs. **84%** when naming the recovery MCP tool.
   - Rate limits with generic *"wait"*: **6%** recovery vs. **88%** with explicit retry guidance.

---

## What It Does

1. **OpenAPI Ingestion (`src/ingest.ts`)** — Fetches an OpenAPI 3.x or Swagger 2.0 `.json` spec, resolves relative `baseUrl` values (e.g., `/api/v3`) against the spec origin, and extracts up to 15 read-only `GET` endpoints with parameter metadata.
2. **Server & Smoke-Test Codegen (`src/codegen.ts`)** — Prompts Gemini (`gemini-3.5-flash-lite`) to pick the 3 most useful `GET` endpoints and emit:
   - `workspace/server.ts` (using `@modelcontextprotocol/server` v2 + `zod/v4`)
   - `workspace/smoke_tests.json` (sample arguments for each tool)
3. **Sandboxed Testing & Self-Repair (`src/repair.ts`, `sandbox/Dockerfile`)** — Runs the generated server inside a locked-down `node:22-alpine` container (`USER node`, `--read-only`, `--cap-drop=ALL`, `--memory=256m`, `--cpus=0.5`, `--tmpfs /tmp`, workspace mounted read-only). When any tool fails, Gemini receives the failing server code, smoke tests, and error output to patch `workspace/server.ts` (up to 3 retries).
4. **PostgreSQL Observability (`src/db.ts`)** — Creates the `pipeline_runs` table and logs `docker_test` and `repair` step outcomes, attempt counts, latency (`duration_ms`), token usage, estimated USD cost, and error strings. *(The schema also defines `ingest` and `codegen` step types for future instrumentation.)*
5. **Interactive MCP Chat Client (`src/chat.ts`)** — Connects directly to `./workspace/server.ts` over stdio, converts MCP tool schemas into Gemini `functionDeclarations`, executes tool calls, and returns answers in a REPL.
6. **MCP Error Doctor (`src/doctor.ts`)** — Provides `callToolWithDoctor()`, a drop-in wrapper around `client.callTool()`. When a response looks like an error (`isError` or HTTP `4xx/5xx` / auth / rate-limit / validation patterns), Gemini inspects the server's tool catalog and rewrites the error into a concise (max 3 sentences) recovery hint referencing exact MCP tool names—never CLI commands. Both `src/doctor.ts` and `src/eval_doc.ts` wrap Gemini calls with exponential backoff (`generateWithRetry`) for `429`/`503` spikes.

---

## Architecture

```mermaid
flowchart TD
    subgraph P1["1. Build, Sandbox & Self-Repair Pipeline"]
        direction TB
        A["OpenAPI / Swagger Spec (JSON)"] --> B["Ingest (src/ingest.ts)<br/>Resolves baseUrl & extracts up to 15 GET endpoints"]
        B --> C["Codegen (src/codegen.ts)<br/>Gemini generates server.ts + smoke_tests.json"]
        C --> D["Docker Sandbox (sandbox/Dockerfile)<br/>Read-only container, non-root, cap-drop=ALL"]
        D --> G{"All smoke tests pass?"}
        G -- "No (max 3 retries)" --> E["Self-Repair (src/repair.ts)<br/>Gemini patches workspace/server.ts"]
        E --> D
        G -- "Yes" --> W["Verified Workspace<br/>workspace/server.ts + smoke_tests.json"]
    end

    subgraph P2["2. Runtime Clients & Error Doctor"]
        direction TB
        U["User / Chat Agent<br/>(No Terminal Access)"] --> CH["CLI Chat Client (src/chat.ts)<br/>Direct stdio MCP + Gemini function calling"]
        CH --> S["Generated MCP Server<br/>(workspace/server.ts)"]
        U2["Agent Using Middleware"] --> M["Error Doctor (src/doctor.ts)<br/>callToolWithDoctor()"]
        M -- "Forward tool call" --> S2["MCP Server"]
        S2 -- "Tool response" --> H{"looksLikeError()?<br/>(isError / 4xx / 5xx / auth / 429)"}
        H -- "No" --> OK["Return raw result"]
        OK --> U2
        H -- "Yes" --> R["diagnoseError() (Gemini + retry)<br/>Rewrites using tool schemas (no CLI cmds)"]
        R --> U2
    end

    subgraph P3["3. Observability"]
        DB[("PostgreSQL (mcp_logs)<br/>pipeline_runs table")]
    end

    W ==> S
    D -. "docker_test status, latency, errors" .-> DB
    E -. "repair latency, tokens, cost" .-> DB
```

---

## Benchmark Results

All numbers below come directly from the latest saved outputs (`eval_results.json` and `eval_doctor_results.json`).

### 1. OpenAPI → Sandboxed MCP Server (`src/eval.ts`)

Evaluated across 5 public `.json` OpenAPI/Swagger specs with Docker smoke testing and up to 3 self-repair retries (`eval_results.json`):

| API | Spec Format | Passed | Attempts | Tools Passed | Total Time |
| :--- | :--- | :---: | :---: | :---: | :---: |
| Frankfurter (Currency) | OpenAPI JSON | ✅ | 1 | 3/3 | 12.1s |
| Petstore v3 | OpenAPI 3 JSON | ✅ | 2 | 3/3 | 21.7s |
| httpbin | Swagger 2.0 JSON | ❌ | 4 | 2/3 | 38.3s |
| DummyJSON | OpenAPI JSON | ✅ | 1 | 3/3 | 8.7s |
| Swagger Petstore v2 | Swagger 2.0 JSON | ✅ | 2 | 3/3 | 20.3s |

- **First-try pass rate:** **2/5 (40%)** (Frankfurter, DummyJSON)
- **Post-repair pass rate:** **4/5 (80%)** (Petstore v3 and Swagger Petstore v2 both repaired on attempt 2)
- **Total tools passing:** **14/15 (93.3%)**

### 2. MCP Error Doctor A/B Benchmark (`src/eval_doc.ts`)

Evaluates simulated tool failures with raw errors vs. Error Doctor hints across 4 categories (`eval_doctor_results.json`):

| Scenario | Category | Raw Recovered | Raw Steps | Doctor Recovered | Doctor Steps | Doctor Tokens | Doctor Latency |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `auth_expired_repos` | `auth_expired` (`401`) | ✅ | 3 | ✅ | 3 | 366 | 2,628 ms |
| `rate_limit_weather` | `rate_limit` (`429`) | ✅ | 3 | ✅ | 3 | 456 | 1,040 ms |
| `bad_id_petstore` | `bad_id` (`404`) | ✅ | 2 | ✅ | 2 | 0 | 0 ms |
| `bad_date_format` | `bad_format` (`400`) | ✅ | 1 | ✅ | 1 | 0 | 0 ms |

- **Takeaway:** In this 4-scenario run, both raw and Doctor modes achieved **4/4 (100%)** recovery—small 2-tool simulated catalogs are easy for `gemini-3.5-flash-lite` to navigate even from raw errors.
- **Overhead:** Error Doctor added **0 tokens / 0 ms** when no error was triggered (`bad_id_petstore`, `bad_date_format`) and **822 tokens / 3,668 ms total** across the 2 scenarios where it rewrote errors.

---

## Tech Stack

- **Runtime & Language:** Node.js 22, TypeScript `7.1.2`, `tsx` (`^4.23.16`), ESM (`"type": "module"`)
- **MCP & Validation:** `@modelcontextprotocol/server` (`^2.6.0`), `@modelcontextprotocol/client` (`^2.6.0`), `zod` (`^4.6.7`, imported via `zod/v4`)
- **AI SDK & Model:** `@google/genai` (`^3.12.0`) using `gemini-3.5-flash-lite`
- **Sandboxing:** Docker (`node:22-alpine`, non-root `node` user, read-only rootfs, `--cap-drop=ALL`)
- **Observability:** PostgreSQL 16 (`pg` `^8.23.1`), `dotenv` (`^18.0.10`)

---

## Quickstart

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment Variables

Create a `.env` file in `api-to-mcp/`:

```dotenv
GEMINI_API_KEY=your_gemini_api_key_here
DATABASE_URL=postgresql://postgres:postgres@localhost:5433/mcp_logs
```

> `src/db.ts` falls back to `postgresql://postgres:postgres@localhost:5432/mcp_logs` if `DATABASE_URL` is unset. Always set `DATABASE_URL` in `.env` if you expose Postgres on host port `5433` (below).

### 3. Build the Sandbox Image

```bash
docker build -t mcp-sandbox ./sandbox
```

### 4. Start PostgreSQL in Docker

*(Maps host port `5433` → container port `5432` to avoid colliding with a local Postgres install.)*

```bash
docker run -d --name mcp-postgres \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=mcp_logs \
  -p 5433:5432 \
  postgres:16-alpine
```

### 5. Run the Scripts

```bash
# Generate server.ts + smoke_tests.json from the default OpenAPI spec (Frankfurter)
npx tsx src/codegen.ts

# Test & self-repair workspace/server.ts inside Docker (logs to Postgres)
npx tsx src/repair.ts

# Chat interactively with the generated MCP server (note: direct stdio, does not wrap Error Doctor yet)
npx tsx src/chat.ts

# Run the 5-API OpenAPI-to-MCP benchmark → writes ./eval_results.json
npx tsx src/eval.ts

# Run the Error Doctor A/B benchmark → writes ./eval_doctor_results.json
npx tsx src/eval_doc.ts
```

### 6. Inspect Logged Runs in PostgreSQL

```bash
docker exec -it mcp-postgres psql -U postgres -d mcp_logs -c \
  "SELECT spec_url, step, status, attempt, duration_ms, input_tokens, output_tokens, cost_usd FROM pipeline_runs ORDER BY id DESC LIMIT 20;"
```

---

## Project Structure

```text
api-to-mcp/
├── sandbox/
│   └── Dockerfile              # Read-only, non-root node:22-alpine MCP sandbox image
├── src/
│   ├── ingest.ts               # OpenAPI 3 / Swagger 2 JSON parser (resolves baseUrl)
│   ├── codegen.ts              # Gemini MCP server + smoke test generator
│   ├── repair.ts               # Docker smoke-test runner, self-repair loop, DB logging
│   ├── db.ts                   # PostgreSQL pool, schema init, token/cost logger
│   ├── chat.ts                 # Interactive CLI chat client for workspace/server.ts
│   ├── doctor.ts               # MCP Error Doctor middleware (looksLikeError + diagnoseError)
│   ├── eval.ts                 # 5-API OpenAPI-to-MCP benchmark
│   └── eval_doc.ts             # 4-scenario Raw vs. Error Doctor A/B benchmark
├── workspace/
│   ├── server.ts               # Latest generated MCP server
│   └── smoke_tests.json        # Auto-generated smoke tests for server.ts
├── eval_results.json           # Latest output from src/eval.ts
├── eval_doctor_results.json    # Latest output from src/eval_doc.ts
├── package.json
└── tsconfig.json
```

---

## Known Limitations

- **JSON specs only:** `src/ingest.ts` parses JSON only (no YAML OpenAPI specs) and caps output to the first 15 `GET` endpoints (read-only).
- **Partial DB instrumentation:** Currently only `src/repair.ts` (`docker_test` and `repair`) writes to `pipeline_runs`; `ingest`, `codegen`, and `doctor` are not yet logged.
- **`src/chat.ts` is direct:** The interactive chat client calls `client.callTool()` directly and is not yet wired through `callToolWithDoctor()`.
- **Estimated pricing:** Cost calculation in `src/db.ts` uses approximate flash-lite rates (`$0.075` / 1M input tokens, `$0.30` / 1M output tokens).

---

## Reference

- *MCP Error Messages Written for Developers Hurt the Most Capable Agents Most* (arXiv preprint, September 2026)
