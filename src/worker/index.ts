import { app } from './routes';
import type { Env } from './env';

/**
 * API + MCP requests go to Hono. Everything else is served from the static assets binding
 * (Vite build output, SPA fallback to index.html).
 */
export default {
  async fetch(request: Request, env: Env, ctx: any): Promise<Response> {
    const url = new URL(request.url);
    const isBackend = url.pathname.startsWith('/api/') || url.pathname === '/mcp' || url.pathname.startsWith('/mcp/');
    if (!isBackend && env.ASSETS) return env.ASSETS.fetch(request);
    return app.fetch(request, env, ctx);
  },
};
