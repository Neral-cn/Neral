// Integration in server.mjs: import { swarmReviewRoutes } from './swarm-review-routes.mjs';
// Spread ...swarmReviewRoutes({ swarmRuns, swarmPolicy, projectFor, requireManager, fail }) into routes.
// All writes use the server's authenticated session, CSRF, idempotency and transaction wrapper.
export function swarmReviewRoutes({ swarmRuns, swarmPolicy, projectFor, requireManager, fail }) {
  const messages = {
    NOT_FOUND: '申请不存在或无权访问',
    ALREADY_REVIEWED: '申请已经处理',
    RUN_NOT_REVIEWABLE: '当前运行无法审核',
    DISCUSSION_CAP_EXCEEDED: '现有授权尚未覆盖申请名额',
    INVALID_DECISION: '无效的审核决定',
  };
  function route(method, pattern, action, field) {
    const write = method === 'PUT';
    return { method, pattern, ...(write ? { body: 'json', replayRole: 'manager' } : {}),
      async handler(ctx) {
        const { project } = projectFor(ctx.user, ctx.params[0]);
        requireManager(ctx.user, project);
        const perform = () => {
          if (field && (!ctx.body || !Object.hasOwn(ctx.body, field) || Object.keys(ctx.body).length !== 1)) {
            fail(422, 'VALIDATION_ERROR', '请仅提交指定字段');
          }
          try {
            const result = action(project.id, ctx.user.id, ctx.params, ctx.body);
            return { status: 200, body: write ? { ok: true } : result };
          } catch (error) {
            if ([403, 404, 409, 422].includes(error.status)) {
              fail(error.status, error.code, messages[error.code] ?? error.message);
            }
            throw error;
          }
        };
        return write ? ctx.write(perform) : perform();
      },
    };
  }
  return [
    route('PUT', /^\/projects\/([^/]+)\/swarm\/rates$/,
      (p, actor, params, body) => swarmPolicy.shared.setRates(p, actor, body)),
    route('PUT', /^\/projects\/([^/]+)\/swarm\/shared\/(team|personal)$/,
      (p, actor, [, scope], body) => swarmPolicy.shared.set(p, actor, scope, body)),
    route('PUT', /^\/projects\/([^/]+)\/swarm\/materials$/,
      (p, actor, params, body) => swarmPolicy.materials.request(p, actor, body)),
    route('PUT', /^\/projects\/([^/]+)\/swarm\/materials\/([^/]+)$/,
      (p, actor, [, id], body) => swarmPolicy.materials.change(p, actor, id, body.action), 'action'),
    route('GET', /^\/projects\/([^/]+)\/swarm\/reviews$/,
      (p, actor) => ({ items: swarmRuns.inbox(p, actor), limits: swarmPolicy.limits(p, actor),
        shared: swarmPolicy.shared.read(p, actor), materials: swarmPolicy.materials.list(p, actor) })),
    route('PUT', /^\/projects\/([^/]+)\/swarm\/reviews\/([^/]+)$/,
      (p, actor, [, ticket], body) => swarmRuns.decide(p, actor, ticket, body.decision), 'decision'),
    route('PUT', /^\/projects\/([^/]+)\/swarm\/runs\/([^/]+)\/requests\/([^/]+)\/reviewer$/,
      (p, actor, [, run, request], body) => swarmRuns.assignReview(p, actor, run, request, body.reviewer_id), 'reviewer_id'),
    route('PUT', /^\/projects\/([^/]+)\/swarm\/limits\/(team|personal)$/,
      (p, actor, [, scope], body) => swarmPolicy.setLimits(p, actor, scope, body)),
  ];
}
