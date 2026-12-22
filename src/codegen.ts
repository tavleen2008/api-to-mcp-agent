
import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';
import { withRetry } from './retry.js';
import { writeFile } from 'node:fs/promises';
import { ingestOpenApi } from './ingest.js';
import { ensureEgressProxy } from './repair.js';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  throw new Error('Missing GEMINI_API_KEY in environment');
}
const ai = new GoogleGenAI({ apiKey });

export async function generateMcpServer(specUrl: string) {
  console.log('1. Reading OpenAPI spec:', specUrl);
  const spec = await ingestOpenApi(specUrl);
  console.log(`   Found ${spec.endpoints.length} GET endpoints for "${spec.title}"`);

  const targetHost = new URL(spec.baseUrl || specUrl).hostname;
  const allowedHost =
    targetHost === 'api.frankfurter.app'
      ? 'api.frankfurter.app,api.frankfurter.dev'
      : targetHost;
  await writeFile('./workspace/allowed_host.txt', allowedHost, 'utf-8');
  await ensureEgressProxy(allowedHost);

  const prompt = `
You are an expert TypeScript developer building an MCP server using @modelcontextprotocol/server v2 and zod/v4.

Here is the ingested OpenAPI spec:
${JSON.stringify(spec, null, 2)}

Pick the 3 most useful read-only GET endpoints and generate:
1. A complete, self-contained TypeScript MCP server using EXACTLY this import/structure style:
\`\`\`ts
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

serveStdio(() => {
  const server = new McpServer({ name: 'generated-mcp', version: '1.0.0' });

  server.registerTool(
    'tool_name',
    {
      description: 'What it does',
      inputSchema: z.object({ /* params */ }),
    },
    async (args) => {
      const res = await fetch(\`...\`);
      if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
      const data = await res.json();
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
  );

  return server;
});
\`\`\`
2. A JSON object mapping each tool_name to realistic sample arguments for smoke testing.

Respond ONLY with valid JSON in this exact shape (no markdown fences):
{
  "serverCode": "string",
  "smokeTests": { "tool_name": { ...sampleArgs } }
}
`;

  console.log('2. Asking Gemini to generate MCP server code...');
  const response = await withRetry(() => ai.models.generateContent({
    model: 'gemini-3.5-flash-lite',
    contents: prompt,
    config: { responseMimeType: 'application/json' },
  }));

  const parsed = JSON.parse(response.text || '{}');

  await writeFile('./workspace/server.ts', parsed.serverCode, 'utf-8');
  await writeFile(
    './workspace/smoke_tests.json',
    JSON.stringify(parsed.smokeTests, null, 2),
    'utf-8'
  );

  console.log('3. Saved ./workspace/server.ts and ./workspace/smoke_tests.json!');
  return parsed;
}


if (process.argv[1]?.endsWith('codegen.ts')) {
  generateMcpServer('https://api.frankfurter.app/openapi.json').catch(console.error);
}