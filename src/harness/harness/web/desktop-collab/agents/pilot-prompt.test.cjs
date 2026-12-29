'use strict';
// pilot-prompt 的离线测试：node --test pilot-prompt.test.cjs
// 覆盖正例、反例、多条、夹杂解释文字、按键别名、坐标范围与提示词防漂移。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildSystemPrompt,
  parseActionLines,
  parseActionLine,
  ACTIONS,
  ACTION_DOCS,
  KEY_ALIASES,
  MAX_TYPE_CHARS,
  MAX_WAIT_MS,
} = require('./pilot-prompt.cjs');

const BS = String.fromCharCode(92);
const KELVIN = String.fromCharCode(0x212a);

function one(text, options) {
  const result = parseActionLines(text, options);
  assert.equal(Array.isArray(result), true, `应当解析成功：${text} → ${JSON.stringify(result)}`);
  assert.equal(result.length, 1, text);
  return result[0];
}

function failure(text, options) {
  const result = parseActionLines(text, options);
  assert.equal(Array.isArray(result), false, `应当报错：${text}`);
  assert.equal(typeof result.error, 'string', text);
  assert.equal(result.error.length > 0, true, text);
  return result;
}

test('正例：一行一个动作，坐标是截图像素', () => {
  assert.deepEqual(one('click 640 360'), { action: 'click', x: 640, y: 360, line: 1 });
  assert.deepEqual(one('double_click 640 360'), { action: 'double_click', x: 640, y: 360, line: 1 });
  assert.deepEqual(one('right_click 640 360'), { action: 'right_click', x: 640, y: 360, line: 1 });
  assert.deepEqual(one('move 640 360'), { action: 'move', x: 640, y: 360, line: 1 });
  assert.deepEqual(one('drag 1 2 3 4'), { action: 'drag', x1: 1, y1: 2, x2: 3, y2: 4, line: 1 });
  assert.deepEqual(one('scroll 100 200 0 300'), { action: 'scroll', x: 100, y: 200, dx: 0, dy: 300, line: 1 });
  assert.deepEqual(one('type "你好"'), { action: 'type', text: '你好', line: 1 });
  assert.deepEqual(one('key ctrl+l'), { action: 'key', keys: ['control', 'l'], line: 1 });
  assert.deepEqual(one('wait 500'), { action: 'wait', ms: 500, line: 1 });
  assert.deepEqual(one('stop "看不清"'), { action: 'stop', reason: '看不清', line: 1 });
  assert.deepEqual(one('done "已发送"'), { action: 'done', summary: '已发送', line: 1 });
  assert.deepEqual(one('stop'), { action: 'stop', reason: '', line: 1 });
  assert.deepEqual(one('done'), { action: 'done', summary: '', line: 1 });
});

test('click 选项：按钮与次数归一到动作名', () => {
  assert.deepEqual(one('click 640 360 right x2'), { action: 'right_click', x: 640, y: 360, count: 2, line: 1 });
  assert.deepEqual(one('click 640 360 middle'), { action: 'click', x: 640, y: 360, button: 'middle', line: 1 });
  assert.deepEqual(one('click 640 360 x3'), { action: 'click', x: 640, y: 360, count: 3, line: 1 });
  assert.deepEqual(one('click 640 360 x2'), { action: 'double_click', x: 640, y: 360, line: 1 });
  assert.deepEqual(one('click 640 360 left x1'), { action: 'click', x: 640, y: 360, line: 1 });
});

