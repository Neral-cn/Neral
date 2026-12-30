import { once } from 'node:events';
import path from 'node:path';
import { loadConfig } from '../../config.mjs';
import { createSelfHostedServer } from '../../server.mjs';
import '../../swarm-runner.mjs';

async function compete(dataDir) {
  const app = createSelfHostedServer(loadConfig({
    NERAL_DATA_DIR: dataDir, NERAL_WEB_ROOT: path.join(dataDir, 'static'),
  }));
  const calls = [];
  try {
    process.send({ type: 'ready', pid: process.pid });
    const [request] = await once(process, 'message');
    const run = await app.resumeSwarm(request, { async complete(_, messages, opts) {
      const { goal, depth, children } = JSON.parse(messages[0].content);
      calls.push(goal);
      if (calls.length === 1) {
        process.send({ type: 'executing', goal });
        await once(process, 'message');
      }
      opts.onUsage('openai', { usage: { prompt_tokens: 1, completion_tokens: 5 } });
      return depth ? '18 人' : children.map(child => child.result).join('/');
    } });
    process.send({ type: 'finished', id: run.id, calls });
  } catch (error) {
    if (error.code !== 'SWARM_ALREADY_RESUMED') throw error;
    process.send({ type: 'rejected', status: error.status, code: error.code, calls });
  } finally {
    await app.stop();
  }
}

if (process.send && process.argv[2]) await compete(process.argv[2]);
