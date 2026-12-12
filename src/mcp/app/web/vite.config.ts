import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { createMockApi } from './mock/api.mjs';
import { runRoute } from './upstream.mjs';

declare const process: { env: Record<string, string | undefined> };

// 开发时默认挂载内存模拟服务；设置 API_UPSTREAM 后改为把 /api 代理到真实服务。
function mockApi(): Plugin {
  let api: ReturnType<typeof createMockApi> | undefined;
  return {
    name: 'neral-mock-api',
    configureServer(server) {
      const instance = createMockApi({ baseUrl: 'http://127.0.0.1:5173' });
      api = instance;
      server.middlewares.use(async (req, res, next) => {
        if (!(await instance.handle(req, res))) next();
      });
    },
    async closeServer() {
      await api?.close();
    },
  };
}

const upstream = process.env.API_UPSTREAM;
const harness = process.env.HARNESS_UPSTREAM;
const port = Number(process.env.PORT || 5173);
const proxy = (target: string) => ({ target, changeOrigin: true });

export default defineConfig({
  plugins: upstream ? [react()] : [react(), mockApi()],
  define: upstream ? { 'import.meta.env.VITE_MOCK': JSON.stringify('false') } : {},
  server: upstream
    ? { port, host: '127.0.0.1', proxy: {
      ...(harness ? { [runRoute.source]: proxy(harness) } : {}),
      '/api': proxy(upstream),
    } }
    : { port, host: '127.0.0.1' },
  build: { outDir: 'dist', emptyOutDir: true },
});
