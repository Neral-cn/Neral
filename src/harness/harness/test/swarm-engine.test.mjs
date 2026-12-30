import assert from 'node:assert/strict';
import test from 'node:test';
import { cancelRoot, createRoot, finishNode, interruptRoot, resumeRoot, runnable, startNode } from '../src/swarm/engine.mjs';

function rootWith(limits = {}) {
  return createRoot({
    id: 'swarm',
    project_id: 'project',
    owner_id: 'owner',
    agent_id: 'lead',
    agent_ids: ['lead', 'reviewer', 'writer', 'tester'],
    goal: 'Deliver a result',
    limits: {
      max_depth: 3,
      max_parallel: 2,
      max_nodes: 10,
      max_calls: 12,
      max_output_tokens: 12000,
      ...limits,
    },
    now: 100,
  });
}

function task(agent_id) {
  return { agent_id, goal: `Task for ${agent_id}` };
}

function delegate(root, node, agentIds, now = 102) {
  const attempt = startNode(root, node.id, now - 1);
  assert.ok(attempt);
  finishNode(root, node.id, attempt.attempt_id, {
    decision: { type: 'delegate', tasks: agentIds.map(task) },
    output_tokens: 10,
  }, now);
  return attempt;
}

function succeed(root, node, attempt, result = 'done', now = 105) {
  finishNode(root, node.id, attempt.attempt_id, {
    decision: { type: 'finish', result },
    output_tokens: 10,
  }, now);
}

test('a delegated parent yields its slot and synthesizes once all children succeed', () => {
  const root = rootWith();
  const [entry] = root.nodes;
  assert.deepEqual(runnable(root), [entry]);
  delegate(root, entry, ['reviewer', 'writer', null]);

  const [, review, writing, temp] = root.nodes;
  assert.equal(entry.state, 'waiting_children');
  assert.equal(root.state, 'running');
  assert.equal(root.usage.reserved, 0);
  assert.deepEqual(runnable(root), [review, writing]);
  const reviewAttempt = startNode(root, review.id, 103);
  const writingAttempt = startNode(root, writing.id, 103);
  assert.deepEqual(runnable(root), []);
  assert.equal(startNode(root, temp.id, 104), null);
  assert.equal(root.usage.reserved, 3200);
  assert.equal(temp.agent_id, null);
  assert.equal(temp.depth, 1);

  succeed(root, writing, writingAttempt, 'written');
  assert.deepEqual(runnable(root), [temp]);
  const tempAttempt = startNode(root, temp.id, 106);
  succeed(root, temp, tempAttempt, 'temporary result', 107);
  assert.equal(entry.state, 'waiting_children');
  succeed(root, review, reviewAttempt, 'reviewed', 108);
  assert.deepEqual(runnable(root), [entry]);

  const synthesis = startNode(root, entry.id, 109);
  assert.equal(entry.attempts, 2);
  succeed(root, entry, synthesis, 'final synthesis', 110);
  assert.equal(root.state, 'succeeded');
  assert.equal(root.result, 'final synthesis');
  assert.equal(root.finished_at, 110);
  assert.deepEqual(root.usage, { calls: 5, spent: 50, reserved: 0, unknown: 0 });
  assert.deepEqual(runnable(root), []);
});

test('recursive delegation synthesizes from leaves to entry with one execution slot', () => {
  const root = rootWith({ max_parallel: 1, max_depth: 2, max_nodes: 3, max_calls: 5 });
  const [entry] = root.nodes;
  delegate(root, entry, ['reviewer']);
  const [, review] = root.nodes;
  delegate(root, review, ['tester'], 104);
  const [, , testing] = root.nodes;
  assert.equal(testing.parent_id, review.id);
  assert.equal(testing.depth, 2);
  assert.deepEqual(runnable(root), [testing]);

  succeed(root, testing, startNode(root, testing.id, 105), 'tested', 106);
  assert.deepEqual(runnable(root), [review]);
  succeed(root, review, startNode(root, review.id, 107), 'reviewed', 108);
  assert.deepEqual(runnable(root), [entry]);
  succeed(root, entry, startNode(root, entry.id, 109), 'assembled', 110);
  assert.equal(root.state, 'succeeded');
  assert.equal(root.usage.calls, 5);
});

