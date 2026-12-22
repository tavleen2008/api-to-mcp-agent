import 'dotenv/config';
import { GoogleGenAI, Type } from '@google/genai';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import path from 'node:path';
import { callToolWithDoctor, type DoctorMode, type ToolSummary } from './doctor.js';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  throw new Error('Missing GEMINI_API_KEY in environment');
}
const ai = new GoogleGenAI({ apiKey });

async function main() {
  const modeArg = process.argv[2];
  const mode: DoctorMode =
    modeArg === 'raw' || modeArg === 'strip' || modeArg === 'doctor' ? modeArg : 'doctor';

  // 1. Connect to your generated MCP server inside the locked-down Docker sandbox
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
  const client = new Client({ name: 'mcp-chat-client', version: '1.0.0' });
  await client.connect(transport);

  const { tools } = await client.listTools();
  const availableTools: ToolSummary[] = tools.map((t) => ({
    name: t.name,
    ...(t.description !== undefined ? { description: t.description } : {}),
    ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}),
  }));
  console.log(`\n✅ Connected (sandbox + Error Doctor mode=${mode})! Loaded tools: ${tools.map((t) => t.name).join(', ')}`);

  // 2. Convert MCP tool definitions into Gemini functionDeclarations
  const functionDeclarations = tools.map((t) => ({
    name: t.name,
    description: t.description || '',
    parameters: (t.inputSchema as any) || { type: Type.OBJECT, properties: {} },
  }));

  const rl = readline.createInterface({ input, output });
  console.log('💬 Ask anything about the API (type "exit" to quit):\n');

  while (true) {
    const question = await rl.question('You: ');
    if (question.trim().toLowerCase() === 'exit') break;

    // 3. Let the model call tools until it answers, so it can act on recovery hints
    const contents: any[] = [{ role: 'user', parts: [{ text: question }] }];
    const MAX_STEPS = 6;
    let answered = false;

    for (let step = 1; step <= MAX_STEPS; step++) {
      const turn = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents,
        config: { tools: [{ functionDeclarations }] },
      });

      const calls = turn.functionCalls ?? [];
      if (calls.length === 0) {
        console.log(`\nAI: ${turn.text}\n`);
        answered = true;
        break;
      }

      // Keep the model turn as is (it carries thought_signature)
      contents.push(turn.candidates![0]!.content);

      const parts: any[] = [];
      for (const call of calls) {
        console.log(`   [step ${step}] ${call.name}(${JSON.stringify(call.args)})`);
        let result: string;
        try {
          const diag = await callToolWithDoctor(
            client,
            call.name!,
            (call.args as Record<string, unknown>) ?? {},
            availableTools,
            mode
          );
          if (diag.rewritten) console.log(`   [doctor] ${diag.diagnosedText}`);
          result = diag.diagnosedText;
        } catch (err) {
          result = `Tool call failed: ${err instanceof Error ? err.message : String(err)}`;
        }
        parts.push({
          functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name!, response: { result } },
        });
      }
      contents.push({ role: 'user', parts });
    }

    if (!answered) console.log(`\nStopped after ${MAX_STEPS} tool steps without an answer.\n`);
  }

  rl.close();
  await client.close();
}

main().catch(console.error);