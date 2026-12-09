import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SafeError, serviceSocket } from './config.js';
import { callSocket } from './rpc.js';

const definitions = {
  login: ['Sign in to a registered account without reading its password.', 'account'],
  open: ['Open a page on a registered HTTPS origin.', 'url'],
  snapshot: ['Read the filtered interactive elements and text on the page.'],
  read: ['Read filtered page text, optionally scoped to an element.', '[element]'],
  click: ['Click an element reference from a snapshot.', 'element'],
  fill: ['Enter non-secret text into a normal field.', 'element', 'text'],
  close: ['Close the browser for this profile.'],
};

export async function startMcp() {
  const server = new Server({ name: 'abww', version: '0.1.0' }, { capabilities: { tools: {} } });
  const tools = Object.entries(definitions).map(([action, [description, ...fields]]) => {
    const properties = { profile: { type: 'string', description: 'Registered browser profile' } };
    const required = ['profile'];
    for (const field of fields) {
      const optional = field.startsWith('[');
      const key = optional ? field.slice(1, -1) : field;
      properties[key] = { type: 'string' };
      if (!optional) required.push(key);
    }
    return { name: 'abww_' + action, description,
      inputSchema: { type: 'object', properties, required, additionalProperties: false } };
  });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const tool = tools.find(({ name }) => name === params.name);
    if (!tool) return { isError: true, content: [{ type: 'text', text: 'Unknown abww tool.' }] };
    try {
      const args = params.arguments ?? {};
      if (Object.keys(args).some((key) => !Object.hasOwn(tool.inputSchema.properties, key)) ||
          tool.inputSchema.required.some((key) => typeof args[key] !== 'string')) {
        throw new SafeError('Invalid arguments.');
      }
      const data = await callSocket(serviceSocket, { ...args, action: tool.name.slice(5) });
      return { content: [{ type: 'text', text: data.snapshot ?? data.read ?? JSON.stringify(data) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text',
        text: error instanceof SafeError ? error.message : 'Operation failed.' }] };
    }
  });
  await server.connect(new StdioServerTransport());
}