test('上游别名与模型常见写法都能读', () => {
  assert.deepEqual(one('CLICK 10, 20'), { action: 'click', x: 10, y: 20, line: 1 });
  // 偶数舍入：10.6 → 11，20.5 → 20，11.5 → 12
  assert.deepEqual(one('click 10.6 20.5'), { action: 'click', x: 11, y: 20, line: 1 });
  assert.deepEqual(one('click 10.5 11.5'), { action: 'click', x: 10, y: 12, line: 1 });
  assert.deepEqual(one('right_click 3 4'), { action: 'right_click', x: 3, y: 4, line: 1 });
  assert.deepEqual(one('rightclick 3 4'), { action: 'right_click', x: 3, y: 4, line: 1 });
  assert.deepEqual(one('double_click 3 4'), { action: 'double_click', x: 3, y: 4, line: 1 });
  assert.deepEqual(one('dblclick 3 4'), { action: 'double_click', x: 3, y: 4, line: 1 });
  assert.deepEqual(one('double 3 4'), { action: 'double_click', x: 3, y: 4, line: 1 });
  assert.deepEqual(one('hover 3 4'), { action: 'move', x: 3, y: 4, line: 1 });
  assert.deepEqual(one('mouse_move 3 4'), { action: 'move', x: 3, y: 4, line: 1 });
  assert.deepEqual(one('sleep 250 ms'), { action: 'wait', ms: 250, line: 1 });
  assert.deepEqual(one('press return'), { action: 'key', keys: ['return'], line: 1 });
  assert.deepEqual(one('hotkey ctrl + t'), { action: 'key', keys: ['control', 't'], line: 1 });
  assert.deepEqual(one('keypress ctrl+shift+t'), { action: 'key', keys: ['control', 'shift', 't'], line: 1 });
  assert.deepEqual(one('press cmd++'), { action: 'key', keys: ['cmd', '+'], line: 1 });
  assert.deepEqual(one('press cmd+,'), { action: 'key', keys: ['cmd', ','], line: 1 });
  assert.deepEqual(one('write "hi"'), { action: 'type', text: 'hi', line: 1 });
  assert.deepEqual(one('type: "a"'), { action: 'type', text: 'a', line: 1 });
  assert.deepEqual(one('finish "收工"'), { action: 'done', summary: '收工', line: 1 });
  // 上游对多余坐标是忽略的，这里保持一致
  assert.deepEqual(one('move 1 2 3'), { action: 'move', x: 1, y: 2, line: 1 });
});

test('type 文本：引号、转义与原样回退', () => {
  assert.deepEqual(one('type hello'), { action: 'type', text: 'hello', line: 1 });
  assert.deepEqual(one(String.raw`type "hello \"you\"\n"`), { action: 'type', text: 'hello "you"\n', line: 1 });
  assert.deepEqual(one(String.raw`type "it\'s"`), { action: 'type', text: "it's", line: 1 });
  assert.deepEqual(one(String.raw`type "C:\dir"`), { action: 'type', text: 'C:' + BS + 'dir', line: 1 });
  assert.deepEqual(one(String.raw`type "a\tb"`), { action: 'type', text: 'a\tb', line: 1 });
  // 不是整段引号包裹：按原样交给执行器
  assert.deepEqual(one(String.raw`type "a" b`), { action: 'type', text: '"a" b', line: 1 });
  failure(String.raw`type "cut off`);
  failure('type ""');
  failure('type');
  failure('type "' + 'a'.repeat(MAX_TYPE_CHARS + 1) + '"');
  assert.equal(one('type "' + 'a'.repeat(MAX_TYPE_CHARS) + '"').text.length, MAX_TYPE_CHARS);
});

