import { randomUUID } from "node:crypto";
import { hash, RunError } from "../domain/run.mjs";

const reject = (code, status = 409) => { throw Object.assign(new RunError(code, status), { definitive: true }); };

export function latestTaskOutputIds(project, task) {
  if (Array.isArray(task.latestOutputVersionIds)) return task.latestOutputVersionIds;
  const attempts = Object.values(project.harnessData?.[task.id] ?? {});
  const match = attempts.findLast(({ submission }) => {
    const versions = submission?.file_version_ids;
    return versions?.length && versions.every((id, index) => id === task.outputs.at(index - versions.length));
  });
  return match?.submission.file_version_ids ?? task.outputs.slice(-1);
}

// This adapter runs inside the Demo server, the sole writer of workspace.json.
export function demoProjectPort({ projects, agentsFor, ready, transaction, getBlob, putBlob, confirmedFile,
  event, automatic, routeId = "demo-template", projectLeaseMs = 30_000, clock = Date.now }) {
  const getProject = id => {
    const p = Object.hasOwn(projects(), id) && projects()[id];
    if (!p) reject("project_not_found", 404);
    return p;
  };
  const refs = (p, t, legacy = false) => [...new Set([
    ...(t.inputVersionIds ?? []),
    ...t.deps.flatMap(id => {
      const task = p.tasks.find(dep => dep.id === id);
      if (!task) return [];
      return legacy ? task.outputs.slice(-1) : latestTaskOutputIds(p, task);
    }),
  ])];
  const dispatch = t => t.harnessDispatch ??
    (t.runAt ? "legacy:" + t.runAt + ":" + t.rev : "demo:" + (t.specRev ?? 1));
  const assignment = (p, t) => {
    const roster = agentsFor(p);
    const person = roster.find(person => person.id === t.owner);
    const agent = roster.find(agent => agent.id ===
      (t.agentId ?? (person?.virtual ? person.id : p.agents.find(agent => agent.skill === t.skill)?.id)));
    return person && agent?.virtual && agent.enabled !== false && { owner: person.id, agent: agent.id };
  };
  const scope = ctx => {
    const p = getProject(ctx.input.project_id);
    const t = p.tasks.find(task => task.id === ctx.input.task_id);
    return { p, t, history: p.harnessData?.[ctx.input.task_id]?.[ctx.input.dispatch_key] };
  };
  const historyFor = (p, input) => {
    p.harnessData ??= {};
    const task = p.harnessData[input.task_id] ??= {};
    return task[input.dispatch_key] ??= {
      receipts: {}, uploads: {}, ownerId: input.owner_id, agentId: input.agent_id,
    };
  };
  const eligible = (p, t) => Boolean(t && !t.harnessArchived && t.mode === "Harness" && ready(p, t) && (
    t.status === "doing" && (t.runAt || t.harnessRequested || t.harnessDispatch) ||
    t.status === "todo" && (t.harnessRequested || automatic(p))
  ));
  const inspect = (ctx, { p, t, history } = scope(ctx)) => {
    const who = t && assignment(p, t);
    if (history?.revoked || !eligible(p, t) || dispatch(t) !== ctx.input.dispatch_key ||
        (t.specRev ?? 1) !== ctx.input.task_rev || who?.agent !== ctx.input.agent_id ||
        who?.owner !== ctx.input.owner_id || ctx.input.route_id !== routeId) {
      reject("project_assignment_changed");
    }
    const pinned = JSON.stringify(ctx.input.input_manifest.map(ref => ref.version_id));
    // Runs queued before multi-file handoff already pinned the last file of each dependency.
    if (pinned !== JSON.stringify(refs(p, t)) && pinned !== JSON.stringify(refs(p, t, true))) {
      reject("project_assignment_changed");
    }
  };
  const guard = (ctx, data) => {
    inspect(ctx, data);
    const lease = data.history?.lease;
    if (!lease || lease.lease_id !== ctx.lease?.lease_id || lease.fence !== ctx.lease?.fence ||
        lease.workerFence !== ctx.workerFence || Date.parse(lease.expires_at) <= clock()) {
      reject("project_lease_lost", 503);
    }
  };
  const write = (name, ctx, fn) => transaction(() => {
    ctx.signal?.throwIfAborted();
    const data = scope(ctx);
    const history = historyFor(data.p, ctx.input);
    const existing = history.receipts[ctx.operationKey];
    if (existing) {
      if (existing.name !== name || existing.signature !== ctx.signature) reject("operation_conflict");
      return structuredClone(existing.value);
    }
    const value = fn({ ...data, history });
    history.receipts[ctx.operationKey] = { name, signature: ctx.signature, value: structuredClone(value) };
    return structuredClone(value);
  });
  const findUpload = (history, id) => {
    const upload = Object.hasOwn(history.uploads, id) && history.uploads[id];
    if (!upload) reject("upload_not_found", 404);
    return upload;
  };
  return {
    replaySafe: { claim: true, heartbeat: true, beginUpload: true, putArtifact: true,
      confirmVersion: true, submit: true, revoke: true, reportBlocked: true },
    listProjects: () => Object.keys(projects()),
    authorizeContext(ctx) {
      const { p, t, history } = scope(ctx);
      const who = history?.agentId ? { owner: history.ownerId, agent: history.agentId } : t && assignment(p, t);
      if (who?.owner !== ctx.input.owner_id || who?.agent !== ctx.input.agent_id) reject("assignment_denied", 403);
    },
    listReady(projectId, { cursor, limit }) {
      const p = getProject(projectId);
      const page = p.tasks.filter(t => eligible(p, t) && !t.harnessRunId && (cursor == null || t.id > cursor))
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).slice(0, limit + 1);
      return {
        nextCursor: page.length > limit ? page[limit - 1].id : undefined,
        items: page.slice(0, limit).map(t => {
          const who = assignment(p, t);
          return {
            project_id: p.id, task_id: t.id, dispatch_key: dispatch(t), task_rev: t.specRev ?? 1,
            command_rev: t.rev, title: t.name, acceptance: t.check, goal: p.goal,
            state: "ready", executor: "harness", route_id: routeId,
            dependencies_satisfied: true, assignment_valid: Boolean(who),
            owner_id: who?.owner, agent_id: who?.agent,
            input_manifest: refs(p, t).map(version_id => {
              const v = p.files.find(f => f.id === version_id);
              return { version_id, project_id: v && p.id, name: v?.name, version: v?.n };
            }),
          };
        }),
      };
    },
    inspect(ctx) {
      const data = scope(ctx);
      if (!data.history?.submission) inspect(ctx, data);
    },
    claim(ctx) {
      return write("claim", ctx, data => {
        inspect(ctx, data);
        const { p, t, history } = data;
        if ((history.lease?.workerFence ?? 0) >= ctx.workerFence) reject("project_lease_lost", 503);
        if (!history.lease) {
          t.status = "doing";
          t.harnessDispatch = ctx.input.dispatch_key;
          t.harnessRunId = ctx.runId;
          t.rev++;
          delete t.harnessRequested;
          delete t.runAt;
          event(p, "启动本地执行器「" + t.name + "」");
        }
        history.lease = {
          lease_id: randomUUID(), task_rev: ctx.input.task_rev, fence: ctx.workerFence,
          workerFence: ctx.workerFence, expires_at: new Date(clock() + projectLeaseMs).toISOString(),
          command_rev: t.rev,
        };
        return history.lease;
      });
    },
    heartbeat(ctx) {
      return write("heartbeat", ctx, data => {
        guard(ctx, data);
        data.history.lease.expires_at = new Date(clock() + projectLeaseMs).toISOString();
        data.history.lease.command_rev = data.t.rev;
        return structuredClone(data.history.lease);
      });
    },
    validate(ctx) {
      guard(ctx, scope(ctx));
    },
    readVersion(ctx, versionId) {
      const data = scope(ctx);
      guard(ctx, data);
      if (!ctx.input.input_manifest.some(v => v.version_id === versionId)) reject("version_denied", 403);
      const v = data.p.files.find(v => v.id === versionId);
      if (!v) reject("version_not_found", 404);
      const bytes = getBlob(v.hash);
      if (hash(bytes) !== v.hash) throw new RunError("version_digest_mismatch", 502);
      return bytes;
    },
    lookupReceipt(ctx, name) {
      const previous = scope(ctx).history?.receipts[ctx.operationKey];
      if (!previous) return { status: "absent" };
      if (previous.name !== name || previous.signature !== ctx.signature) reject("operation_conflict");
      return { status: "found", receipt: structuredClone(previous.value) };
    },
    beginUpload(ctx, { name, size, sha256 }) {
      return write("beginUpload", ctx, data => {
        guard(ctx, data);
        const upload_id = randomUUID();
        data.history.uploads[upload_id] = { name, size, sha256 };
        return { upload_id };
      });
    },
    putArtifact(ctx, { upload_id, bytes, sha256 }) {
      return write("putArtifact", ctx, data => {
        guard(ctx, data);
        const upload = findUpload(data.history, upload_id);
        const buffer = Buffer.from(bytes, "base64");
        if (buffer.length !== upload.size || upload.sha256 !== sha256 || hash(buffer) !== sha256) {
          reject("upload_digest_mismatch");
        }
        putBlob(sha256, buffer);
        upload.put = true;
        return { sha256 };
      });
    },
    confirmVersion(ctx, { upload_id, sha256 }) {
      return write("confirmVersion", ctx, data => {
        guard(ctx, data);
        const { p, t, history } = data;
        const upload = findUpload(history, upload_id);
        if (!upload.put || upload.sha256 !== sha256) reject("upload_not_complete");
        const index = Object.values(history.uploads).filter(item => item.version).length;
        upload.version ??= confirmedFile(p, t, upload, index);
        return { version_id: upload.version.id };
      });
    },
    submit(ctx, { file_version_ids, summary }) {
      return write("submit", ctx, data => {
        guard(ctx, data);
        const { p, t, history } = data;
        const versions = file_version_ids.map(id =>
          Object.values(history.uploads).find(item => item.version?.id === id)?.version);
        if (versions.some(version => !version) || new Set(file_version_ids).size !== versions.length) {
          reject("version_denied", 403);
        }
        for (const version of versions) {
          version.n = Math.max(0, ...p.files.filter(v => v.group === version.group).map(v => v.n)) + 1;
          p.files.unshift(version);
        }
        t.outputs.push(...file_version_ids);
        t.latestOutputVersionIds = [...file_version_ids];
        t.status = "review";
        t.rev++;
        const receipt = { submission_id: randomUUID(), file_version_ids };
        history.submission = receipt;
        history.summary = summary;
        history.uploads = {};
        event(p, "提交「" + t.name + "」的交付文件");
        return receipt;
      });
    },
    reportBlocked(ctx, { reason, code }) {
      if (typeof reason !== "string" || !reason.trim() || reason.length > 256 ||
          typeof code !== "string" || !/^[a-z0-9_]{1,64}$/i.test(code)) reject("operation_conflict", 422);
      return write("reportBlocked", ctx, ({ p, t, history }) => {
        if (history.submission || !t || dispatch(t) !== ctx.input.dispatch_key ||
            (t.specRev ?? 1) !== ctx.input.task_rev) return { reported: false };
        if (!history.blocked) {
          history.blocked = { reason, code, reported_at: new Date(clock()).toISOString() };
          event(p, "Harness execution blocked: " + t.name + " (" + code + ")");
        }
        return { reported: true };
      });
    },
    revoke(ctx) {
      return write("revoke", ctx, ({ p, t, history }) => {
        history.revoked = true;
        history.uploads = {};
        if (!history.submission && t && dispatch(t) === ctx.input.dispatch_key && (t.specRev ?? 1) === ctx.input.task_rev) {
          t.harnessDispatch = ctx.input.dispatch_key;
          t.harnessArchived = true;
          t.status = "todo";
          t.rev++;
          delete t.harnessRequested;
          delete t.runAt;
          event(p, "终止「" + t.name + "」的运行");
        }
        return { revoked: true, submission: history.submission };
      });
    },
  };
}
