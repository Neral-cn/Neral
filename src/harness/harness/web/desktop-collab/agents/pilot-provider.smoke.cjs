'use strict';

// 模型通道手动验证工具（离线默认，需显式 --live）。
//
// 默认行为：什么都不做，不联网、不读配置，只说明用法并退出。
// 只有显式 --live 才允许读取临时测试密钥并发出一次请求；--live --app 才允许
// 从 NERAL_CONFIG_MODULE 指定的 server.cjs 读登录配置。
//
// 硬约束：
//   - 只允许 https://api.ppio.com:443，标准端口，禁止重定向；
//   - 只发一张本地内存构造的无隐私小图（随机色块），不截屏、不启动任何原生程序；
//   - 30 秒超时，不重试；
//   - 绝不执行模型返回的动作，只解析并判断是否命中色块；
//   - 只打印状态码与是否命中，绝不打印响应原文、凭据或异常体。

const zlib = require('node:zlib');
const path = require('node:path');
const readline = require('node:readline');

const ALLOWED_HOST = 'api.ppio.com';
const ALLOWED_PORT = '443';
// 本机 PPIO 的 OpenAI 兼容前缀是 /openai/v1：createProvider 只在后面追加
// /chat/completions，所以这里必须带全，否则会打到站点根上 404。
const PPIO_BASE = 'https://' + ALLOWED_HOST + '/openai/v1';
const ALLOWED_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
const TIMEOUT_MS = 30_000;
const IMAGE_EDGE = 256;
const BLOCK_EDGE = 48;

// 最近一次真实 HTTP 状态码；只有收到响应才会被写入。
let lastHttpStatus = 0;

const { createProvider } = require('./pilot.cjs');
const { parseActionLines } = require('./pilot-prompt.cjs');

function usage() {
  return [
    '模型通道手动验证（默认禁用，不联网、不读配置）。',
    '',
    '  node pilot-provider.smoke.cjs                          仅显示本说明',
    '  node pilot-provider.smoke.cjs --live                   从 stdin 第一行读临时测试密钥',
    '  node pilot-provider.smoke.cjs --live --app             从 NERAL_CONFIG_MODULE 读登录配置',
    '',
    '--live --app 需要环境变量 NERAL_CONFIG_MODULE 指向 server.cjs 的绝对路径，',
    '该模块需导出 readHostAiConfig({dataDir, dbFile})。',
    '端点固定 ' + PPIO_BASE + '（标准 443，禁重定向），模型 ' + ALLOWED_MODEL + '，',
    '30 秒超时，不重试。',
  ].join('\n');
}

function fail(message) {
  process.stderr.write(message + '\n');
  process.exitCode = 2;
}

// ---- PNG：本地内存构造，不读写文件 ----

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0, 0);
  return Buffer.concat([length, body, crc]);
}

function makePng(width, height, paint) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const base = y * stride;
    raw[base] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint(x, y);
      const at = base + 1 + x * 3;
      raw[at] = r;
      raw[at + 1] = g;
      raw[at + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// 白底 + 一个随机位置的红块；位置未知给模型，用来判断它是否真的在看图。
function makeTestImage() {
  const maxX = IMAGE_EDGE - BLOCK_EDGE;
  const x = Math.floor(Math.random() * (maxX + 1));
  const y = Math.floor(Math.random() * (maxX + 1));
  const png = makePng(IMAGE_EDGE, IMAGE_EDGE, (px, py) => {
    const inside = px >= x && px < x + BLOCK_EDGE && py >= y && py < y + BLOCK_EDGE;
    return inside ? [220, 40, 40] : [255, 255, 255];
  });
  return { png, x, y };
}

// ---- 输入 ----

function readLine(timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', (line) => { rl.close(); finish(String(line || '').trim()); });
    rl.once('close', () => finish(''));
    const timer = setTimeout(() => { rl.close(); finish(''); }, timeoutMs);
    if (timer.unref) timer.unref();
  });
}

