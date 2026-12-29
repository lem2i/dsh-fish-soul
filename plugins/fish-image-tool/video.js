// Code2Video 链路：重推理模型写自包含 HTML 动画 → CDP 逐帧抓帧 → ffmpeg 合成 mp4
// 不引外部依赖（Node 22+ 内置 WebSocket/fetch）。端点/模型/chrome 路径均可用配置或 env 覆盖。
import { spawn } from 'node:child_process';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const FFMPEG = process.env.FISH_FFMPEG || 'ffmpeg';
// 无内置默认：端点 / 模型只来自环境变量或调用方传入的配置。
const VIDEO_ENDPOINT = process.env.FISH_VIDEO_ENDPOINT || '';
const VIDEO_MODEL = process.env.FISH_VIDEO_MODEL || '';
// 重推理模型：实测 5 秒动画的 reasoning 会吃掉 ~17k token，
// max_tokens 给小了会全部烧在思考上、正文为 0。64k 是实测能稳定出码的值。
const CHAT_MAX_TOKENS = 64000;
// 实测：重推理模型单次生成 3~6 分钟；非流式会被 undici 默认
// headersTimeout(300s) 掐成 fetch failed。必须走 SSE 流式：首包即返、reasoning 持续推流。
const CHAT_TOTAL_TIMEOUT_MS = 900_000;
const CHAT_IDLE_TIMEOUT_MS = 180_000;

export function findChrome() {
  const explicit = process.env.FISH_CHROME || process.env.CHROME_PATH;
  if (explicit && existsSync(explicit)) return explicit;
  const dirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(process.env.HOME || '', '.cache', 'ms-playwright'),
  ].filter(Boolean);
  for (const dir of dirs) {
    try {
      for (const entry of readdirSync(dir)) {
        if (!entry.startsWith('chromium_headless_shell')) continue;
        const p = path.join(dir, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
        if (existsSync(p)) return p;
      }
    } catch { /* 目录不存在就试下一个 */ }
  }
  return '';
}

async function generateVideoHtml(prompt, secs, apiKey, model, endpoint) {
  if (!endpoint || !model) throw new Error('未配置生视频模型或接口');
  const sys = [
    '你是动画工程师。用户会描述一个画面，你输出一个**自包含单文件 HTML** 动画。',
    '硬性要求：',
    `1. 用 canvas 2D 作画，禁止任何外部依赖（不引 CDN、不引图片/字体/库）。`,
    `2. 动画严格按 ${secs} 秒无缝循环：用 requestAnimationFrame 的回调时间戳驱动，t = ((now - start) / 1000) % ${secs}。`,
    '3. 画面宽 800 高 600，深色或浅色纯色/渐变背景，主体居中偏大、清晰可爱。',
    '4. 风格：甜美卡通、粗描边、柔和光影，避免写实纹理。',
    '5. 只输出完整 HTML 代码本身，不要 markdown 围栏、不要任何解释文字。',
    '6. 代码精简：HTML+CSS+JS 总行数控制在 120 行以内；主体 1 个、背景元素不超过 2 个；只用 translate/rotate/scale/opacity 等简单变换，不要粒子系统、物理模拟、逐像素操作或复杂滤镜。',
  ].join('\n');
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      stream: true,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: prompt },
      ],
      max_tokens: CHAT_MAX_TOKENS,
      reasoning_effort: 'low',
    }),
    signal: AbortSignal.timeout(CHAT_TOTAL_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data?.error?.message || `模型请求失败 HTTP ${res.status}`);
  }
  // SSE 逐行收：只攒正文 content，reasoning_content 丢掉。超过 3 分钟没新包视为卡死。
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let html = '';
  let lastChunk = Date.now();
  let finishReason = '';
  for (;;) {
    if (Date.now() - lastChunk > CHAT_IDLE_TIMEOUT_MS) {
      try { await reader.cancel(); } catch { /* 取消失败不影响报错 */ }
      throw new Error('模型推流卡住了（3 分钟没新内容），稍后再试');
    }
    const { done, value } = await reader.read();
    if (done) break;
    lastChunk = Date.now();
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') { finishReason = finishReason || 'done'; continue; }
      try {
        const j = JSON.parse(payload);
        const d = j?.choices?.[0];
        const piece = d?.delta?.content ?? '';
        if (piece) html += piece;
        if (d?.finish_reason) finishReason = d.finish_reason;
      } catch { /* 半行 JSON，等下一段 */ }
    }
  }
  html = html.trim();
  if (html === '') throw new Error('模型没写出代码（思考太长把预算花光了），换个简单点的描述再试');
  if (finishReason === 'length') throw new Error('内容太长被截断了，把画面说简单点再试');
  // 容错：剥掉 markdown 围栏
  const fence = html.match(/```(?:html|HTML)?\s*([\s\S]*?)```/);
  if (fence) html = fence[1].trim();
  if (!/<(canvas|script|svg)/i.test(html)) throw new Error('模型输出的不是可渲染的 HTML');
  return html;
}

