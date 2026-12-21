import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

async function main() {
  const transport = new StdioClientTransport({
    command: 'npx',
    args: ['tsx', './workspace/server.ts'],
  });

  const client = new Client({ name: 'my-tester', version: '1.0.0' });
  await client.connect(transport);

  const { tools } = await client.listTools();
  console.log('Tools found:', tools.map((t) => t.name));

  const result = await client.callTool({
    name: 'get_weather',
    arguments: { latitude: 30.3398, longitude: 76.3869 },
  });
  console.log('Result:', JSON.stringify(result, null, 2));

  await client.close();
}

main();