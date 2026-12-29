'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPlanner, ACTIONS, fold, summarize } = require('./planner.cjs');

// 一份贴近真实的控件表：名字、角色、可用动作都由执行器给出。
function controls() {
  return [
    { key: 'k-name', name: '姓名', role: 'textfield', actions: ['setValue'] },
    { key: 'k-city', name: '城市', role: 'combobox', actions: ['select', 'invoke'] },
    { key: 'k-agree', name: '同意条款', role: 'checkbox', actions: ['toggle'], checked: false },
    { key: 'k-save', name: '保存', role: 'button', actions: ['invoke'] },
    { key: 'k-cancel', name: '取消', role: 'button', actions: ['invoke'] },
    { key: 'k-list', name: '文件列表', role: 'list', actions: ['scrollUp', 'scrollDown', 'select'] },
    { key: 'k-note', name: '备注', role: 'textfield', actions: ['setValue'] },
  ];
}

function plan(text, list = controls()) {
  return createPlanner().plan({ text, controls: list, target: 'win-1' });
}

test('动作枚举与执行器一致', () => {
  assert.deepEqual([...ACTIONS], ['invoke', 'setValue', 'select', 'toggle', 'scrollUp', 'scrollDown']);
});

test('点击按钮得到一步 invoke', () => {
  const out = plan('点击保存');
  assert.equal(out.ok, true);
  assert.equal(out.steps.length, 1);
  assert.deepEqual(out.steps[0], { action: 'invoke', key: 'k-save', name: '保存' });
  assert.match(out.summary, /点击「保存」/);
});

test('点击在动词前写成「把保存按钮点一下」也能识别', () => {
  const out = plan('把取消按钮点一下');
  assert.equal(out.ok, true);
  assert.equal(out.steps[0].key, 'k-cancel');
});

test('选择下拉项得到 select', () => {
  const out = plan('选择城市');
  assert.equal(out.ok, true);
  assert.equal(out.steps[0].action, 'select');
  assert.equal(out.steps[0].key, 'k-city');
});

test('勾选带方向：未勾选时给出 expectedChecked=true', () => {
  const on = plan('勾选同意条款');
  assert.equal(on.ok, true);
  assert.equal(on.steps[0].action, 'toggle');
  assert.equal(on.steps[0].key, 'k-agree');
  assert.equal(on.steps[0].expectedChecked, true);
  assert.equal(on.steps[0].skip, undefined);
  assert.match(on.summary, /勾选「同意条款」/);
});

test('取消勾选带方向：已勾选时给出 expectedChecked=false', () => {
  const list = controls().map((item) => (item.key === 'k-agree' ? { ...item, checked: true } : item));
  const off = plan('取消勾选同意条款', list);
  assert.equal(off.ok, true);
  assert.equal(off.steps[0].expectedChecked, false);
  assert.match(off.summary, /取消勾选「同意条款」/);
});

test('目标已满足时标记跳过，不反转', () => {
  // 本来就没勾选，再说「取消勾选」应跳过而不是勾上。
  const alreadyOff = plan('取消勾选同意条款');
  assert.equal(alreadyOff.ok, true);
  assert.equal(alreadyOff.steps[0].skip, true);
  assert.equal(alreadyOff.steps[0].expectedChecked, false);
  assert.match(alreadyOff.summary, /跳过/);

  // 已经勾选，再说「勾选」也应跳过。
  const onList = controls().map((item) => (item.key === 'k-agree' ? { ...item, checked: true } : item));
  const alreadyOn = plan('勾选同意条款', onList);
  assert.equal(alreadyOn.ok, true);
  assert.equal(alreadyOn.steps[0].skip, true);
  assert.equal(alreadyOn.steps[0].expectedChecked, true);
});

test('切换不需要方向，读不到 checked 也允许', () => {
  // 去掉 checked，模拟只声明 toggle 但不暴露状态的控件。
  const list = controls().map(({ checked, ...rest }) => rest);
  const out = plan('切换勾选同意条款', list);
  assert.equal(out.ok, true);
  assert.equal(out.steps[0].action, 'toggle');
  assert.equal(out.steps[0].expectedChecked, undefined);
  assert.equal(out.steps[0].skip, undefined);
  assert.match(out.summary, /切换/);
});

test('读不到 checked 时拒绝带方向的勾选，提示只支持切换', () => {
  const list = controls().map(({ checked, ...rest }) => rest);
  const on = plan('勾选同意条款', list);
  assert.equal(on.ok, false);
  assert.match(on.error, /切换/);

  const off = plan('取消勾选同意条款', list);
  assert.equal(off.ok, false);
  assert.match(off.error, /切换/);
});

test('滚动不需要点名控件，绑到可滚动区域', () => {
  const down = plan('向下滚动');
  assert.equal(down.ok, true);
  assert.equal(down.steps[0].action, 'scrollDown');
  assert.equal(down.steps[0].key, 'k-list');

  const up = plan('向上滚动');
  assert.equal(up.ok, true);
  assert.equal(up.steps[0].action, 'scrollUp');
});