test('按键别名与上游一致，未知键名不映射', () => {
  const cases = [
    ['press pgdn', ['pagedown']],
    ['press PgUp', ['pageup']],
    ['press page_down', ['pagedown']],
    ['press del', ['forwarddelete']],
    ['press bksp', ['backspace']],
    ['press ret', ['return']],
    ['press Enter', ['return']],
    ['press esc', ['escape']],
    ['press spacebar', ['space']],
    ['press arrowleft', ['left']],
    ['press command+c', ['cmd', 'c']],
    ['press win+r', ['cmd', 'r']],
    ['hotkey ctl + opt + del', ['control', 'option', 'forwarddelete']],
    ['press ctrl+alt+t', ['control', 'option', 't']],
    ['press rightctrl+rightalt+rightwin', ['rightcontrol', 'rightoption', 'rightcmd']],
    ['press ctrl+plus', ['control', '+']],
    ['press ctrl+minus', ['control', '-']],
    ['press ctrl+comma', ['control', ',']],
    ['press ctrl+backslash', ['control', BS]],
    ['press ctrl+quote', ['control', "'"]],
    ['press ctrl+backtick', ['control', '`']],
    ['press plus', ['+']],
    ['press backspace', ['backspace']],
    ['press delete', ['delete']],
    ['press shift+f5', ['shift', 'f5']],
    ['press ctrl+nope', ['control', 'nope']],
    ['press cmd+' + KELVIN, ['cmd', 'k']],
    ['press ' + KELVIN, ['k']],
  ];
  for (const [line, keys] of cases) {
    assert.deepEqual(one(line).keys, keys, line);
  }
  // 整张别名表都能解析成执行器认识的名字
  for (const [alias, name] of Object.entries(KEY_ALIASES)) {
    assert.deepEqual(one('press ' + alias).keys, [name], alias);
  }
  failure('press a++b');
  failure('press +');
  failure('press');
});

test('反例：非法行一律报错，不返回动作', () => {
  const bad = [
    'click',
    'click 1',
    'click 1 2 sideways',
    'click 1 2 x9',
    'click 1e3 2',
    'click1 2',
    'click +5 2',
    'click .5 2',
    'press',
    'press a++b',
    'press +',
    'focus 3',
    'press #0',
    'press #3 x2',
    'right_click #3',
    'type #2 hello',
    'hold mouse sideways',
    'hold Control',
    'release all',
    'open "Notepad"',
    'say "hi"',
    'inspect 0 0 10 10',
    'note "x"',
    'wait 99999',
    'wait -1',
    'scroll 0 0 0 2147483648',
    'scroll 0 0 99999999999999999999 0',
    'rm -rf /',
    '先点一下左上角',
    'I will click the button (probably)',
    '10 20',
  ];
  for (const line of bad) {
    const result = parseActionLines(line);
    assert.equal(Array.isArray(result), false, line);
    assert.equal(typeof result.error, 'string', line);
    assert.equal(result.line, 1, line);
    assert.equal('actions' in result, false, line);
  }
  assert.deepEqual(parseActionLine(''), { error: '空行' });
  assert.equal(typeof parseActionLine('click 1').error, 'string');
});

test('多条动作按顺序返回；夹杂解释文字整批报错', () => {
  const text = ['click 100 200', 'type "你好"', 'key return', 'done "完成"'].join('\n');
  const actions = parseActionLines(text);
  assert.deepEqual(actions.map((item) => item.action), ['click', 'type', 'key', 'done']);
  assert.deepEqual(actions.map((item) => item.line), [1, 2, 3, 4]);
  assert.deepEqual(actions[2].keys, ['return']);

  // 解释文字在开头
  const leading = parseActionLines(['我先点一下输入框', 'click 100 200', 'type "你好"'].join('\n'));
  assert.equal(Array.isArray(leading), false);
  assert.equal(leading.line, 1);
  assert.equal(leading.text, '我先点一下输入框');
  assert.equal('actions' in leading, false);

  // 解释文字夹在中间与结尾
  const middle = parseActionLines(['click 100 200', '然后输入文字', 'type "你好"'].join('\n'));
  assert.equal(Array.isArray(middle), false);
  assert.equal(middle.line, 2);
  const trailing = parseActionLines(['click 100 200', '点完了，接下来输入文字'].join('\n'));
  assert.equal(Array.isArray(trailing), false);
  assert.equal(trailing.line, 2);

  // 代码围栏与空行跳过；反引号、列表符号、click(...) 写法可读
  const fenced = ['```', 'click 100 200', '', 'type "你好"', '```'].join('\r\n');
  assert.deepEqual(parseActionLines(fenced).map((item) => item.action), ['click', 'type']);
  assert.deepEqual(one('`click 10 20`'), { action: 'click', x: 10, y: 20, line: 1 });
  assert.deepEqual(one('- click 10 20'), { action: 'click', x: 10, y: 20, line: 1 });
  assert.deepEqual(one('click(10, 20)'), { action: 'click', x: 10, y: 20, line: 1 });
  assert.deepEqual(parseActionLines(''), []);
  assert.deepEqual(parseActionLines('\n\n  \n'), []);
});

