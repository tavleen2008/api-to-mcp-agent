# api-to-mcp + MCP Error Doctor 🩺

An automated pipeline that turns any **OpenAPI specification** into a tested, sandboxed **Model Context Protocol (MCP) server**—complete with **self-repair inside a locked-down Docker container**, **PostgreSQL cost/latency observability**, and **MCP Error Doctor**, a middleware proxy that rewrites developer-facing errors into actionable recovery hints for chat-based AI agents.

---

## 🎯 The Problem

Two major bottlenecks break real-world AI agent tool integrations:

1. **Fragile API-to-MCP Generation:** Generating MCP servers from OpenAPI specs often produces subtle runtime bugs (relative base URLs, wrong parameter types, missing schema details) that fail silently until an agent calls them.
2. **Developer-Facing Errors Stall Agents:** Inspired by *"MCP Error Messages Written for Developers Hurt the Most Capable Agents Most"* (arXiv preprint, Sept 2026), chat-based agents **have no terminal/shell access**. When an MCP server returns errors like *"run `gh auth login` in your terminal"* or *"try again later"*, agents stall:
   - Expired auth with CLI instructions: **45%** recovery vs. **84%** when given the exact MCP tool name.
   - Rate limits with *"wait"*: **6%** recovery vs. **88%** when instructed to wait and retry a specific tool.

---

## 💡 The Solution

This repository solves both problems end-to-end:

1. **`api-to-mcp` Pipeline:** Ingests an OpenAPI JSON spec, generates an MCP server with Gemini, executes smoke tests inside a **read-only Docker sandbox**, and runs an automated **self-repair loop** until tools pass.
2. **PostgreSQL Observability (`src/db.ts`):** Permanently logs every step (`codegen`, `docker_test`, `repair`), latency (`duration_ms`), token usage, and estimated USD cost in PostgreSQL.
3. **MCP Error Doctor (`src/doctor.ts`):** Sits as a proxy between the agent and MCP server. Whenever a tool fails (`isError`, HTTP `4xx/5xx`, `401`, `429`, `404`), it inspects the server's available tool schemas and rewrites the raw error into a concise, **agent-actionable recovery instruction** (no terminal commands—only exact MCP tool names and parameters).

---

## 🏗️ Architecture

```mermaid
flowchart TD
    subgraph P1["1. Build & Self-Repair Pipeline"]
        direction TB
        A["OpenAPI Spec (JSON)"] --> B["Ingest (src/ingest.ts)<br/>Parses spec, resolves baseUrl & GET endpoints"]
        B --> C["Codegen (src/codegen.ts)<br/>Gemini generates server.ts + smoke_tests.json"]
        C --> D["Docker Sandbox (Read-Only)<br/>Runs smoke tests via stdio MCP"]
        D --> G{"All tests pass?"}
        G -- "No (up to 3 retries)" --> E["Self-Repair (src/repair.ts)<br/>Gemini patches workspace/server.ts"]
        E --> D
        G -- "Yes" --> W["Verified Artifacts<br/>workspace/server.ts + smoke_tests.json"]
    end

    subgraph P2["2. Runtime + MCP Error Doctor Proxy"]
        direction TB
        U["User Goal / Chat Agent<br/>(No Terminal Access)"] -- "Tool call" --> M["MCP Error Doctor Proxy<br/>(src/doctor.ts)"]
        M -- "Forward call" --> S["Sandboxed MCP Server<br/>(workspace/server.ts)"]
        S -- "Tool response" --> H{"Is error?<br/>(isError / 4xx / 5xx)"}
        H -- "No" --> OK["Return raw result"]
        OK --> U
        H -- "Yes" --> R["Error Rewriter (Gemini)<br/>Reads tool schemas → actionable hint<br/>(no CLI commands)"]
        R --> U
    end

    subgraph P3["3. Observability"]
        DB[("PostgreSQL (mcp_logs)<br/>pipeline_runs table")]
    end

    W ==> S
    C -. "Latency, tokens, cost" .-> DB
    D -. "Test status & errors" .-> DB
    E -. "Repair latency & tokens" .-> DB
```

---

## 📊 Benchmark Results

### 1. OpenAPI → Sandboxed MCP Server (`src/eval.ts`)