async function readAppConfig() {
  const modulePath = process.env.NERAL_CONFIG_MODULE;
  if (!modulePath || !path.isAbsolute(modulePath)) {
    throw new Error('NERAL_CONFIG_MODULE 必须是 server.cjs 的绝对路径');
  }
  const mod = require(modulePath);
  if (typeof mod.readHostAiConfig !== 'function') {
    throw new Error('该模块没有导出 readHostAiConfig');
  }
  const appData = process.env.APPDATA;
  if (!appData) throw new Error('APPDATA 不可用');
  const dataDir = path.join(appData, 'Neral Collaboration', 'data');
  const dbFile = path.join(dataDir, 'db.sqlite');
  const config = await mod.readHostAiConfig({ dataDir, dbFile });
  return config || {};
}

// ---- 请求 ----

function assertEndpoint(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new Error('只允许 https');
  if (parsed.hostname !== ALLOWED_HOST) throw new Error('只允许 ' + ALLOWED_HOST);
  const port = parsed.port || '443';
  if (port !== ALLOWED_PORT) throw new Error('只允许标准端口 443');
}

// 受控 fetch：再校验一次端点，禁止重定向，30 秒超时。
async function guardedFetch(url, options) {
  assertEndpoint(url);
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  lastHttpStatus = response.status;
  return response;
}

function statusFromError(error) {
  const text = String((error && error.message) || '');
  const match = text.match(/\b(\d{3})\b/);
  return match ? Number(match[1]) : 0;
}

async function live({ app }) {
  lastHttpStatus = 0;
  let apiKey = '';
  if (app) {
    const config = await readAppConfig();
    apiKey = String(config.apiKey || config.key || config.token || '');
    // 配置里的端点若存在且不是白名单，直接拒绝，不尝试其它地址。
    const configured = config.baseUrl || config.base_url || '';
    if (configured) assertEndpoint(configured);
  } else {
    process.stderr.write('请在第一行粘贴临时测试密钥（不回显，不落盘）：\n');
    apiKey = await readLine(15_000);
  }
  if (!apiKey) throw new Error('没有可用的密钥');

  const provider = createProvider({
    baseUrl: PPIO_BASE,
    apiKey,
    model: ALLOWED_MODEL,
  }, guardedFetch);
  if (!provider) throw new Error('provider 构造失败');

  const { png, x, y } = makeTestImage();
  const reply = await provider.complete({
    system: '你是一个看图回答的助手，只输出一行命令行。',
    prompt: [
      `这张图是 ${IMAGE_EDGE}x${IMAGE_EDGE}，白色背景上有一个 ${BLOCK_EDGE}x${BLOCK_EDGE} 的红色方块。`,
      '请输出一行 click X Y，坐标是红色方块的中心点，单位是图像像素。',
    ].join('\n'),
    image: { mime: 'image/png', data: png.toString('base64') },
  });

  const actions = parseActionLines(String(reply == null ? '' : reply), {
    width: IMAGE_EDGE,
    height: IMAGE_EDGE,
  });
  if (!Array.isArray(actions)) {
    return { status: lastHttpStatus, hit: false };
  }
  const click = actions.find((action) => action && action.action === 'click');
  if (!click) return { status: lastHttpStatus, hit: false };
  const hit = click.x >= x && click.x < x + BLOCK_EDGE && click.y >= y && click.y < y + BLOCK_EDGE;
  return { status: lastHttpStatus, hit };
}

async function main() {
  const argv = process.argv.slice(2);
  const enabled = argv.includes('--live');
  const app = argv.includes('--app');

  if (!enabled) {
    process.stdout.write(usage() + '\n');
    return;
  }
  if (app && argv.includes('--stdin')) {
    fail('--app 与 --stdin 只能选一个');
    return;
  }

  try {
    const result = await live({ app });
    // 只报状态码与是否命中，绝不打印响应原文或异常体。
    process.stdout.write(`status: ${result.status}\nhit: ${result.hit ? 'yes' : 'no'}\n`);
    process.exitCode = result.hit ? 0 : 1;
  } catch (error) {
    // 优先用真实 HTTP 状态；没收到响应才退回从消息里取。
    const status = lastHttpStatus || statusFromError(error);
    if (status) {
      process.stdout.write(`status: ${status}\nhit: no\n`);
      process.exitCode = 1;
      return;
    }
    // 非 HTTP 错误只说类别，不回显异常体。
    const kind = error && error.name === 'TimeoutError' ? '超时' : '未完成';
    process.stdout.write(`status: 0\nhit: no\nreason: ${kind}\n`);
    process.exitCode = 2;
  }
}

main();
