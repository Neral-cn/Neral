// Preview the three proposed integration edits in memory, never change the shared server.
import { registerHooks } from 'node:module';

const target = new URL('../../server.mjs?swarm-review-preview', import.meta.url).href;
const hooks = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url !== target) return result;
    let source = result.source.toString();
    if (!source.includes('swarmReviewRoutes(')) {
      source = "import { swarmReviewRoutes } from './swarm-review-routes.mjs';\n" + source.replace(
        'const routes = [',
        'const routes = [\n    ...swarmReviewRoutes({ swarmRuns, swarmPolicy, projectFor, requireManager, fail }),');
    }
    if (!source.includes('can_review_expansions')) {
      source = source.replace("can_view_runs: member.role === 'manager'",
        "can_view_runs: member.role === 'manager', can_review_expansions: member.role === 'manager'");
    }
    return { ...result, source };
  },
});
export let createReviewServer;
try {
  createReviewServer = (await import(target)).createSelfHostedServer;
} finally {
  hooks.deregister();
}
