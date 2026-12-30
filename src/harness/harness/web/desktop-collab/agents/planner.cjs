'use strict';

// 本机任务规划：把一句自然中文 + 控件表，变成有序的步骤列表。
// 纯函数：不碰文件系统、不发网络、不起进程，便于单测和复用。

// 动作枚举，与 Desktop.exe 的 apply.action 一致。
const ACTIONS = Object.freeze(['invoke', 'setValue', 'select', 'toggle', 'scrollUp', 'scrollDown']);

// 动词表：长的先匹配，避免「取消勾选」被「勾选」截断。
// 第三项是勾选类动作的期望状态：true 勾选、false 取消、null 无方向（切换）。
// 有方向的指令不能当成盲翻转，必须能读到当前 checked 才允许执行。
const VERBS = Object.freeze([
  ['取消勾选', 'toggle', false],
  ['取消选中', 'toggle', false],
  ['切换勾选', 'toggle', null],
  ['切换选中', 'toggle', null],
  ['向下滚动', 'scrollDown', null],
  ['向上滚动', 'scrollUp', null],
  ['往下滚动', 'scrollDown', null],
  ['往上滚动', 'scrollUp', null],
  ['向下滑', 'scrollDown', null],
  ['向上滑', 'scrollUp', null],
  ['往下滚', 'scrollDown', null],
  ['往上滚', 'scrollUp', null],
  ['勾选', 'toggle', true],
  ['选中', 'toggle', true],
  ['点击', 'invoke', null],
  ['按下', 'invoke', null],
  ['输入', 'setValue', null],
  ['填写', 'setValue', null],
  ['填入', 'setValue', null],
  ['写入', 'setValue', null],
  // 口语：说完「填」「写」也会跟着控件名出现。
  ['填', 'setValue', null],
  ['写', 'setValue', null],
  ['选择', 'select', null],
  ['点开', 'invoke', null],
  ['点', 'invoke', null],
  ['选', 'select', null],
  ['按', 'invoke', null],
]);

// 多步的分隔词，只认明确的顺序连接词，避免把逗号里的并列名词切开。
const SEPARATORS = Object.freeze([
  '，然后', '，再', '然后再', '，接着', '，最后', '，随后',
  '接着', '随后', '之后', '最后', '然后', '再', '；', ';',
]);

const MAX_INSTRUCTION = 500;
const MAX_STEPS = 8;

// 只保留可用的字符类别，防止把控制字符带进执行器。
function clean(value) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

// 归一化：全角转半角、去空白、英文小写，用于名字比对。
function fold(value) {
  const text = clean(value)
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, '')
    .toLowerCase();
  return text;
}

// 引号配对：中英文直角/弯引号都算定界符，内容原样保留。
const QUOTES = Object.freeze([
  ['「', '」'], ['『', '』'], ['\u201c', '\u201d'], ['\u2018', '\u2019'],
  ['"', '"'], [String.fromCharCode(39), String.fromCharCode(39)],
]);

// 从一句里取引号包裹的文本；只去掉外层定界符，内部标点（含分号、句号）原样保留。
function quoted(text) {
  for (const [open, close] of QUOTES) {
    const start = text.indexOf(open);
    if (start < 0) continue;
    const end = text.indexOf(close, start + 1);
    if (end > start + 1) return text.slice(start + 1, end);
  }
  return null;
}

// 在文本里找动词：返回最先出现且最长的那一个。
function findVerb(text) {
  let best = null;
  for (const [word, action, desired] of VERBS) {
    const at = text.indexOf(word);
    if (at < 0) continue;
    if (!best || at < best.at || (at === best.at && word.length > best.word.length)) {
      best = { word, action, desired, at };
    }
  }
  return best;
}

// 把一句话拆成有序片段；引号里的分号、逗号不算分隔符，避免把写入内容切断。
function split(text) {
  const pieces = [];
  let current = '';
  let close = null;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (close) {
      current += ch;
      if (ch === close) close = null;
      continue;
    }
    const pair = QUOTES.find(([open]) => open === ch);
    if (pair) { close = pair[1]; current += ch; continue; }
    const separator = SEPARATORS.find((item) => text.startsWith(item, index));
    if (separator) { pieces.push(current); current = ''; index += separator.length - 1; continue; }
    current += ch;
  }
  pieces.push(current);
  return pieces.map((piece) => piece.trim()).filter(Boolean);
}

