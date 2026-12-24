process.env.DB_FILE ??= '/tmp/twiggy.db';

if (process.env.VERCEL_URL) {
  process.env.PUBLIC_BASE_URL ??= `https://${process.env.VERCEL_URL}`;
  process.env.MCP_SELF_URL ??= `https://${process.env.VERCEL_URL}/mcp`;
}

const { createApp } = await import('../src/server.js');

export default await createApp();
