import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { config } from '../config.js';

/** A tool definition as advertised by the MCP server's tools/list. */
export interface McpToolInfo {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolCallOutcome {
  /** True when the tool completed without isError and without an `ok:false` payload. */
  ok: boolean;
  /** Parsed structured payload (structuredContent, or the JSON text fallback). */
  data: Record<string, any>;
}

function parseToolResult(result: any): ToolCallOutcome {
  let data: Record<string, any> | null = null;
  if (result && typeof result === 'object') {
    if (result.structuredContent && typeof result.structuredContent === 'object') {
      data = result.structuredContent as Record<string, any>;
    } else if (Array.isArray(result.content)) {
      const textPart = result.content.find((c: any) => c && c.type === 'text' && typeof c.text === 'string');
      if (textPart) {
        try {
          const parsed = JSON.parse(textPart.text);
          if (parsed && typeof parsed === 'object') data = parsed as Record<string, any>;
        } catch {
          data = { ok: !result.isError, message: textPart.text };
        }
      }
    }
  }
  if (!data) {
    data = {
      ok: !(result && result.isError),
      code: 'EMPTY_TOOL_RESULT',
      message: 'The MCP tool returned no parsable content.',
    };
  }
  const ok = !(result && result.isError) && data.ok !== false;
  return { ok, data };
}

/**
 * Real MCP client used by both Genie agents (LLM and deterministic).
 * It talks Streamable HTTP to this server's own /mcp endpoint with the user's bearer token,
 * so every chat turn exercises the exact same authenticated MCP path an external client uses.
 */
export class TwiggyMcpClient {
  readonly tools: McpToolInfo[];
  private closed = false;

  private constructor(
    private readonly client: Client,
    private readonly transport: StreamableHTTPClientTransport,
    tools: McpToolInfo[],
  ) {
    this.tools = tools;
  }

  static async connect(token: string, opts: { url?: string; listTools?: boolean } = {}): Promise<TwiggyMcpClient> {
    const url = new URL(opts.url ?? config.mcpSelfUrl);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: 'twiggy-genie-agent', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    let tools: McpToolInfo[] = [];
    if (opts.listTools !== false) {
      const listed = await client.listTools();
      tools = (listed.tools ?? []).map((t) => ({
        name: t.name,
        title: (t as { title?: string }).title,
        description: t.description ?? '',
        inputSchema: (t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
      }));
    }
    return new TwiggyMcpClient(client, transport, tools);
  }

  /** Call one MCP tool. Never throws: failures come back as { ok: false, data: { code, message } }. */
  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolCallOutcome> {
    try {
      const result = await this.client.callTool({ name, arguments: args });
      return parseToolResult(result);
    } catch (err) {
      return {
        ok: false,
        data: {
          ok: false,
          code: 'MCP_CALL_FAILED',
          message: `MCP tool "${name}" failed: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.client.close();
    } catch {
      /* ignore */
    }
    try {
      await this.transport.close();
    } catch {
      /* ignore */
    }
  }
}
