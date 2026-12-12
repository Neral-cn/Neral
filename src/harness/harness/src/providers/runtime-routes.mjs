import { fingerprint, RunError } from '../domain/run.mjs';
import { ALLOWED_V1_TOOLS } from '../domain/types.mjs';
import { assertRunPermissions, validateRouteAccess } from '../security/policy.mjs';
import { createToolRegistry } from '../tools/registry.mjs';
import { createProviderRouter } from './router.mjs';
import { runToolLoop } from './tool-loop.mjs';
import { templateProvider } from './template.mjs';
import { codingErrors } from '../coding/runtime.mjs';

export function createRuntimeRoutes({ routes, allowedInternalHosts, identity, limits, fetchImpl, replayConfig, runTool, plugins, coding }) {
  const router = createProviderRouter({ routes: routes.filter(route => route.dialect !== 'template'), allowedInternalHosts, fetchImpl });
  const toolRegistry = createToolRegistry({ runTool });
  const prepare = (input, routeId) => {
    const { route_policy, data_classification, allowed_tools, approval_mode, approval_required_tools } = input.policy ?? {};
    if (input.code && !coding) throw new RunError('coding_repository_denied', 403);
    const grantedTools = [...(plugins?.grantedNames(input) ?? []), ...(coding?.grantedNames(input) ?? [])];
    const runInput = assertRunPermissions({
      ...input, route_id: routeId, spec_rev: input.task_rev, acceptance_criteria: input.acceptance,
      route_policy, data_classification, allowed_tools: allowed_tools ?? [...ALLOWED_V1_TOOLS, ...grantedTools],
      approval_mode, approval_required_tools,
      deadline_at: input.deadline ? new Date(input.deadline).toISOString() : null,
    }, identity, grantedTools);
    if (input.required_tools?.some(tool => !runInput.allowed_tools.includes(tool))) {
      throw new RunError('required_tool_denied', 403);
    }
    if (input.code && ['finish', 'code_check'].some(tool => !runInput.allowed_tools.includes(tool))) {
      throw new RunError('required_tool_denied', 403);
    }
    return runInput;
  };
  const resolve = (runInput) => router.resolve({
    runInput, requireTools: true, replayConfig: { ...replayConfig?.[runInput.route_id], persistentTurnIndex: true },
  }).adapter;

  const routeFingerprints = new Map(routes.map(route => [route.id,
    fingerprint([route.dialect, route.model ?? null, URL.parse(route.endpoint ?? '')?.origin ?? null]),
  ]));
  const runtimeRoutes = new Map(routes.map(route => [route.id, {
    attach: coding && (input => coding.attach(input)),
    allows(input) {
      try {
        const runInput = prepare(input, route.id);
        if (route.dialect === 'template') {
          validateRouteAccess({ route, runInput, allowedInternalHosts });
          return !input.code && !input.required_tools?.length;
        }
        resolve(runInput);
        return true;
      } catch (error) {
        if (error.status >= 400 && error.status < 500) return false;
        throw error;
      }
    },
    async run(context) {
      const { input, signal, savedCheckpoint, checkpoint, answer, reserveRound, recordUsage,
        closeUnreportedRound, readVersion, writeDraft, conversationHistory, recordApproval, recordToolCall } = context;
      const routeFingerprint = routeFingerprints.get(route.id);
      if (savedCheckpoint?.route_fingerprint !== undefined && savedCheckpoint.route_fingerprint !== routeFingerprint) {
        throw new RunError('route_config_changed', 409);
      }
      const runInput = prepare(input, route.id);
      if (route.dialect === 'template') {
        if (input.code) throw new RunError('coding_requires_model_route', 422);
        return templateProvider(context);
      }
      const provider = resolve(runInput);
      const workspace = await coding?.open(input, context);
      let session;
      const registry = workspace?.registry(toolRegistry) ?? toolRegistry;
      const withWorkspace = async state => ({
        ...state, route_fingerprint: routeFingerprint,
        ...(workspace && { coding_workspace: await workspace.snapshot() }),
      });
      try {
        session = await plugins?.open({ input, runInput, context, builtinRegistry: registry });
        const outcome = await runToolLoop({
          runInput, provider, toolRegistry: session?.registry ?? registry, skills: session?.skills, signal, limits,
          codingWorkspace: workspace?.guidance, allowEmptyDeliverables: Boolean(workspace),
          conversationHistory: conversationHistory ?? input.conversation_history,
          approvalMode: runInput.approval_mode,
          approvalRequiredTools: [...(runInput.approval_required_tools ?? []), ...(session?.approvalRequiredTools ?? [])],
          failFastCodes: ['tool_sandbox_unavailable', ...codingErrors],
          initialState: savedCheckpoint ? { ...savedCheckpoint, userAnswer: answer } : undefined,
          projectPort: {
            async readVersion(_projectId, versionId) {
              return { version_id: versionId, content: await readVersion(versionId) };
            },
          },
          hooks: {
            beforeTurn: request => reserveRound({
              inputTokens: Math.ceil(Buffer.byteLength(JSON.stringify(request), 'utf8') / 2.5) + 128,
            }),
            afterTurn: usage => usage ? recordUsage(usage) : closeUnreportedRound(),
            onCheckpoint: async state => checkpoint(await withWorkspace(state)),
            onToolResult: record => recordToolCall?.(record),
            onApprovalRequired: info => recordApproval?.(info.name, 'requested'),
            onApprovalDecision: info => recordApproval?.(info.name, info.approved ? 'approved' : 'denied'),
            writeDraft,
          },
        });
        signal.throwIfAborted();
        if (outcome.outcome === 'waiting_user') {
          return {
            question: outcome.question,
            ...(outcome.approval_request ? { approval: outcome.approval_request } : {}),
            checkpoint: await withWorkspace(outcome.checkpoint),
          };
        }
        if (outcome.outcome !== 'finished') throw outcome.error;
        return {
          summary: outcome.result.summary,
          ...(outcome.result.changes ? { changes: outcome.result.changes } : {}),
          ...(outcome.result.checks ? { checks: outcome.result.checks } : {}),
          artifacts: [
            ...(workspace?.artifacts() ?? []),
            ...outcome.result.artifacts.map(({ filename, content }) => ({ name: filename, bytes: content })),
          ],
        };
      } finally {
        await Promise.allSettled([session?.close(), workspace?.close()]);
      }
    },
  }]));
  if (runtimeRoutes.size !== routes.length) throw new RunError('duplicate_route', 422);
  return runtimeRoutes;
}
