import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import type { PrismService } from '@prism/core';

/** Protocol smoke test only. No knowledge tools or file access before authorization. */
export function createProbe(service: PrismService) {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'prism', version: service.version });
    server.registerResource(
      'health',
      'prism://service/health',
      { mimeType: 'application/json' },
      (uri) => ({
        contents: [{
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(service.health()),
        }],
      }),
    );
    return server;
  });
  return toNodeHandler(handler);
}

export { documentHandler } from './documents.js';
export { createOAuthResource } from './oauth.js';
