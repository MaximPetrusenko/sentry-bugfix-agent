import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/**
 * The tools an agent run may call, in a shape that does not depend on which
 * model API drives the run. They are the pipeline MCP server's tools: an agent
 * has no other way to read a file or reach Sentry.
 */
export interface AgentTools {
  definitions: Array<{
    name: string;
    description: string;
    /** JSON Schema of the tool's arguments, as the MCP server publishes it. */
    inputSchema: { type: 'object'; [key: string]: unknown };
  }>;
  /** Never rejects: a failed call comes back as text for the model, with isError set. */
  call(name: string, input: unknown): Promise<{ text: string; isError: boolean }>;
  close(): Promise<void>;
}

/** Enough for a few rounds of reading files, then the answer. */
export const MAX_AGENT_TURNS = 8;

/** Sent with the tool results of the second-to-last turn, so the run ends in a diff, not in a read. */
export const LAST_TURN_NOTICE =
  'You have one turn left. Answer now with the diff and the explanation; further tool calls will not be answered.';

/** Connects to an MCP server in this process and lists its tools. */
export async function connectAgentTools(server: McpServer): Promise<AgentTools> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'sentry-bugfix-agent', version: '0.1.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const { tools } = await client.listTools();

  return {
    definitions: tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema,
    })),

    async call(name, input): Promise<{ text: string; isError: boolean }> {
      try {
        const result = await client.callTool({
          name,
          arguments: (input ?? {}) as Record<string, unknown>,
        });
        const blocks = Array.isArray(result.content) ? (result.content as unknown[]) : [];
        const text = blocks
          .map((block) => (block as { type?: unknown; text?: unknown }).text)
          .filter((t): t is string => typeof t === 'string')
          .join('\n');
        return { text, isError: result.isError === true };
      } catch (err) {
        // The protocol refused the call: an unknown tool, or arguments that do
        // not match its schema. The model can read that and correct itself.
        return { text: `Error: ${String(err)}`, isError: true };
      }
    },

    close: () => client.close(),
  };
}