Tested across public OpenAPI specifications with automated Docker self-repair (max 3 retries):

| API | Passed | Attempts | Tools Passed | Total Time |
| :--- | :---: | :---: | :---: | :---: |
| Frankfurter (Currency) | ✅ | 1 | 3/3 | 14.3s |
| Petstore v3 (auto-repaired 404) | ✅ | 2 | 3/3 | 23.1s |
| DummyJSON | ✅ | 1 | 3/3 | 9.5s |

- **Valid OpenAPI Specs:** **2/3 (67%)** passed on Attempt 1 → **3/3 (100%)** passed after automated Docker self-repair (**9/9 tools passing**).
- **Self-Repair Proof:** On Petstore v3, `get_pet_by_id` failed with `HTTP 404` on Attempt 1. The repair loop patched `workspace/server.ts` and achieved 3/3 passing on Attempt 2.

### 2. MCP Error Doctor A/B Benchmark (`src/eval_doc.ts`)

Evaluates **Raw Errors** vs. **Error Doctor Rewritten Hints** across 4 failure categories:

- `auth_expired_repos` — `401 Unauthorized` (`gh auth login` vs. `refresh_auth_token`)
- `rate_limit_weather` — `429 Too Many Requests` (`try again later` vs. `wait_seconds` + retry)
- `bad_id_petstore` — `404 Not Found` (`HTTP 404` vs. `find_pets_by_status` lookup)
- `bad_date_format` — `400 Invalid Date` (format correction hint)

> Run `npx tsx src/eval_doc.ts` to generate `./eval_doctor_results.json` with your live Before vs. After recovery rate table.

---

## 🛠️ Tech Stack

- **Runtime & Language:** Node.js 22, TypeScript (`tsx`)
- **Protocol:** Model Context Protocol (`@modelcontextprotocol/sdk`) + Zod
- **AI Engine:** Google Gemini (`@google/genai` — `gemini-3.5-flash-lite`)
- **Sandboxing:** Docker (`node:22-alpine`, read-only execution)
- **Observability:** PostgreSQL 16 (`pg` client, token & USD cost tracking)

---

## 🚀 Quickstart

### 1. Install Dependencies

```bash
npm install
```

### 2. Environment Variables

Create a `.env` file in the project root:

```dotenv
GEMINI_API_KEY=your_gemini_api_key_here
DATABASE_URL=postgresql://postgres:postgres@localhost:5433/mcp_logs
```

### 3. Start PostgreSQL in Docker

*(Using host port `5433` to avoid conflicts with any local Postgres service on `5432`.)*

```bash
docker run -d --name mcp-postgres -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=mcp_logs -p 5433:5432 postgres:16-alpine
```

### 4. Run the Pipelines

```bash
# Run the OpenAPI-to-MCP benchmark & log cost/latency to Postgres
npx tsx src/eval.ts

# Run the MCP Error Doctor Before vs. After A/B benchmark
npx tsx src/eval_doc.ts

# Inspect logged runs, latency, tokens, and USD cost in Postgres
docker exec -it mcp-postgres psql -U postgres -d mcp_logs -c "SELECT spec_url, step, status, attempt, duration_ms, input_tokens, output_tokens, cost_usd FROM pipeline_runs ORDER BY id DESC LIMIT 20;"
```

---

## 📁 Project Structure

```text
api-to-mcp/
├── sandbox/
│   └── Dockerfile            # Locked-down Docker sandbox for generated servers
├── src/
│   ├── ingest.ts             # OpenAPI JSON parser (resolves relative baseUrls)
│   ├── codegen.ts            # Gemini MCP server + smoke test generator
│   ├── repair.ts             # Docker test runner + automated self-repair loop
│   ├── db.ts                 # PostgreSQL logger (latency, tokens, USD cost)
│   ├── doctor.ts             # MCP Error Doctor proxy & error rewriter
│   ├── eval.ts               # Multi-API OpenAPI-to-MCP benchmark
│   └── eval_doc.ts           # Before vs. After Error Doctor A/B benchmark
└── workspace/
    ├── server.ts             # Latest generated MCP server
    └── smoke_tests.json      # Auto-generated smoke tests
```

---

## 📚 Reference

- *MCP Error Messages Written for Developers Hurt the Most Capable Agents Most* (arXiv preprint, September 2026)