// 去掉目标描述里的介词和客套词，留下控件名。
function stripTarget(value) {
  return clean(value)
    .replace(/^[\s,，、]+/, '')
    .replace(/^(?:请|帮我|麻烦)?(?:先|再|然后|接着)?/, '')
    .replace(/^(?:把|将|于|在|对|给|向|往)/, '')
    .replace(/(?:按钮|控件|选项|位置|那里|这个|那个|里|中|上)$/u, (tail) => tail)
    .replace(/[\s,，。、]+$/, '')
    .trim();
}

// 在控件表里找目标：完全相等优先，其次互相包含；同长度多命中视为歧义。
function matchControls(controls, target, action) {
  const needle = fold(target);
  if (!needle) return { ok: false, error: '没听清要对哪个控件操作' };
  const usable = controls.filter((item) => {
    const actions = Array.isArray(item.actions) ? item.actions : [];
    return actions.length === 0 || actions.includes(action);
  });
  if (usable.length === 0) return { ok: false, error: '当前窗口没有可操作控件' };

  const exact = usable.filter((item) => fold(item.name) === needle);
  if (exact.length === 1) return { ok: true, control: exact[0] };
  if (exact.length > 1) return { ok: false, ambiguous: exact, error: '有多个同名控件，请手选' };

  // 包含匹配：命中多个就是歧义，不按长短去猜——「保存草稿」与「保存并关闭」
  // 都可能被「保存」指到，猜错会点到别的按钮上。
  const loose = [];
  for (const item of usable) {
    const name = fold(item.name);
    if (!name) continue;
    if (name.includes(needle) || needle.includes(name)) loose.push(item);
  }
  if (loose.length === 1) return { ok: true, control: loose[0] };
  if (loose.length > 1) return { ok: false, ambiguous: loose, error: '有多个相近控件，请手选' };
  return { ok: false, error: '没找到「' + clean(target) + '」对应的控件' };
}

// 解析单步。返回 {ok, step} 或 {ok:false, error, ambiguous?}。
function parseStep(text, controls) {
  const sentence = clean(text);
  if (!sentence) return { ok: false, error: '指令为空' };

  const verb = findVerb(sentence);
  if (!verb) return { ok: false, error: '听不懂这一步，请说明要点击、选择、勾选、滚动还是输入' };

  const prefix = sentence.slice(0, verb.at);
  const suffix = sentence.slice(verb.at + verb.word.length);

  // 滚动不需要具体控件；若窗口里有可滚动列表就绑到它，否则报错。
  if (verb.action === 'scrollUp' || verb.action === 'scrollDown') {
    const scroller = controls.find((item) => {
      const actions = Array.isArray(item.actions) ? item.actions : [];
      return actions.includes('scrollUp') || actions.includes('scrollDown');
    });
    if (!scroller) return { ok: false, error: '当前窗口没有可滚动的区域' };
    return {
      ok: true,
      step: { action: verb.action, key: scroller.key, name: scroller.name },
    };
  }

  if (verb.action === 'setValue') {
    // 「在搜索框输入 你好」：目标是动词前，文本是引号内或动词后。
    const literal = quoted(suffix) ?? quoted(prefix);
    const value = literal != null ? literal : clean(suffix.replace(/^[:：\s]+/, ''));
    if (!value) return { ok: false, error: '没听清要输入什么' };
    if (value.length > 2000) return { ok: false, error: '输入内容过长' };
    const target = stripTarget(prefix.replace(/["'\u201c\u2018][^"'\u201d\u2019]*["'\u201d\u2019]/g, ''));
    const found = matchControls(controls, target, 'setValue');
    if (!found.ok) return found;
    return {
      ok: true,
      step: { action: 'setValue', key: found.control.key, name: found.control.name, text: value },
    };
  }

  // 其余动作：目标可能在动词前，也可能在动词后。
  const tail = suffix.replace(/^[:：\s]+/, '');
  const fromBefore = stripTarget(prefix);
  const candidates = [fromBefore, stripTarget(tail)].filter(Boolean);

  let lastFailure = null;
  let control = null;
  for (const target of candidates) {
    const found = matchControls(controls, target, verb.action);
    if (found.ok) {
      control = found.control;
      break;
    }
    lastFailure = found;
    if (found.ambiguous) break; // 有歧义就不再试下一个候选，交给手选。
  }
  if (!control) return lastFailure ?? { ok: false, error: '没找到要操作的控件' };

  const step = { action: verb.action, key: control.key, name: control.name };

  if (verb.action === 'toggle') {
    // 无方向：真的就是切换，翻转即可。
    if (verb.desired == null) return { ok: true, step };
    // 有方向：必须读得到当前勾选状态，否则「勾选」会被当成盲翻转，
    // 在当前已是勾选态时反而取消掉——所以宁可拒绝，让用户改用切换。
    if (typeof control.checked !== 'boolean') {
      return {
        ok: false,
        error: '「' + control.name + '」读不到当前勾选状态，目前只支持「切换」；请改用切换，或先手动确认它的状态',
      };
    }
    // 目标已满足：不再翻转，标记跳过。
    if (control.checked === verb.desired) {
      // 跳过只是预览时的判断：多步指令里前一步可能已经改变了状态，
      // 所以方向必须保留，执行时按实时状态重新判定。
      return { ok: true, step: { ...step, expectedChecked: verb.desired, skip: true, reason: '已满足' } };
    }
    return { ok: true, step: { ...step, expectedChecked: verb.desired } };
  }

  return { ok: true, step };
}

