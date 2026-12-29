'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { MAX_TASKS, TASK_STATES, validateContext, routeProjectId } = require('./project-context.cjs');

const task = (extra = {}) => ({
  id: 'tsk_1', title: '整理调研提纲', rev: 3, state: 'running', acceptance: '覆盖五个访谈对象', ...extra,
});
const context = (extra = {}) => ({ id: 'prj_1', name: '客户调研报告', tasks: [task()], ...extra });

test('null 与 undefined 是合法的清空指令', () => {
  assert.deepEqual(validateContext(null), { ok: true, value: null, reason: null });
  assert.deepEqual(validateContext(undefined), { ok: true, value: null, reason: null });
});

test('合法上下文被重建为固定字段的冻结快照', () => {
  const source = context({ tasks: [task(), task({ id: 'tsk_2', rev: 0, state: 'planned', acceptance: '' })] });
  const result = validateContext(source);
  assert.equal(result.ok, true);
  assert.equal(result.reason, null);
  assert.deepEqual(Object.keys(result.value).sort(), ['id', 'name', 'tasks']);
  assert.deepEqual(result.value.tasks[0], {
    id: 'tsk_1', title: '整理调研提纲', rev: 3, state: 'running', acceptance: '覆盖五个访谈对象',
  });
  assert.equal(result.value.tasks[1].rev, 0);
  assert.equal(result.value.tasks[1].acceptance, '');
  assert.ok(Object.isFrozen(result.value));
  assert.ok(Object.isFrozen(result.value.tasks));
  assert.ok(Object.isFrozen(result.value.tasks[0]));

  // 输入对象与返回值不共享引用，事后修改输入不影响快照。
  source.tasks[0].title = '被改掉的标题';
  source.name = '别的项目';
  assert.equal(result.value.tasks[0].title, '整理调研提纲');
  assert.equal(result.value.name, '客户调研报告');
});

test('多余字段整体拒绝：token 等凭据不会被裁掉后转发', () => {
  const cases = [
    context({ token: 'secret' }),
    context({ project_id: 'prj_1' }),
    context({ tasks: [task({ owner: 'u1' })] }),
    context({ tasks: [{ ...task(), extra: true }] }),
    { id: 'prj_1', name: 'x' },
    { tasks: [] },
  ];
  for (const value of cases) {
    const result = validateContext(value);
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.equal(result.value, null);
    assert.ok(typeof result.reason === 'string' && result.reason.length > 0);
  }
  assert.equal(validateContext(context({ token: 'secret' })).reason, 'context_unexpected_field');
  assert.equal(validateContext(context({ tasks: [task({ owner: 'u1' })] })).reason, 'context_task_invalid');
});

test('拒绝非对象与非法 id/name', () => {
  for (const value of ['prj_1', 42, true, [], [context()], () => {}]) {
    assert.equal(validateContext(value).ok, false, String(value));
  }
  const bad = [
    context({ id: '' }),
    context({ id: '../etc' }),
    context({ id: 'x'.repeat(129) }),
    context({ id: 7 }),
    context({ name: '' }),
    context({ name: '   ' }),
    context({ name: 'a\nb' }),
    context({ name: 'x'.repeat(201) }),
    context({ name: null }),
  ];
  for (const value of bad) assert.equal(validateContext(value).ok, false, JSON.stringify(value));
  assert.equal(validateContext(context({ id: '' })).reason, 'context_id_invalid');
  assert.equal(validateContext(context({ name: '   ' })).reason, 'context_name_invalid');
});

test('任务字段按现有枚举与数字 rev 校验', () => {
  assert.deepEqual(TASK_STATES, ['planned', 'ready', 'running', 'blocked', 'in_review', 'accepted', 'cancelled']);
  for (const state of TASK_STATES) assert.equal(validateContext(context({ tasks: [task({ state })] })).ok, true);

  const bad = [
    task({ state: 'done' }),
    task({ state: 'RUNNING' }),
    task({ state: null }),
    task({ rev: -1 }),
    task({ rev: 1.5 }),
    task({ rev: '3' }),
    task({ rev: Number.MAX_SAFE_INTEGER + 2 }),
    task({ id: '' }),
    task({ id: 'a b' }),
    task({ title: '' }),
    task({ title: 'a\u0000b' }),
    task({ title: 'x'.repeat(301) }),
    task({ acceptance: 5 }),
    task({ acceptance: 'x'.repeat(2001) }),
    task({ acceptance: 'ok\ninjected' }),
  ];
  for (const badTask of bad) {
    const result = validateContext(context({ tasks: [badTask] }));
    assert.equal(result.ok, false, JSON.stringify(badTask));
    assert.equal(result.reason, 'context_task_invalid');
  }
});