test('「在X输入Y」把文本与目标分开', () => {
  const out = plan('在姓名输入张三');
  assert.equal(out.ok, true);
  assert.deepEqual(out.steps[0], { action: 'setValue', key: 'k-name', name: '姓名', text: '张三' });
  assert.match(out.summary, /输入「姓名」为「张三」/);
});

test('输入带引号时取引号内文本，保留标点', () => {
  const out = plan('在备注输入 "第一行：说明，含标点"');
  assert.equal(out.ok, true);
  assert.equal(out.steps[0].text, '第一行：说明，含标点');
});

test('顺序多步按连接词切开并保持顺序', () => {
  const out = plan('在姓名输入李四，然后勾选同意条款，然后点击保存');
  assert.equal(out.ok, true);
  assert.equal(out.steps.length, 3);
  assert.deepEqual(out.steps.map((s) => s.action), ['setValue', 'toggle', 'invoke']);
  assert.deepEqual(out.steps.map((s) => s.key), ['k-name', 'k-agree', 'k-save']);
});

test('分号也能分隔多步', () => {
  const out = plan('点击保存 ; 向下滚动');
  assert.equal(out.ok, true);
  assert.equal(out.steps.length, 2);
});

test('同名控件有歧义时拒绝并给出候选', () => {
  const list = [
    { key: 'a1', name: '打开', role: 'button', actions: ['invoke'] },
    { key: 'a2', name: '打开', role: 'button', actions: ['invoke'] },
  ];
  const out = plan('点击打开', list);
  assert.equal(out.ok, false);
  assert.ok(Array.isArray(out.ambiguous));
  assert.equal(out.ambiguous.length, 2);
  assert.match(out.error, /手选/);
});

test('相近名字多个命中同样拒绝，不猜', () => {
  const list = [
    { key: 'b1', name: '保存草稿', role: 'button', actions: ['invoke'] },
    { key: 'b2', name: '保存并关闭', role: 'button', actions: ['invoke'] },
  ];
  const out = plan('点击保存', list);
  assert.equal(out.ok, false);
  assert.ok(out.ambiguous);
});

test('最长匹配优先，避免短名抢走长名', () => {
  const list = [
    { key: 'c1', name: '保存', role: 'button', actions: ['invoke'] },
    { key: 'c2', name: '保存草稿', role: 'button', actions: ['invoke'] },
  ];
  // 完全相等优先命中「保存」，不算歧义。
  const out = plan('点击保存', list);
  assert.equal(out.ok, true);
  assert.equal(out.steps[0].key, 'c1');
});

test('控件不支持该动作时拒绝', () => {
  const list = [{ key: 'd1', name: '标签', role: 'statictext', actions: ['invoke'] }];
  const out = plan('在标签输入文字', list);
  assert.equal(out.ok, false);
});

test('找不到控件时拒绝并说明', () => {
  const out = plan('点击不存在的按钮');
  assert.equal(out.ok, false);
  assert.match(out.error, /没找到/);
});

test('没有动词时拒绝', () => {
  const out = plan('这是一个描述');
  assert.equal(out.ok, false);
  assert.match(out.error, /听不懂/);
});

test('空指令与超长指令被拒绝', () => {
  assert.equal(plan('').ok, false);
  assert.equal(plan('   ').ok, false);
  assert.equal(plan('点击保存' + '啊'.repeat(600)).ok, false);
});

test('控件表为空时拒绝', () => {
  const out = plan('点击保存', []);
  assert.equal(out.ok, false);
  assert.match(out.error, /没有可操作控件/);
});

test('输入内容为空时拒绝', () => {
  const out = plan('在姓名输入');
  assert.equal(out.ok, false);
});

test('同一控件连续写入两次被拒绝，避免覆盖', () => {
  const out = plan('在姓名输入张三，然后在姓名输入李四');
  assert.equal(out.ok, false);
  assert.match(out.error, /两次/);
});

test('步骤数超过上限被拒绝', () => {
  const many = Array.from({ length: 12 }, () => '点击保存').join('，然后');
  const out = plan(many);
  assert.equal(out.ok, false);
  assert.match(out.error, /最多/);
});

test('全角与半角输入等价', () => {
  assert.equal(fold('保存'), fold('保存'));
  assert.equal(fold('ＡＢＣ'), 'abc');
  const out = plan('点击 保存');
  assert.equal(out.ok, true);
});

test('summarize 对多步给出可读串', () => {
  const text = summarize([
    { action: 'setValue', key: 'k', name: '姓名', text: '王五' },
    { action: 'invoke', key: 'k2', name: '保存' },
  ]);
  assert.match(text, /输入「姓名」为「王五」/);
  assert.match(text, /点击「保存」/);
});