test('a mandatory child failure propagates when its siblings settle', () => {
  const root = rootWith();
  const [entry] = root.nodes;
  delegate(root, entry, ['reviewer', 'writer']);
  const [, review, writing] = root.nodes;
  const reviewAttempt = startNode(root, review.id, 103);
  const writingAttempt = startNode(root, writing.id, 103);
  finishNode(root, review.id, reviewAttempt.attempt_id, { error: 'review failed' }, 104);
  assert.equal(entry.state, 'waiting_children');
  assert.equal(root.usage.spent, 1610);
  assert.equal(root.usage.unknown, 1);

  succeed(root, writing, writingAttempt);
  assert.equal(entry.state, 'failed');
  assert.equal(root.state, 'failed');
  assert.match(root.error, /review failed/);
  assert.equal(root.usage.calls, 3);
  assert.deepEqual(runnable(root), []);
});

test('delegation batches fail atomically for unauthorized members, self-cycles and structural limits', () => {
  const cases = [
    { limits: {}, agents: ['reviewer', 'other'], error: /授权/ },
    { limits: {}, agents: ['lead'], error: /当前成员/ },
    { limits: { max_depth: 0 }, agents: ['reviewer'], error: /深度/ },
    { limits: { max_nodes: 2 }, agents: ['reviewer', 'writer'], error: /节点/ },
    { limits: {}, agents: Array(7).fill(null), error: /1 到 6/ },
    { limits: {}, agents: [], error: /1 到 6/ },
  ];
  for (const { limits, agents, error } of cases) {
    const root = rootWith(limits);
    delegate(root, root.nodes[0], agents);
    assert.equal(root.nodes.length, 1);
    assert.equal(root.state, 'failed');
    assert.match(root.error, error);
  }
});

test('ancestor cycles and delegation from temporary members fail the root', () => {
  for (const agent of ['reviewer', null]) {
    const root = rootWith();
    delegate(root, root.nodes[0], [agent]);
    delegate(root, root.nodes[1], ['lead'], 104);
    assert.equal(root.nodes.length, 2);
    assert.equal(root.state, 'failed');
    assert.match(root.nodes[1].error, agent ? /上级成员/ : /临时成员/);
  }
});

test('a synthesis attempt cannot add another round of children', () => {
  const root = rootWith();
  const [entry] = root.nodes;
  delegate(root, entry, ['reviewer']);
  const [, review] = root.nodes;
  succeed(root, review, startNode(root, review.id, 103));
  delegate(root, entry, ['writer'], 107);
  assert.equal(root.nodes.length, 2);
  assert.equal(root.state, 'failed');
  assert.match(root.error, /只能委派一次/);
});

test('total token budget allows a partial call and reserves space for synthesis', () => {
  const root = rootWith({ max_output_tokens: 30 });
  const [entry] = root.nodes;
  assert.equal(delegate(root, entry, ['reviewer']).max_tokens, 30);
  const [, review] = root.nodes;
  const reviewAttempt = startNode(root, review.id, 103);
  assert.equal(reviewAttempt.max_tokens, 10);

  finishNode(root, review.id, reviewAttempt.attempt_id, {
    decision: { type: 'finish', result: 'reviewed' },
  }, 104);
  assert.equal(root.usage.unknown, 1);
  const synthesis = startNode(root, entry.id, 105);
  assert.equal(synthesis.max_tokens, 10);
  succeed(root, entry, synthesis);
  assert.deepEqual(root.usage, { calls: 3, spent: 30, reserved: 0, unknown: 1 });
});

test('temporarily unavailable token budget defers nodes while permanent exhaustion fails them', () => {
  const root = rootWith({ max_output_tokens: 13 });
  const [entry] = root.nodes;
  delegate(root, entry, ['reviewer', 'writer', 'tester']);
  const [, review, writing, testing] = root.nodes;
  const reviewAttempt = startNode(root, review.id, 103);
  const writingAttempt = startNode(root, writing.id, 103);
  assert.equal(reviewAttempt.max_tokens, 1);
  assert.equal(writingAttempt.max_tokens, 1);
  finishNode(root, review.id, reviewAttempt.attempt_id, {
    decision: { type: 'finish', result: 'reviewed' },
    output_tokens: 1,
  }, 104);
  assert.deepEqual(runnable(root), []);
  assert.equal(startNode(root, testing.id, 104), null);
  assert.equal(testing.state, 'queued');

  finishNode(root, writing.id, writingAttempt.attempt_id, {
    decision: { type: 'finish', result: 'written' },
    output_tokens: 1,
  }, 105);
  assert.deepEqual(runnable(root), [testing]);
  assert.equal(startNode(root, testing.id, 106), null);
  assert.equal(testing.state, 'failed');
  assert.equal(root.state, 'failed');
  assert.match(root.error, /token 预算/);
});