test('任务数量上限与重复 id', () => {
  const many = Array.from({ length: MAX_TASKS }, (_, index) => task({ id: 'tsk_' + index }));
  assert.equal(validateContext(context({ tasks: many })).ok, true);
  const result = validateContext(context({ tasks: [...many, task({ id: 'tsk_extra' })] }));
  assert.equal(result.reason, 'context_tasks_too_many');

  const duplicate = validateContext(context({ tasks: [task(), task({ title: '另一个' })] }));
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'context_task_duplicate');

  assert.equal(validateContext(context({ tasks: 'none' })).reason, 'context_tasks_invalid');
});

test('路由项目 id 只认 #/p/<id>，拒绝其他页签与坏编码', () => {
  assert.equal(routeProjectId('http://127.0.0.1:8787/#/p/prj_1/tasks'), 'prj_1');
  assert.equal(routeProjectId('http://127.0.0.1:8787/#/p/prj_1'), 'prj_1');
  assert.equal(routeProjectId('#/p/prj_1?tab=tasks'), 'prj_1');
  assert.equal(routeProjectId('#/p/prj%2D1'), 'prj-1');
  assert.equal(routeProjectId('#/p/%E9%A1%B9%E7%9B%AE'), null, '非 ASCII 项目 id 不在允许字符集内');
  assert.equal(routeProjectId('#/p/'), null);
  assert.equal(routeProjectId('#/projects'), null);
  assert.equal(routeProjectId('#/p/prj_1/../../x'), 'prj_1');
  assert.equal(routeProjectId('http://127.0.0.1:8787/'), null);
  assert.equal(routeProjectId(''), null);
  assert.equal(routeProjectId(null), null);
  assert.equal(routeProjectId('#/p/%E0%A4%A'), null);
});

// 主进程回归：页面刷新/导航、关窗、渲染进程消失都必须同时通知智能体窗口，
// 不能只清 agentsContext，否则已退出的会话仍能看到上一个项目的任务。
test('main.cjs 只有一个写快照的入口，清空时必须转给智能体窗口', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');

  // 唯一的写入口：applyAgentsContext 里的 agentsContext = context;
  const writers = source.match(/^[ \t]*agentsContext = [^;]+;[ \t]*\r?$/gm) || [];
  assert.equal(writers.length, 1, '快照只允许有一处赋值');
  assert.match(writers[0], /agentsContext = context;/);

  const applyBody = /function applyAgentsContext\(context\) \{[\s\S]*?\r?\n\}/.exec(source)?.[0] ?? '';
  assert.ok(applyBody.includes('agentsContext = context;'), '赋值必须在 applyAgentsContext 内');
  assert.ok(applyBody.includes('forwardAgentsContext(context)'), '写入后必须同步给智能体窗口');

  const clearBody = /function clearAgentsContext\(\) \{[\s\S]*?\r?\n\}/.exec(source)?.[0] ?? '';
  assert.ok(clearBody.includes('applyAgentsContext(null)'), '清空必须经过 applyAgentsContext(null)');

  assert.equal((source.match(/localAgents\.setContext\(/g) || []).length, 1,
    'setContext 只允许出现在 forwardAgentsContext 里');
  const forwardBody = /function forwardAgentsContext\(context\) \{[\s\S]*?\r?\n\}/.exec(source)?.[0] ?? '';
  assert.ok(forwardBody.includes('localAgents.setContext(context)'), '转发集中在 forwardAgentsContext');

  for (const hook of ['did-navigate', 'render-process-gone']) {
    assert.ok(source.includes(`on('${hook}', () => { clearAgentsContext(); })`), hook + ' 必须清空并转发');
  }
  const closed = source.slice(source.indexOf("win.on('closed'"));
  assert.ok(closed.slice(0, 200).includes('clearAgentsContext()'), '关闭窗口时必须清空并转发');

  assert.equal((source.match(/applyAgentsContext\(checked\.value\)/g) || []).length, 2,
    '两个 IPC 入口都通过 applyAgentsContext 更新');
});
