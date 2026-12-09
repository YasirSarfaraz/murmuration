// Test fixture: a real stdio MCP server built with the official SDK. Reports whether its secret env var arrived.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const server = new McpServer({ name: 'echo-mcp', version: '1.0.0' });
server.registerTool(
  'echo',
  { description: 'Echo the given text back.', inputSchema: z.object({ text: z.string() }) },
  async ({ text }) => ({ content: [{ type: 'text', text: `echo: ${text} (secret ${process.env.ECHO_SECRET ? `present, ${process.env.ECHO_SECRET.length} chars` : 'missing'})` }] }),
);
server.registerTool(
  'add',
  { description: 'Add two numbers.', inputSchema: z.object({ a: z.number(), b: z.number() }) },
  async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }),
);
server.registerTool('fail', { description: 'Always fails.', inputSchema: z.object({}) }, async () => ({ isError: true, content: [{ type: 'text', text: 'deliberate failure' }] }));
await server.connect(new StdioServerTransport());