// 汇总步骤成一句人话，给确认框展示。
function summarize(steps) {
  const label = {
    invoke: '点击',
    setValue: '输入',
    select: '选择',
    toggle: '勾选',
    scrollUp: '向上滚动',
    scrollDown: '向下滚动',
  };
  return steps
    .map((step) => {
      const verb = label[step.action] || step.action;
      if (step.action === 'setValue') return `${verb}「${step.name}」为「${step.text}」`;
      if (step.action === 'scrollUp' || step.action === 'scrollDown') return verb;
      // 勾选类必须把方向说清：勾选 / 取消勾选 / 切换，不能只说「勾选」。
      if (step.action === 'toggle') {
        const base = step.expectedChecked === true
          ? `勾选「${step.name}」`
          : step.expectedChecked === false
            ? `取消勾选「${step.name}」`
            : `切换「${step.name}」的勾选状态`;
        return step.skip ? `${base}（执行时若已是目标状态则跳过）` : base;
      }
      return `${verb}「${step.name}」`;
    })
    .join('，然后');
}

// createPlanner() 同步返回 { plan }；plan 纯同步，便于在 preview 里直接调用。
function createPlanner() {
  function plan({ text, controls, target } = {}) {
    const instruction = clean(text);
    if (!instruction) return { ok: false, error: '请输入要做的事' };
    if (instruction.length > MAX_INSTRUCTION) return { ok: false, error: `指令不超过 ${MAX_INSTRUCTION} 个字` };
    if (!Array.isArray(controls) || controls.length === 0) return { ok: false, error: '当前窗口没有可操作控件' };

    const pieces = split(instruction);
    if (pieces.length > MAX_STEPS) return { ok: false, error: `一次最多 ${MAX_STEPS} 步` };

    const steps = [];
    for (const piece of pieces) {
      const parsed = parseStep(piece, controls);
      if (!parsed.ok) {
        return {
          ok: false,
          error: String(parsed.error || '无法理解这一步'),
          ...(parsed.ambiguous ? { ambiguous: parsed.ambiguous.map((item) => ({ key: item.key, name: item.name, role: item.role })) } : {}),
        };
      }
      steps.push(parsed.step);
    }
    if (steps.length === 0) return { ok: false, error: '没有可执行的步骤' };

    // 同一控件连续两次写入视为重复指令，拒绝以免覆盖前一步。
    for (let i = 1; i < steps.length; i += 1) {
      const a = steps[i - 1];
      const b = steps[i];
      if (a.action === 'setValue' && b.action === 'setValue' && a.key === b.key) {
        return { ok: false, error: '同一控件被要求写入两次，请合并成一步' };
      }
    }

    return { ok: true, summary: summarize(steps), steps, target: target ?? null };
  }
  return { plan };
}

module.exports = { createPlanner, ACTIONS, SEPARATORS, VERBS, summarize, fold };
