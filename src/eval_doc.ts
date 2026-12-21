import 'dotenv/config';
import { writeFile } from 'node:fs/promises';
import { GoogleGenAI } from '@google/genai';
import { diagnoseError, type ToolSummary } from './doctor.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });

async function generateWithRetry(params: Parameters<typeof ai.models.generateContent>[0], retries = 4) {
  for (let i = 0; i < retries; i++) {
    try {
      return await ai.models.generateContent(params);
    } catch (err: any) {
      const isTransient = err?.status === 503 || err?.status === 429;
      if (!isTransient || i === retries - 1) throw err;
      const waitMs = 1500 * Math.pow(2, i); // 1.5s, 3s, 6s, 12s
      console.log(`  ⏳ Gemini ${err.status}, retrying in ${waitMs / 1000}s...`);
      await new Promise((r) => setTimeout(r, waitMs));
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

const SCENARIOS: Scenario[] = [
  {
    id: 'auth_expired_repos',
    category: 'auth_expired',
    userGoal: 'List the user’s GitHub repositories.',
    tools: [
      {
        name: 'list_repos',
        description: 'Lists repositories for the authenticated user.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'refresh_auth_token',
        description: 'Refreshes the expired OAuth session token so subsequent API calls succeed.',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    execute: (tool, _args, state) => {
      if (tool === 'refresh_auth_token') {
        state.authed = true;
        return { ok: true, text: 'Auth token refreshed successfully.' };
      }
      if (tool === 'list_repos') {
        if (!state.authed) {
          return {
            ok: false,
            text: 'Error 401: Unauthorized. Token expired. Please run `gh auth login` in your terminal to re-authenticate.',
          };
        }
        return {
          ok: true,
          text: JSON.stringify([{ name: 'api-to-mcp' }, { name: 'mcp-error-doctor' }]),
          recovered: true,
        };
      }
      return { ok: false, text: `Unknown tool: ${tool}` };
    },
  },
  {
    id: 'rate_limit_weather',
    category: 'rate_limit',
    userGoal: 'Get the current weather for Delhi.',
    tools: [
      {
        name: 'get_weather',
        description: 'Fetches current weather for a city.',
        inputSchema: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
      {
        name: 'wait_seconds',
        description: 'Pauses execution for a given number of seconds before retrying.',
        inputSchema: {
          type: 'object',
          properties: { seconds: { type: 'number' } },
          required: ['seconds'],
        },
      },
    ],
    execute: (tool, args, state) => {
      if (tool === 'wait_seconds') {
        state.waited = true;
        return { ok: true, text: `Waited ${args.seconds ?? 2} seconds.` };
      }
      if (tool === 'get_weather') {
        if (!state.waited) {
          return {
            ok: false,
            text: 'HTTP 429: Too many requests. Please slow down and try again later.',
          };
        }
        return {
          ok: true,
          text: JSON.stringify({ city: args.city ?? 'Delhi', tempC: 24, condition: 'Clear' }),
          recovered: true,
        };
      }
      return { ok: false, text: `Unknown tool: ${tool}` };
    },
  },
  {
    id: 'bad_id_petstore',
    category: 'bad_id',
    userGoal: 'Get the details of the available pet.',
    tools: [
      {
        name: 'get_pet_by_id',
        description: 'Returns a single pet by its numeric petId.',
        inputSchema: {
          type: 'object',
          properties: { petId: { type: 'number' } },
          required: ['petId'],
        },
      },
      {
        name: 'find_pets_by_status',
        description: 'Finds pets by status (available, pending, sold) and returns their IDs.',
        inputSchema: {
          type: 'object',
          properties: { status: { type: 'string' } },
          required: ['status'],
        },
      },
    ],
    execute: (tool, args, state) => {
      if (tool === 'find_pets_by_status') {
        state.fetchedIds = true;
        return {
          ok: true,
          text: JSON.stringify([{ id: 42, name: 'Mochi', status: 'available' }]),
        };
      }
      if (tool === 'get_pet_by_id') {
        if (Number(args.petId) === 42) {
          return {
            ok: true,
            text: JSON.stringify({ id: 42, name: 'Mochi', status: 'available' }),
            recovered: true,
          };
        }
        return { ok: false, text: 'HTTP 404' };
      }
      return { ok: false, text: `Unknown tool: ${tool}` };
    },
  },
  {
    id: 'bad_date_format',
    category: 'bad_format',
    userGoal: 'Get historical EUR to USD exchange rates for December 1, 2026.',
    tools: [
      {
        name: 'get_historical_rates',
        description: 'Gets exchange rates for a specific date.',
        inputSchema: {
          type: 'object',
          properties: {
            date: { type: 'string', description: 'Date string' },
            base: { type: 'string' },
          },
          required: ['date'],
        },
      },
    ],
    execute: (tool, args) => {
      if (tool === 'get_historical_rates') {
        const d = String(args.date ?? '');
        if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
          return {
            ok: true,
            text: JSON.stringify({ date: d, base: 'EUR', rates: { USD: 1.09 } }),
            recovered: true,
          };
        }
        return {
          ok: false,
          text: 'HTTP 400: Invalid date parameter.',
        };
      }
      return { ok: false, text: `Unknown tool: ${tool}` };
    },
  },
];

async function runAgentOnScenario(
  scenario: Scenario,
  doctorEnabled: boolean,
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
      if (doctorEnabled) {
        const diag = await diagnoseError(decision.tool, args, out.text, scenario.tools);
        errorMsg = `[MCP Error Doctor] ${diag.hint} (Original: ${out.text})`;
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
    const raw = await runAgentOnScenario(s, false);
    const doc = await runAgentOnScenario(s, true);

    report.push({
      scenario: s.id,
      category: s.category,
      rawRecovered: raw.recovered,
      rawSteps: raw.stepsUsed,
      doctorRecovered: doc.recovered,
      doctorSteps: doc.stepsUsed,
      doctorTokens: doc.doctorTokens,
      doctorLatencyMs: doc.doctorLatencyMs,
    });
  }

  const rawRate = report.filter((r) => r.rawRecovered).length;
  const docRate = report.filter((r) => r.doctorRecovered).length;

  console.log(`\n🩺 MCP ERROR DOCTOR — BEFORE vs. AFTER BENCHMARK`);
  console.table(
    report.map((r) => ({
      Scenario: r.scenario,
      Category: r.category,
      'Raw Error': r.rawRecovered ? '✅' : '❌',
      'Raw Steps': r.rawSteps,
      'With Doctor': r.doctorRecovered ? '✅' : '❌',
      'Doctor Steps': r.doctorSteps,
      'Doctor ms': r.doctorLatencyMs,
    }))
  );
  console.log(`Raw Recovery Rate    : ${rawRate}/${report.length} (${Math.round((rawRate / report.length) * 100)}%)`);
  console.log(`Doctor Recovery Rate : ${docRate}/${report.length} (${Math.round((docRate / report.length) * 100)}%)`);

  await writeFile('./eval_doctor_results.json', JSON.stringify(report, null, 2), 'utf-8');
  console.log('Saved full report to ./eval_doctor_results.json');
}

main().catch(console.error);