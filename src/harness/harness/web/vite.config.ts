import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { createMockApi } from './mock/api.mjs';
import { createApiProxy, upstreamConfig } from './server.mjs';

declare const process: { env: Record<string, string | undefined> };

const { upstream, harness } = upstreamConfig();
const port = Number(process.env.PORT || 5173);

function apiMiddleware(): Plugin {
  return {
    name: 'neral-api',
    configureServer(server) {
      const handle = upstream ? createApiProxy(upstream, harness) : createMockApi({ baseUrl: 'http://127.0.0.1:' + port, persistSessions: true }).handle;
      server.middlewares.use(async (req, res, next) => {
        const reqUrl = (req as { url?: string }).url ?? '';
        if (upstream && !/^\/api(?:\/|\?|$)/.test(reqUrl)) return next();
        if ((await handle(req, res)) === false) next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), apiMiddleware()],
  define: {
    ...(upstream ? { 'import.meta.env.VITE_MOCK': JSON.stringify('false') } : {}),
    ...(harness ? { 'import.meta.env.VITE_HARNESS_CONVERSATIONS': JSON.stringify('true') } : {}),
  },
  server: { port, host: '127.0.0.1' },
  build: { outDir: 'dist', emptyOutDir: true },
});
