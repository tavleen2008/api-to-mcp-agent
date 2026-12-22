
import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';
import { withRetry } from './retry.js';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { initDb, logStep } from './db.js';

const execFileAsync = promisify(execFile);

export async function ensureEgressProxy(allowedHost: string) {
  let currentAllowed = '';
  let isRunning = false;
  try {
    const { stdout } = await execFileAsync('docker', [
      'inspect',
      '-f',
      '{{.State.Running}}|{{range .Config.Env}}{{println .}}{{end}}',
      'egress-proxy',
    ]);
    const [runningStr, ...envLines] = stdout.split(/\r?\n/);
    isRunning = runningStr?.trim() === 'true';
    const match = envLines.find((l) => l.startsWith('ALLOWED_HOST='));
    currentAllowed = match ? match.slice('ALLOWED_HOST='.length).trim() : '';
  } catch {
    isRunning = false;
  }

  if (isRunning && currentAllowed === allowedHost) return;

  console.log(`🔒 Updating egress-proxy allowlist: ALLOWED_HOST=${allowedHost}`);
  await execFileAsync('docker', ['compose', 'up', '-d', '--force-recreate', 'egress-proxy'], {
    env: { ...process.env, ALLOWED_HOST: allowedHost },
  });
}

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  throw new Error('Missing GEMINI_API_KEY in environment');
}
const ai = new GoogleGenAI({ apiKey });

interface ToolTestResult {
  tool: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

async function testServer(smokeTests: Record<string, any>): Promise<ToolTestResult[]> {
  const workspacePath = path.resolve('./workspace');

  const transport = new StdioClientTransport({
    command: 'docker',
    args: [
      'run', '--rm', '-i',
      '--memory=256m', '--cpus=0.5',
      '--cap-drop=ALL',
      '--read-only',
      '--tmpfs', '/tmp',
      '--network', 'sandbox-internal',
      '-e', 'HTTP_PROXY=http://egress-proxy:3128',
      '-e', 'HTTPS_PROXY=http://egress-proxy:3128',
      '-v', `${workspacePath}:/workspace:ro`,
      'mcp-sandbox',
    ],
  });

  const client = new Client({ name: 'mcp-tester', version: '1.0.0' });
  const results: ToolTestResult[] = [];

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();

    for (const tool of tools) {
      const start = Date.now();
      try {
        const args = smokeTests[tool.name] ?? {};
        const res = await client.callTool({ name: tool.name, arguments: args });
        const ok = !res.isError;
        results.push({
          tool: tool.name,
          ok,
          durationMs: Date.now() - start,
          ...(ok ? {} : { error: JSON.stringify(res.content) }),
        });
      } catch (err: any) {
        results.push({
          tool: tool.name,
          ok: false,
          durationMs: Date.now() - start,
          error: err.message || String(err),
        });
      }
    }
  } catch (connectErr: any) {
    // Agar server start hi nahi hua (syntax/import error)
    results.push({
      tool: '__server_startup__',
      ok: false,
      durationMs: 0,
      error: connectErr.message || String(connectErr),
    });
  } finally {
    await client.close().catch(() => {});
  }

  return results;
}

export async function runWithRepair(maxRetries = 3, specUrl = 'unknown') {
  await initDb();
  let allowedHost = 'api.frankfurter.app,api.frankfurter.dev';
  try {
    const saved = (await readFile('./workspace/allowed_host.txt', 'utf-8')).trim();
    if (saved) allowedHost = saved;
  } catch {
    try {
      allowedHost = new URL(specUrl).hostname;
    } catch {
      // keep default
    }
  }
  await ensureEgressProxy(allowedHost);
  let code = await readFile('./workspace/server.ts', 'utf-8');
  const smokeTests = JSON.parse(await readFile('./workspace/smoke_tests.json', 'utf-8'));

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    console.log(`\n--- Test Attempt ${attempt} ---`);
    const testStart = Date.now();
    const results = await testServer(smokeTests);

    for (const r of results) {
      console.log(`  ${r.ok ? '✅' : '❌'} ${r.tool} (${r.durationMs}ms)${r.error ? ` -> ${r.error}` : ''}`);
    }

    const failures = results.filter((r) => !r.ok);
    await logStep({
      specUrl,
      step: 'docker_test',
      status: failures.length === 0 ? 'ok' : 'fail',
      attempt,
      durationMs: Date.now() - testStart,
      ...(failures.length
        ? { errorMsg: failures.map((f) => `${f.tool}: ${f.error}`).join(' | ') }
        : {}),
    });
    if (failures.length === 0) {
      console.log(`\n🎉 All ${results.length} tools passed on attempt ${attempt}!`);
      return { passed: true, attempts: attempt, results };
    }

    if (attempt > maxRetries) {
      console.log(`\n⚠️ Reached max retries (${maxRetries}). Some tools still failing.`);
      return { passed: false, attempts: attempt, results };
    }

    console.log(`\n🔧 Sending ${failures.length} error(s) to Gemini for repair...`);
    const prompt = `
You are fixing a failing TypeScript MCP server (@modelcontextprotocol/server v2 + zod/v4).

Current server.ts:
\`\`\`ts
${code}
\`\`\`

Smoke tests used:
${JSON.stringify(smokeTests, null, 2)}

Errors encountered:
${JSON.stringify(failures, null, 2)}

Fix ONLY what is broken so all tools pass. Keep the exact same imports (@modelcontextprotocol/server, @modelcontextprotocol/server/stdio, zod/v4).
Respond ONLY with valid JSON:
{
  "serverCode": "full fixed TypeScript file"
}
`;

    const repairStart = Date.now();
    const response = await withRetry(() => ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: prompt,
      config: { responseMimeType: 'application/json' },
    }));

    await logStep({
      specUrl,
      step: 'repair',
      status: 'ok',
      attempt,
      durationMs: Date.now() - repairStart,
      inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
    });

    const parsed = JSON.parse(response.text || '{}');
    if (parsed.serverCode) {
      code = parsed.serverCode;
      await writeFile('./workspace/server.ts', code, 'utf-8');
      console.log('   Updated ./workspace/server.ts with Gemini fix.');
    }
  }
}


if (process.argv[1]?.endsWith('repair.ts')) {
  runWithRepair(3).catch(console.error);
}