const HOOK = `
(() => {
  window.__vt = 0;
  window.__cbs = [];
  window.requestAnimationFrame = (cb) => { window.__cbs.push(cb); return 1; };
  window.__step = (t) => {
    window.__vt = t;
    const cbs = window.__cbs; window.__cbs = [];
    for (const cb of cbs) { try { cb(t); } catch (e) {} }
  };
})();
`;

async function captureFrames(chrome, html, { width, height, fps, secs, dir }) {
  const total = fps * secs;
  const port = 19333 + Math.floor(Math.random() * 500);
  const proc = spawn(chrome, [
    '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${port}`, `--window-size=${width},${height}`,
    '--allow-file-access-from-files', 'about:blank',
  ], { stdio: 'ignore' });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    let wsUrl = '';
    for (let i = 0; i < 75 && !wsUrl; i++) {
      try {
        const j = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
        wsUrl = j.webSocketDebuggerUrl || '';
      } catch { await sleep(200); }
    }
    if (!wsUrl) throw new Error('chromium 起不来');
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    });
    await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
    const call = (method, params = {}, sessionId) => {
      const id = ++seq;
      ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      return new Promise((resolve, reject) => {
        pending.set(id, (m) => (m.error ? reject(new Error(method + ': ' + m.error.message)) : resolve(m.result)));
        setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(method + ' 超时')); } }, 45000);
      });
    };
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const S = (m, p) => call(m, p, sessionId);
    await S('Page.enable');
    await S('Runtime.enable');
    await S('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await S('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'scene.html'), html);
    await S('Page.navigate', { url: 'file://' + path.join(dir, 'scene.html') });
    // 轮询就绪（document.readyState complete 且注入钩子已生效），比固定 sleep 1s 快且稳
    let ready = false;
    for (let i = 0; i < 30; i++) {
      const r = await S('Runtime.evaluate', { expression: 'document.readyState === "complete" && typeof window.__step === "function"', returnByValue: true });
      if (r?.result?.value === true) { ready = true; break; }
      await sleep(100);
    }
    if (!ready) throw new Error('页面接管失败（动画脚本不兼容）');
    for (let f = 0; f < total; f++) {
      const tMs = Math.round((f / fps) * 1000);
      await S('Runtime.evaluate', { expression: `window.__step(${tMs})`, returnByValue: true });
      const shot = await S('Page.captureScreenshot', { format: 'jpeg', quality: 90 });
      await writeFile(path.join(dir, `f_${String(f).padStart(5, '0')}.jpg`), Buffer.from(shot.data, 'base64'));
    }
    try { ws.close(); } catch { /* 关闭失败不影响结果 */ }
  } finally {
    try { proc.kill('SIGKILL'); } catch { /* 进程已退出 */ }
  }
  return total;
}

async function encodeVideo(dir, outFile, fps) {
  await new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, [
      '-y', '-framerate', String(fps), '-i', path.join(dir, 'f_%05d.jpg'),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20',
      '-movflags', '+faststart', outFile,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-800); });
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ffmpeg 失败: ' + err))));
  });
}

/** 主入口：描述 → mp4 文件路径（落 stickersDir），返回文件名 */
export async function renderVideo({ prompt, secs = 5, width = 800, height = 600, fps = 30, stickersDir, apiKey, model, endpoint }) {
  const chrome = findChrome();
  if (!chrome) throw new Error('本机找不到 chromium（Playwright headless shell）');
  const html = await generateVideoHtml(prompt, secs, apiKey, model || VIDEO_MODEL, endpoint || VIDEO_ENDPOINT);
  const tmp = path.join(process.env.FISH_VIDEO_TMP || tmpdir(), 'fish-vid-' + Date.now());
  try {
    await captureFrames(chrome, html, { width, height, fps, secs, dir: tmp });
    const file = `vid-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mp4`;
    await mkdir(stickersDir, { recursive: true });
    const out = path.join(stickersDir, file);
    await encodeVideo(tmp, out, fps);
    return file;
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
