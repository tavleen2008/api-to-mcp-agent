import 'dotenv/config';
import { GoogleGenAI, Type } from '@google/genai';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  throw new Error('Missing GEMINI_API_KEY in environment');
}
const ai = new GoogleGenAI({ apiKey });

async function main() {
  // 1. Connect to your generated MCP server
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', './workspace/server.ts'],
  });
  const client = new Client({ name: 'mcp-chat-client', version: '1.0.0' });
  await client.connect(transport);

  const { tools } = await client.listTools();
  console.log(`\n✅ Connected! Loaded tools: ${tools.map((t) => t.name).join(', ')}`);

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

    // 3. Ask Gemini with the MCP tools attached
    const firstTurn = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: [{ role: 'user', parts: [{ text: question }] }],
      config: {
        tools: [{ functionDeclarations }],
      },
    });

    const call = firstTurn.functionCalls?.[0];

    if (!call) {
      // Gemini answered directly without needing a tool
      console.log(`\nAI: ${firstTurn.text}\n`);
      continue;
    }

    // 4. Execute the tool call on the live MCP server
    console.log(`   🔧 Calling tool: ${call.name}(${JSON.stringify(call.args)})`);
    const toolResult = await client.callTool({
      name: call.name!,
      arguments: (call.args as Record<string, any>) || {},
    });

    const resultText =
      Array.isArray(toolResult.content) && toolResult.content[0]?.type === 'text'
        ? toolResult.content[0].text
        : JSON.stringify(toolResult);

    // 5. Send tool result back to Gemini, preserving the original model content (and thought_signature)
    const modelContent = firstTurn.candidates?.[0]?.content;
    if (!modelContent) {
      console.log('\nAI: (No model content returned for tool call.)\n');
      continue;
    }

    const finalTurn = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: [
        { role: 'user', parts: [{ text: question }] },
        modelContent,
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: call.name!,
                response: { result: resultText },
              },
            },
          ],
        },
      ],
      config: {
        tools: [{ functionDeclarations }],
      },
    });

    console.log(`\nAI: ${finalTurn.text}\n`);
  }

  rl.close();
  await client.close();
}

main().catch(console.error);