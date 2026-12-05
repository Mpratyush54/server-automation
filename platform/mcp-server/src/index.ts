#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { PlatformClient } from './client.js';
import { buildMcpServer, registerResources } from './shared/registry.js';
import { registerTools } from './tools/index.js';

/**
 * Say on stderr (never stdout: that is the MCP channel) whom this server acts as, so a person
 * notices a borrowed token before anything runs. Never prints the token itself.
 */
async function logIdentity(client: PlatformClient): Promise<void> {
  if (!client.hasAgentToken()) {
    console.error('[platform-mcp-server] No PLATFORM_AGENT_TOKEN set. Create your own token on the AI agents (MCP) page, or use platform_login.');
    return;
  }
  try {
    const me = (await client.whoami()) as Record<string, any> | null;
    const person = me?.actingFor;
    if (person) {
      console.error(`[platform-mcp-server] Agent token "${me?.name}" acts on behalf of ${person.name} <${person.email}>. Their name appears in the audit log for everything this agent does.`);
    } else {
      console.error(`[platform-mcp-server] Agent token "${me?.name ?? 'unknown'}" has no owner. Create your own token on the AI agents (MCP) page.`);
    }
  } catch (err) {
    console.error(`[platform-mcp-server] Could not check the agent token: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  const client = new PlatformClient();
  const tools = registerTools(client);
  const resources = registerResources(() => client.fetchOpenApi());
  const server = buildMcpServer(tools, resources, { name: 'platform-mcp-server', version: '1.0.0' });
  await server.connect(new StdioServerTransport());
  void logIdentity(client);
}

main().catch((err) => {
  console.error('[platform-mcp-server] Fatal error:', err);
  process.exit(1);
});
