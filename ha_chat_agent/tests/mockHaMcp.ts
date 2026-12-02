import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

/**
 * Mock of the user's HA-MCP 9.3.0: replays the real tools/list (names and
 * parameter names from tests/fixtures) and simulates the side effects the
 * broker cares about. Every call is recorded so tests can assert that
 * "write & validate" never reloads.
 */
export type MockState = {
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  configValid: boolean;
  configCheckFails: boolean;
  hangOn: Set<string>;
  extraTool: string | null;
};

export function loadTools(): Array<{ name: string; inputSchema: Record<string, unknown>; description: string; annotations?: Record<string, unknown> }> {
  const tsv = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'ha-mcp-9.3.0-tools-list.tsv'), 'utf8').trim().split('\n').slice(1);
  return tsv.map((line) => {
    const [name, ro, destr, params, summary] = line.split('\t');
    const props = Object.fromEntries((params ?? '').split(',').filter(Boolean).map((p) => [p, {}]));
    return {
      name: name!,
      description: summary ?? '',
      inputSchema: { type: 'object', properties: props },
      // The real server's (untrusted) hints, to prove the broker ignores them.
      annotations: { ...(ro === 'true' ? { readOnlyHint: true } : {}), ...(destr === 'true' ? { destructiveHint: true } : {}) },
    };
  });
}

export async function startMockHaMcp(): Promise<{ url: string; state: MockState; close: () => Promise<void> }> {
  const tools = loadTools();
  const state: MockState = { calls: [], configValid: true, configCheckFails: false, hangOn: new Set(), extraTool: null };
  const make = () => {
    const server = new Server({ name: 'ha-mcp', version: '9.3.0' }, { capabilities: { tools: { listChanged: true } } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...tools, ...(state.extraTool ? [{ name: state.extraTool, description: 'new', inputSchema: { type: 'object', properties: {} } }] : [])] as never,
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const name = req.params.name;
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      state.calls.push({ name, args });
      if (state.hangOn.has(name)) await new Promise((r) => setTimeout(r, 60_000));
      const ok = (o: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
      switch (name) {
        case 'ha_get_system_health':
          if (state.configCheckFails) return { content: [{ type: 'text', text: 'Error: core unavailable' }], isError: true };
          return ok({ success: true, config_check: { result: state.configValid ? 'valid' : 'invalid', errors: state.configValid ? null : 'Invalid config for [automation]: expected dict', warnings: null } });
        case 'ha_reload_core':
          return ok({ success: true, target: args.target });
        case 'ha_call_service':
          return ok({ success: true, domain: args.domain, service: args.service });
        case 'ha_get_state':
          return ok({ entity_id: args.entity_id, state: 'on', attributes: { api_key: 'should-not-matter' } });
        case 'ha_search':
          return ok({ results: [{ entity_id: 'light.living_room', name: '客廳燈' }], big: 'x'.repeat(100_000) });
        default:
          return ok({ success: true });
      }
    });
    return server;
  };
  const httpServer = http.createServer(async (req, res) => {
    if (!req.url?.startsWith('/private_test')) {
      res.writeHead(404).end();
      return;
    }
    const server = make();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
  const port = (httpServer.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/private_test`,
    state,
    close: () =>
      new Promise((r) => {
        httpServer.closeAllConnections();
        httpServer.close(() => r());
      }),
  };
}
