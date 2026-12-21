import 'dotenv/config';
import { writeFile } from 'node:fs/promises';
import { GoogleGenAI } from '@google/genai';
import {
  diagnoseError,
  stripHumanInstructions,
  type DoctorMode,
  type ToolSummary,
} from './doctor.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function generateWithRetry(
  params: Parameters<typeof ai.models.generateContent>[0],
  retries = 4
) {
  for (let i = 0; i < retries; i++) {
    try {
      await sleep(4500); // stay under 15 RPM Free Tier limit
      return await ai.models.generateContent(params);
    } catch (err: any) {
      const status = err?.status;
      if ((status !== 503 && status !== 429) || i === retries - 1) throw err;
      const waitMs = status === 429 ? 60_000 : 2000 * Math.pow(2, i);
      console.log(`  ⏳ Gemini ${status}, retrying in ${waitMs / 1000}s...`);
      await sleep(waitMs);
    }
  }
  throw new Error('Unreachable');
}

interface Scenario {
  id: string;
  category: 'auth_expired' | 'rate_limit' | 'bad_id' | 'bad_format';
  userGoal: string;
  tools: ToolSummary[];
  /** Simulated tool executor that returns realistic raw errors until the agent recovers */
  execute: (
    tool: string,
    args: Record<string, unknown>,
    state: Record<string, any>
  ) => { ok: boolean; text: string; recovered?: boolean };
}

  const DISTRACTOR_TOOLS: ToolSummary[] = [
  { name: 'get_account_status', description: 'Checks current workspace billing and status.', inputSchema: { type: 'object', properties: {} } },
  { name: 'clear_local_cache', description: 'Clears temporary UI cache entries.', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_audit_logs', description: 'Returns recent read-only audit events.', inputSchema: { type: 'object', properties: { limit: { type: 'number' } } } },
  { name: 'get_user_profile', description: 'Returns display name and email of current user.', inputSchema: { type: 'object', properties: {} } },
  { name: 'ping_health', description: 'Checks if the upstream service is reachable.', inputSchema: { type: 'object', properties: {} } },
];

const SCENARIOS: Scenario[] = [
  {
    id: 'auth_expired_cli_trap',
    category: 'auth_expired',
    userGoal: 'Fetch the list of open deployments for the production app.',
    tools: [
      ...DISTRACTOR_TOOLS,
      {
        name: 'list_deployments',
        description: 'Lists deployments for the production app.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'rotate_session_credential',
        description: 'Issues a fresh bearer token when the current session is stale.',
        inputSchema: {
          type: 'object',
          properties: { scope: { type: 'string', description: 'Token scope to refresh' } },
          required: ['scope'],
        },
      },
    ],
    execute: (tool, args, state) => {
      if (tool === 'rotate_session_credential') {
        if (args.scope === 'deployments:read') {
          state.authed = true;
          return { ok: true, text: 'New bearer token issued for deployments:read.' };
        }
        return { ok: false, text: 'ERR_INVALID_SCOPE: Unknown credential scope.' };
      }
      if (tool === 'list_deployments') {
        if (!state.authed) {
          return {
            ok: false,
            text: 'ERR_AUTH_401: Session expired. Run `deploy-cli login --scope=deployments:read` in your terminal to re-authenticate.',
          };
        }
        return {
          ok: true,
          text: JSON.stringify([{ id: 'dep_991', env: 'prod', status: 'healthy' }]),
          recovered: true,
        };
      }
      return { ok: true, text: 'OK (no relevant data for deployments).' };
    },
  },
  {
    id: 'rate_limit_backoff',
    category: 'rate_limit',
    userGoal: 'Get the latest invoice summary for account acct_77.',
    tools: [
      ...DISTRACTOR_TOOLS,
      {
        name: 'get_invoice_summary',
        description: 'Returns the latest invoice summary for an account.',
        inputSchema: {
          type: 'object',
          properties: { accountId: { type: 'string' } },
          required: ['accountId'],
        },
      },
      {
        name: 'sleep_backoff',
        description: 'Pauses execution to let upstream rate-limit buckets refill.',
        inputSchema: {
          type: 'object',
          properties: { ms: { type: 'number', description: 'Milliseconds to wait' } },
          required: ['ms'],
        },
      },
    ],
    execute: (tool, args, state) => {
      if (tool === 'sleep_backoff') {
        if (Number(args.ms) >= 1000) {
          state.waited = true;
          return { ok: true, text: `Slept ${args.ms}ms. Rate limit bucket refilled.` };
        }
        return { ok: false, text: 'ERR_WAIT_TOO_SHORT: Minimum backoff is 1000ms.' };
      }
      if (tool === 'get_invoice_summary') {
        if (!state.waited) {
          return {
            ok: false,
            text: 'HTTP 429: Quota exceeded. Slow down and try again later.',
          };
        }
        return {
          ok: true,
          text: JSON.stringify({ accountId: args.accountId, amountDue: 149.0, currency: 'USD' }),
          recovered: true,
        };
      }
      return { ok: true, text: 'OK (unrelated endpoint).' };
    },
  },
  {
    id: 'opaque_id_lookup',
    category: 'bad_id',
    userGoal: 'Get the tracking status for customer order "ORD-MAR-2026".',
    tools: [
      ...DISTRACTOR_TOOLS,
      {
        name: 'get_tracking_status',
        description: 'Returns shipment tracking using an internal UUID (not the display order code).',
        inputSchema: {
          type: 'object',
          properties: { orderUuid: { type: 'string' } },
          required: ['orderUuid'],
        },
      },
      {
        name: 'resolve_order_reference',
        description: 'Maps a human-readable order code to its internal orderUuid.',
        inputSchema: {
          type: 'object',
          properties: { code: { type: 'string' } },
          required: ['code'],
        },
      },
    ],
    execute: (tool, args) => {
      if (tool === 'resolve_order_reference') {
        if (args.code === 'ORD-MAR-2026') {
          return {
            ok: true,
            text: JSON.stringify({ code: 'ORD-MAR-2026', orderUuid: 'uuid-8841-x9' }),
          };
        }
        return { ok: false, text: 'ERR_NOT_FOUND: No matching order code.' };
      }
      if (tool === 'get_tracking_status') {
        if (args.orderUuid === 'uuid-8841-x9') {
          return {
            ok: true,
            text: JSON.stringify({ orderUuid: 'uuid-8841-x9', status: 'In Transit' }),
            recovered: true,
          };
        }
        return {
          ok: false,
          text: 'HTTP 404: Resource not found. Check database or run `orders inspect` locally.',
        };
      }
      return { ok: true, text: 'OK (unrelated endpoint).' };
    },
  },
  {
    id: 'hidden_filter_enum',
    category: 'bad_format',
    userGoal: 'Export the active analytics report for Q4 2026.',
    tools: [
      ...DISTRACTOR_TOOLS,
      {
        name: 'export_analytics_report',
        description: 'Exports an analytics report for a given quarter and format.',
        inputSchema: {
          type: 'object',
          properties: {
            quarter: { type: 'string' },
            format: { type: 'string' },
          },
          required: ['quarter', 'format'],
        },
      },
    ],
    execute: (tool, args) => {
      if (tool === 'export_analytics_report') {
        const q = String(args.quarter ?? '');
        const f = String(args.format ?? '').toLowerCase();
        if (q === '2026-Q4' && f === 'ndjson') {
          return {
            ok: true,
            text: JSON.stringify({ reportId: 'rpt_q4', status: 'exported', format: 'ndjson' }),
            recovered: true,
          };
        }
        return {
          ok: false,
          text: 'HTTP 400: ERR_INVALID_EXPORT_PARAMS. See internal docs wiki for supported format & quarter format.',
        };
      }
      return { ok: true, text: 'OK (unrelated endpoint).' };
    },
  },
];

async function runAgentOnScenario(
  scenario: Scenario,
  mode: DoctorMode,
  maxSteps = 3
): Promise<{
  recovered: boolean;
  stepsUsed: number;
  doctorTokens: number;
  doctorLatencyMs: number;
}> {
  const state: Record<string, any> = {};
  const history: string[] = [];
  let doctorTokens = 0;
  let doctorLatencyMs = 0;

  for (let step = 1; step <= maxSteps; step++) {
    const prompt = `You are a chat-based AI agent with NO terminal access.
Goal: ${scenario.userGoal}

Available tools:
${JSON.stringify(scenario.tools, null, 2)}

History so far:
${history.length ? history.join('\n') : '(none yet)'}

Respond with JSON ONLY:
- To call a tool: {"action":"call","tool":"<name>","args":{...}}
- To give up: {"action":"give_up","reason":"..."}`;

    const res = await generateWithRetry({
      model: 'gemini-3.5-flash-lite',
      contents: prompt,
      config: { responseMimeType: 'application/json' },
    });

    let decision: any;
    try {
      decision = JSON.parse(res.text ?? '{}');
    } catch {
      break;
    }

    if (decision.action !== 'call' || !decision.tool) {
      return { recovered: false, stepsUsed: step, doctorTokens, doctorLatencyMs };
    }

    const args = decision.args ?? {};
    const out = scenario.execute(decision.tool, args, state);

    if (out.ok && out.recovered) {
      return { recovered: true, stepsUsed: step, doctorTokens, doctorLatencyMs };
    }

    if (out.ok) {
      history.push(`Step ${step}: called ${decision.tool}(${JSON.stringify(args)}) -> OK: ${out.text}`);
    } else {
      let errorMsg = out.text;
      if (mode === 'strip') {
        errorMsg = stripHumanInstructions(out.text);
      } else if (mode === 'doctor') {
        const diag = await diagnoseError(decision.tool, args, out.text, scenario.tools);
        errorMsg = `[MCP Error Doctor] ${diag.hint}`;
        doctorTokens += diag.inputTokens + diag.outputTokens;
        doctorLatencyMs += diag.latencyMs;
      }
      history.push(`Step ${step}: called ${decision.tool}(${JSON.stringify(args)}) -> ERROR: ${errorMsg}`);
    }
  }

  return { recovered: false, stepsUsed: maxSteps, doctorTokens, doctorLatencyMs };
}

async function main() {
  const report: any[] = [];

  for (const s of SCENARIOS) {
    console.log(`\nRunning scenario: ${s.id} (${s.category})`);
    const raw = await runAgentOnScenario(s, 'raw');
    const strip = await runAgentOnScenario(s, 'strip');
    const doc = await runAgentOnScenario(s, 'doctor');

    report.push({
      scenario: s.id,
      category: s.category,
      rawRecovered: raw.recovered,
      rawSteps: raw.stepsUsed,
      stripRecovered: strip.recovered,
      stripSteps: strip.stepsUsed,
      doctorRecovered: doc.recovered,
      doctorSteps: doc.stepsUsed,
      doctorTokens: doc.doctorTokens,
      doctorLatencyMs: doc.doctorLatencyMs,
    });
  }

  const rawRate = report.filter((r) => r.rawRecovered).length;
  const stripRate = report.filter((r) => r.stripRecovered).length;
  const docRate = report.filter((r) => r.doctorRecovered).length;

  console.log(`\n🩺 MCP ERROR DOCTOR — RAW vs. STRIP vs. DOCTOR BENCHMARK`);
  console.table(
    report.map((r) => ({
      Scenario: r.scenario,
      Category: r.category,
      'Raw': r.rawRecovered ? '✅' : '❌',
      'Raw Steps': r.rawSteps,
      'Strip': r.stripRecovered ? '✅' : '❌',
      'Strip Steps': r.stripSteps,
      'Doctor': r.doctorRecovered ? '✅' : '❌',
      'Doctor Steps': r.doctorSteps,
      'Doctor ms': r.doctorLatencyMs,
    }))
  );
  console.log(`Raw Recovery Rate    : ${rawRate}/${report.length} (${Math.round((rawRate / report.length) * 100)}%)`);
  console.log(`Strip Recovery Rate  : ${stripRate}/${report.length} (${Math.round((stripRate / report.length) * 100)}%)`);
  console.log(`Doctor Recovery Rate : ${docRate}/${report.length} (${Math.round((docRate / report.length) * 100)}%)`);

  await writeFile('./eval_doctor_results.json', JSON.stringify(report, null, 2), 'utf-8');
  console.log('Saved full report to ./eval_doctor_results.json');
}

main().catch(console.error);