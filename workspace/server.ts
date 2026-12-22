import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

serveStdio(() => {
  const server = new McpServer({ name: 'generated-mcp', version: '1.0.0' });

  server.registerTool(
    'find_pet_by_id',
    {
      description: 'Find pet by ID',
      inputSchema: z.object({
        petId: z.number().describe('ID of pet to return')
      }),
    },
    async (args) => {
      const res = await fetch(`https://petstore.swagger.io/v2/pet/1`);
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(await res.json())}`);
      const data = await res.json();
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
  );

  server.registerTool(
    'get_store_inventory',
    {
      description: 'Returns pet inventories by status',
      inputSchema: z.object({}),
    },
    async () => {
      const res = await fetch(`https://petstore.swagger.io/v2/store/inventory`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
  );

  server.registerTool(
    'get_user_by_name',
    {
      description: 'Get user by user name',
      inputSchema: z.object({
        username: z.string().describe('The name that needs to be fetched. Use user1 for testing.')
      }),
    },
    async (args) => {
      const res = await fetch(`https://petstore.swagger.io/v2/user/test`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
  );

  return server;
});