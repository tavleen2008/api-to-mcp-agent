# api-to-mcp + MCP Error Doctor

Generates a read-only MCP server from an OpenAPI/Swagger JSON spec, smoke-tests it in Docker, asks an LLM to repair failures, and lets you chat with the live API.

It also includes **Error Doctor**, a wrapper that rewrites tool errors into next steps a chat agent can take. The idea comes from [MCP Error Messages Written for Developers Hurt the Most Capable Agents Most](https://arxiv.org/abs/2609.35381) (Xu & Wu, 2026).

## How it works

```mermaid
flowchart TD
  A[OpenAPI spec] --> B[Ingest GET endpoints]
  B --> C[Gemini writes server + smoke tests]
  C --> D[Smoke test in Docker]
  D -->|fail, max 3 retries| E[Gemini repairs server.ts]
  E --> D
  D -->|pass| F[Chat client]
  F -->|tool call| G[MCP server in Docker]
  G --> H{Error?}
  H -->|no| F
  H -->|yes| I[Error Doctor rewrites the error]
  I -->|recovery hint| F
```

## Safety

The server code is written by an LLM, so it is treated as untrusted:

- It runs in a read-only, non-root container with all capabilities dropped and CPU and memory limits.
- The container is on an internal network. Outbound traffic goes through a proxy that only allows the target API's host.
- Any non-2xx response becomes an error. This check lives outside `server.ts`, so the repair step cannot delete it.

## Results

Small runs, one each. Treat them as a sanity check, not a benchmark.

### Server generation

| API | Result | Attempts | Tools passed |
| --- | --- | --- | --- |
| Frankfurter | pass | 1 | 3/3 |
| httpbin | pass | 1 | 3/3 |
| DummyJSON | pass | 1 | 3/3 |
| Petstore v3 | fail | 4 | 2/3 |
| Swagger Petstore v2 | fail | 4 | 2/3 |

**3/5 APIs and 13/15 tools passed.** Both failures ended on `404 Pet not found` for a sample ID. The repair step did not turn any failing API into a passing one in this run.

### Error Doctor (4 simulated scenarios)

| Scenario | Raw error | Regex strip | Doctor |
| --- | --- | --- | --- |
| Expired auth with CLI instruction | pass | fail | pass |
| Rate limit | pass | pass | pass |
| Wrong ID type | pass | pass | pass |
| Undocumented export format | fail | fail | fail |
| **Recovered** | **3/4** | **2/4** | **3/4** |

Doctor did **not** beat raw errors here, and it adds several seconds per rewrite. Stripping the CLI instruction also removed the `scope` the agent needed.

## Setup

Needs Node.js 22, Docker and a Gemini API key.

```bash
npm install
docker build -t mcp-sandbox ./sandbox
docker run -d --name mcp-postgres -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=mcp_logs -p 5433:5432 postgres:16-alpine
```

Create `.env`:

```
GEMINI_API_KEY=your_key
DATABASE_URL=postgresql://postgres:postgres@localhost:5433/mcp_logs
```

## Usage

```bash
npx tsx src/codegen.ts      # generate a server (Frankfurter by default)
npx tsx src/repair.ts       # test and repair it in Docker
npx tsx src/chat.ts         # chat; add raw, strip or doctor to pick a mode
npx tsx src/eval.ts         # server generation eval
npx tsx src/eval_doc.ts     # Error Doctor comparison
```

## Limitations

- JSON specs only, `GET` endpoints only, no API authentication.
- Repair changes `server.ts` but not the sample arguments, so it cannot fix a sample ID that does not exist.
- Only test and repair steps are logged to PostgreSQL, so cost totals are incomplete.
- The Doctor scenarios are simulated, few, and run once.

## Next

- 20+ scenarios with repeated runs.
- Unit tests and CI.
