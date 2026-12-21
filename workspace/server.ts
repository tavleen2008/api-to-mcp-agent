import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

serveStdio(() => {
  const server = new McpServer({ name: 'weather-mcp', version: '1.0.0' });

  server.registerTool(
    'get_weather',
    {
      description: 'Get current temperature for a latitude and longitude',
      inputSchema: z.object({
        latitude: z.number().describe('Latitude, e.g. 30.3398'),
        longitude: z.number().describe('Longitude, e.g. 76.3869'),
      }),
    },
    async ({ latitude, longitude }) => {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current_weather=true`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
  );

  return server;
});