test('an exhausted call budget does not spend the synthesis call on a late child', () => {
  const root = rootWith({ max_calls: 3 });
  const [entry] = root.nodes;
  delegate(root, entry, ['reviewer', 'writer']);
  const [, review, writing] = root.nodes;
  succeed(root, review, startNode(root, review.id, 103));
  assert.equal(startNode(root, writing.id, 106), null);
  assert.equal(writing.state, 'failed');
  assert.equal(root.state, 'failed');
  assert.match(root.error, /调用次数/);
  assert.equal(root.usage.calls, 2);
});

test('the snapshot can be serialized and duplicate and stale completions have no effect', () => {
  const initial = rootWith();
  const [entry] = initial.nodes;
  const firstAttempt = delegate(initial, entry, ['reviewer']);
  const root = JSON.parse(JSON.stringify(initial));
  assert.deepEqual(root, initial);
  succeed(root, entry, firstAttempt);
  assert.deepEqual(root, initial);

  const [, review] = root.nodes;
  succeed(root, review, startNode(root, review.id, 103));
  const synthesis = startNode(root, entry.id, 106);
  const running = structuredClone(root);
  succeed(root, entry, firstAttempt);
  assert.deepEqual(root, running);
  succeed(root, entry, synthesis, 'final', 107);
  const completed = structuredClone(root);
  succeed(root, entry, synthesis, 'duplicate', 108);
  assert.deepEqual(root, completed);
});

test('cancellation and restart interruption settle active reservations once and reject late completions', () => {
  for (const [stop, state] of [[cancelRoot, 'cancelled'], [interruptRoot, 'failed']]) {
    const root = rootWith();
    const [entry] = root.nodes;
    delegate(root, entry, ['reviewer', 'writer', 'tester']);
    const [, review, writing, testing] = root.nodes;
    succeed(root, review, startNode(root, review.id, 103));
    const attempt = startNode(root, writing.id, 106);
    stop(root, 107);
    assert.equal(root.state, state);
    assert.equal(entry.state, state);
    assert.equal(review.state, 'succeeded');
    assert.equal(writing.state, state);
    assert.equal(testing.state, state);
    assert.deepEqual(root.usage, { calls: 3, spent: 20 + attempt.max_tokens, reserved: 0, unknown: 1 });

    const stopped = structuredClone(root);
    succeed(root, writing, attempt, 'late result', 108);
    stop(root, 109);
    assert.deepEqual(root, stopped);
    assert.deepEqual(runnable(root), []);
  }
});

test('a resumed run with one token per remaining node can finish every sibling and synthesize', () => {
  const source = rootWith({ max_output_tokens: 17, max_parallel: 1, max_calls: 6 });
  delegate(source, source.nodes[0], ['reviewer', 'writer', 'tester']);
  const ids = source.nodes.slice(1).map(node => node.id);
  assert.equal(startNode(source, ids[0], 103).max_tokens, 3);
  interruptRoot(source, 104);
  assert.deepEqual(source.usage, { calls: 2, spent: 13, reserved: 0, unknown: 1 });
  const root = resumeRoot(source, 'next', ids, 105);
  for (const id of [...ids, source.nodes[0].id]) {
    const attempt = startNode(root, id, 106);
    assert.equal(attempt.max_tokens, 1);
    finishNode(root, id, attempt.attempt_id, {
      decision: { type: 'finish', result: '1' }, output_tokens: 1,
    }, 107);
  }
  assert.equal(root.state, 'succeeded');
  assert.deepEqual(root.usage, { calls: 6, spent: 17, reserved: 0, unknown: 1 });
});

test('resume refuses insufficient inherited calls or tokens before retrying any node', () => {
  for (const limits of [{ max_calls: 5 }, { max_output_tokens: 16 }]) {
    const source = rootWith(limits);
    delegate(source, source.nodes[0], ['reviewer', 'writer', 'tester']);
    const ids = source.nodes.slice(1).map(node => node.id);
    startNode(source, ids[0], 103);
    interruptRoot(source, 104);
    const before = structuredClone(source);
    assert.throws(() => resumeRoot(source, 'next', ids, 105), /预算不足/);
    assert.deepEqual(source, before);
  }
});

test('reported overage is charged in full and fails the attempt', () => {
  const root = rootWith({ max_output_tokens: 5 });
  const [entry] = root.nodes;
  succeed(root, entry, startNode(root, entry.id, 101));
  assert.equal(root.state, 'failed');
  assert.match(root.error, /超出/);
  assert.deepEqual(root.usage, { calls: 1, spent: 10, reserved: 0, unknown: 0 });
});
