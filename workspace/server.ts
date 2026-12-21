import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

serveStdio(() => {
  const server = new McpServer({ name: 'generated-mcp', version: '1.0.0' });

  server.registerTool(
    'get_latest_rates',
    {
      description: 'Get the latest foreign exchange reference rates',
      inputSchema: z.object({
        base: z.string().optional().describe('Base currency (e.g., USD)'),
        symbols: z.string().optional().describe('Comma-separated list of symbols to restrict rates to (e.g., USD,JPY)')
      }),
    },
    async (args) => {
      const params = new URLSearchParams();
      if (args.base) params.append('base', args.base);
      if (args.symbols) params.append('symbols', args.symbols);
      const query = params.toString() ? `?${params.toString()}` : '';
      const res = await fetch(`https://api.frankfurter.dev/v1/latest${query}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
  );

  server.registerTool(
    'get_historical_rates',
    {
      description: 'Get foreign exchange reference rates for a past date',
      inputSchema: z.object({
        date: z.string().describe('The date for the historical rates in YYYY-MM-DD format'),
        base: z.string().optional().describe('Base currency (e.g., USD)'),
        symbols: z.string().optional().describe('Comma-separated list of symbols to restrict rates to')
      }),
    },
    async (args) => {
      const params = new URLSearchParams();
      if (args.base) params.append('base', args.base);
      if (args.symbols) params.append('symbols', args.symbols);
      const query = params.toString() ? `?${params.toString()}` : '';
      const res = await fetch(`https://api.frankfurter.dev/v1/${args.date}${query}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
  );

  server.registerTool(
    'get_currencies',
    {
      description: 'Get available currencies supported by the Frankfurter API',
      inputSchema: z.object({}),
    },
    async () => {
      const res = await fetch('https://api.frankfurter.dev/v1/currencies');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
  );

  return server;
});