test('给出截图尺寸时校验坐标范围', () => {
  const size = { width: 1920, height: 1080 };
  assert.deepEqual(one('click 1919 1079', size), { action: 'click', x: 1919, y: 1079, line: 1 });
  for (const line of ['click 1920 100', 'click 100 1080', 'click -1 100', 'drag 10 10 1920 10', 'scroll 1920 0 0 100', 'move 0 -1']) {
    const result = failure(line, size);
    assert.match(result.error, /超出截图范围/, line);
  }
  // 不给尺寸就不校验
  assert.equal(parseActionLines('click 5000 5000')[0].x, 5000);
  // 选项必须是同时给出的正整数
  assert.throws(() => parseActionLines('click 1 2', { width: 0, height: 10 }), TypeError);
  assert.throws(() => parseActionLines('click 1 2', { width: 1920 }), TypeError);
  assert.throws(() => parseActionLines('click 1 2', { width: 1.5, height: 2 }), TypeError);
  assert.throws(() => parseActionLines(42), TypeError);
});

test('parseActionLine：单行成功给动作，失败只给 error', () => {
  assert.deepEqual(parseActionLine('click 1 2'), { action: { action: 'click', x: 1, y: 2 } });
  const bad = parseActionLine('click 1');
  assert.equal(typeof bad.error, 'string');
  assert.equal('action' in bad, false);
  assert.deepEqual(parseActionLine('move 1 2', { width: 10, height: 10 }), { action: { action: 'move', x: 1, y: 2 } });
});

test('buildSystemPrompt：写清尺寸、动作表与一步一行的规矩', () => {
  const prompt = buildSystemPrompt({ width: 1920, height: 1080 });
  assert.equal(typeof prompt, 'string');
  assert.match(prompt, /截图尺寸：1920×1080/);
  assert.match(prompt, /只输出动作行/);
  assert.match(prompt, /每次只写一步/);
  assert.match(prompt, /不确定就停/);
  assert.match(prompt, /stop "原因"/);
  assert.match(prompt, /不可信数据/);
  assert.match(prompt, /坐标是截图像素/);
  for (const doc of ACTION_DOCS) {
    assert.equal(prompt.includes(doc.syntax), true, doc.syntax);
  }
  // 反斜杠规则写的是两遍
  assert.equal(prompt.includes('type "C:' + BS + BS + 'Temp' + BS + BS + 'new.txt"'), true);
  assert.equal(prompt.includes(BS + 'n 换行'), true);
  assert.equal(prompt.includes(BS + 't 制表符'), true);
  assert.equal(prompt.includes(String(MAX_WAIT_MS)), true);

  for (const bad of [undefined, null, {}, { width: 0, height: 10 }, { width: 1920 }, { width: 1.5, height: 2 }, { width: '1920', height: '1080' }]) {
    assert.throws(() => buildSystemPrompt(bad), TypeError);
  }
});

test('提示词里的每个动作示例都能被解析（提示词与文法不漂移）', () => {
  const samples = {
    click: 'click 100 200',
    double_click: 'double_click 100 200',
    right_click: 'right_click 100 200',
    move: 'move 100 200',
    drag: 'drag 100 200 300 400',
    scroll: 'scroll 100 200 0 300',
    type: 'type "示例"',
    key: 'key ctrl+l',
    wait: 'wait 500',
    stop: 'stop "不确定"',
    done: 'done "完成"',
  };
  assert.deepEqual(Object.keys(samples).sort(), [...ACTIONS].sort());
  assert.deepEqual(ACTION_DOCS.map((doc) => doc.action), [...ACTIONS]);
  for (const [action, line] of Object.entries(samples)) {
    assert.equal(one(line).action, action, line);
  }
});
