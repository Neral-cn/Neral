// drag.cjs 单元测试：静止持有、锚点固定、回馈免疫、可靠停止、持久化、缩放舍入。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDragController } = require('./drag.cjs');

function fixture({ cursor = { x: 100, y: 100 }, position = [10, 20] } = {}) {
  const state = { cursor: { ...cursor }, position: [...position], moves: [], persists: 0 };
  const drag = createDragController({
    getCursorPoint: () => ({ ...state.cursor }),
    getWindowPosition: () => [...state.position],
    setWindowPosition: (x, y) => { state.moves.push([x, y]); state.position = [x, y]; },
    persist: () => { state.persists += 1; },
  });
  return { drag, state };
}

test('静止持有：光标不动时连发 moveTo 不产生任何 setPosition（bug 回归）', () => {
  const { drag, state } = fixture();
  assert.equal(drag.begin(), true);
  for (let i = 0; i < 10; i += 1) assert.equal(drag.moveTo(), true);
  assert.deepEqual(state.moves, [], '光标静止时窗口不得漂移');
  assert.deepEqual(state.position, [10, 20]);
});

test('光标移动：窗口按固定锚点跟随，位移量与光标一致，无累积误差', () => {
  const { drag, state } = fixture();
  drag.begin(); // 锚点 = (100-10, 100-20) = (90, 80)
  state.cursor = { x: 180.4, y: 160.6 };
  assert.equal(drag.moveTo(), true);
  assert.deepEqual(state.moves, [[90, 81]], '目标 = round(光标 - 锚点)，180.4-90=90.4→90，160.6-80=80.6→81');
  // 光标再前进后原路返回：窗口精确回到出发点的位移镜像，锚点不重算。
  state.cursor = { x: 100, y: 100 };
  assert.equal(drag.moveTo(), true);
  assert.deepEqual(state.moves, [[90, 81], [10, 20]], '光标回到原地，窗口回到原地，无往返累积误差');
});

test('回馈免疫：窗口移动后重复 moveTo（模拟合成 pointermove）不再触发 setPosition', () => {
  const { drag, state } = fixture();
  drag.begin();
  state.cursor = { x: 150, y: 120 };
  drag.moveTo();
  const movesAfterFirst = state.moves.length;
  // 模拟：窗口移动产生合成 pointermove，但物理光标没动。
  for (let i = 0; i < 20; i += 1) drag.moveTo();
  assert.equal(state.moves.length, movesAfterFirst, '静止回馈不得再次 setPosition');
});

test('可靠停止：end 后 stray moveTo 无效，位置保持', () => {
  const { drag, state } = fixture();
  drag.begin();
  state.cursor = { x: 300, y: 300 };
  drag.moveTo();
  const settled = [...state.position];
  assert.equal(drag.end(), true);
  assert.equal(drag.moveTo(), false, '松手后 stray moveTo 必须失效');
  state.cursor = { x: 999, y: 999 };
  assert.equal(drag.moveTo(), false);
  assert.deepEqual(state.position, settled, '松手后窗口不得移动或回跳');
  assert.equal(state.persists, 1, 'end 恰好持久化一次');
});

test('end 后可重新 begin；未 begin 时 end/moveTo 返回 false', () => {
  const { drag, state } = fixture();
  assert.equal(drag.moveTo(), false);
  assert.equal(drag.end(), false);
  assert.equal(state.persists, 0, '未激活不得持久化');
  drag.begin();
  state.cursor = { x: 110, y: 120 };
  assert.equal(drag.moveTo(), true);
  assert.equal(drag.end(), true);
  drag.begin(); // 重新开始：锚点按当前光标与窗口位置重取
  assert.equal(drag.isActive(), true);
  assert.equal(drag.moveTo(), true); // 光标未再动：目标等于当前位置，不产生新移动
  assert.equal(state.moves.length, 1);
});

test('分数缩放舍入：150% 缩放下的 DIP 坐标取整稳定（同输入同输出）', () => {
  const { drag, state } = fixture({ cursor: { x: 100.4, y: 50.6 }, position: [10, 20] });
  drag.begin(); // 锚点 = (90.4, 30.6)
  state.cursor = { x: 200.7, y: 99.4 };
  drag.moveTo();
  assert.deepEqual(state.moves, [[110, 69]], 'round(200.7-90.4)=110，round(99.4-30.6)=69');
  state.cursor = { x: 200.7, y: 99.4 };
  drag.moveTo();
  assert.equal(state.moves.length, 1, '同输入必须同输出：不因重复调用而继续取整漂移');
});

test('缺注入钩子时构造抛错', () => {
  assert.throws(() => createDragController({}), TypeError);
});
