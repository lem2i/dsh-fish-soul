import { defineTool } from '@deepseek-ai/dsh-tools';
import { mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { homedir } from 'node:os';
import { renderVideo } from './video.js';

export const name = 'fish-image-tool';
export const inject = ['tools'];

// 无内置默认：模型 / 接口由鱼配置 tools.imageGen / tools.videoGen 或环境变量提供。
const MODEL = process.env.FISH_IMAGE_MODEL || '';
const ENDPOINT = process.env.FISH_IMAGE_ENDPOINT || '';
const execFileP = promisify(execFile);

// 尺寸别名（API 规则：512~4096、32 的倍数、宽高比 ≤ 3:1）；也可直接给 "宽x高"
const SIZE_ALIAS = {
  '方图': '1024x1024', '方形': '1024x1024', '1:1': '1024x1024',
  '横版': '1344x768', '横图': '1344x768', '16:9': '1344x768',
  '竖版': '768x1344', '竖图': '768x1344', '9:16': '768x1344',
};
function parseSize(raw) {
  if (!raw) return '1024x1024';
  const s = String(raw).trim().toLowerCase().replace('×', 'x').replace('*', 'x').replace('：', ':');
  const alias = SIZE_ALIAS[raw] || SIZE_ALIAS[s];
  const v = alias || s;
  const m = v.match(/^(\d{3,4})x(\d{3,4})$/);
  if (!m) throw new Error('尺寸格式不对：用 横版/竖版/方图，或 宽x高（512~4096、32 的倍数）');
  const w = Number(m[1]), h = Number(m[2]);
  if (w < 512 || w > 4096 || h < 512 || h > 4096) throw new Error('宽高要在 512~4096 之间');
  if (w % 32 !== 0 || h % 32 !== 0) throw new Error('宽高必须是 32 的倍数');
  const r = Math.max(w, h) / Math.min(w, h);
  if (r > 3) throw new Error('宽高比不能超过 3:1');
  return `${w}x${h}`;
}
// 去水印主方案：预留水印区再裁剪（见 padCropPlan / cropPng）；delogo 仅作超限尺寸的兜底。
// 兜底 delogo 按短边锚定右下角（旧比例公式横竖图会糊掉大片背景）。
async function delogo(pngPath) {
  const probe = await execFileP('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', pngPath]);
  const [w, h] = probe.stdout.trim().split(',').map(Number);
  if (!w || !h) return;
  const short = Math.min(w, h);
  const inset = Math.max(4, Math.round(0.006 * short));
  let bw = Math.round(0.22 * short), bh = Math.round(0.11 * short);
  let x = w - inset - bw, y = h - inset - bh;
  if (x < 2) { x = 2; bw = Math.min(bw, w - 4); }
  if (y < 2) { y = 2; bh = Math.min(bh, h - 4); }
  if (x + bw > w - 2) bw = w - 2 - x;
  if (y + bh > h - 2) bh = h - 2 - y;
  if (bw < 8 || bh < 8) return;
  await execFileP('ffmpeg', ['-y', '-v', 'error', '-i', pngPath, '-vf', `delogo=x=${x}:y=${y}:w=${bw}:h=${bh}`, pngPath + '.clean.png']);
  await execFileP('mv', [pngPath + '.clean.png', pngPath]);
}

/**
 * 预留水印区再裁剪：水印固定贴右下角、随短边缩放（实测占短边约 21%：水印宽 + 右边距）。
 * 生成时左右各加 pad（pad = 短边 28% 向上取整到 32 的倍数），画面居中；
 * 下载后居中裁掉左右各 pad，右下角水印正好落在右侧被裁掉的 pad 里。
 * 返回 null = 加 pad 会超出 API 限制（>4096 或宽高比 >3:1），回退 delogo。
 */
function padCropPlan(w, h) {
  // 水印尺寸随「加 pad 之后的短边」缩放：竖图（w<h）左右加宽后短边会变大，
  // 所以 pad 要迭代到 >= 0.28 × 新短边（实测水印+边距占短边 ~21%，留 ~7% 余量）。
  let pad = Math.ceil((0.28 * Math.min(w, h)) / 32) * 32;
  for (let i = 0; i < 8; i++) {
    const shortAfter = Math.min(w + pad * 2, h);
    const need = Math.ceil((0.28 * shortAfter) / 32) * 32;
    if (need <= pad) break;
    pad = need;
  }
  const rw = w + pad * 2;
  if (rw > 4096 || h > 4096) return null;
  if (Math.max(rw, h) / Math.min(rw, h) > 3) return null;
  return { requestSize: rw + 'x' + h, cropX: pad };
}
async function cropPng(pngPath, w, h, x) {
  await execFileP('ffmpeg', ['-y', '-v', 'error', '-i', pngPath, '-vf', 'crop=' + w + ':' + h + ':' + x + ':0', '-frames:v', '1', pngPath + '.crop.png']);
  await execFileP('mv', [pngPath + '.crop.png', pngPath]);
}

async function omniKey() {
  const explicit = String(process.env.FISH_IMAGE_API_KEY ?? '').trim();
  if (explicit !== '') return explicit;
  const file = process.env.FISH_IMAGE_CREDENTIALS || path.join(dshHome(), '.credentials.yaml');
  let txt = '';
  try { txt = await readFile(file, 'utf8'); } catch { throw new Error('未配置生图 API Key'); }
  const m = txt.match(/API_PROXY_API_KEY:\s*['"]?([^\s'"\r\n]+)/);
  if (!m) throw new Error('未配置生图 API Key');
  return m[1];
}

function dshHome() {
  const configured = process.env.DSH_HOME;
  if (configured === undefined || configured.trim() === '') return path.join(homedir(), '.dsh');
  const resolved = path.resolve(configured);
  return path.basename(resolved) === 'fish-soul' ? path.dirname(resolved) : resolved;
}

function stickersDir(workspacePath) {
  const base = process.env.FISH_IMAGE_DIR
    || (workspacePath ? path.resolve(workspacePath) : path.join(dshHome(), 'fish-soul', 'workspace'));
  return path.join(base, '_stickers');
}

/** 生图模型设置：优先读鱼配置 tools.imageGen（设置页可改），读不到就用默认常量。 */
async function imageSettings() {
  let g = {};
  try {
    const text = await readFile(path.join(dshHome(), 'fish-soul-config.json'), 'utf8');
    const cfg = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (cfg && typeof cfg === 'object' && cfg.tools && typeof cfg.tools.imageGen === 'object') g = cfg.tools.imageGen;
  } catch { /* 配置不存在/读不懂就用默认 */ }
  const model = typeof g.model === 'string' && g.model.trim() !== '' ? g.model.trim() : MODEL;
  const endpoint = typeof g.endpoint === 'string' && g.endpoint.trim() !== '' ? g.endpoint.trim() : ENDPOINT;
  const apiKey = typeof g.apiKey === 'string' ? g.apiKey.trim() : '';
  return { model, endpoint, apiKey };
}
/** 生视频模型设置：优先读鱼配置 tools.videoGen（设置页可改），读不到就用默认常量。 */
async function videoSettings() {
  let g = {};
  try {
    const text = await readFile(path.join(dshHome(), 'fish-soul-config.json'), 'utf8');
    const cfg = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (cfg && typeof cfg === 'object' && cfg.tools && typeof cfg.tools.videoGen === 'object') g = cfg.tools.videoGen;
  } catch { /* 配置不存在/读不懂就用默认 */ }
  const model = typeof g.model === 'string' && g.model.trim() !== '' ? g.model.trim() : '';
  const endpoint = typeof g.endpoint === 'string' && g.endpoint.trim() !== '' ? g.endpoint.trim() : '';
  const apiKey = typeof g.apiKey === 'string' ? g.apiKey.trim() : '';
  return { model, endpoint, apiKey };
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'generate_image',
    description: '文生图：根据描述生成一张图片（默认方图 1024×1024，自动去右下角水印），保存到鱼的工作区 _stickers，随后用 ![图](_stickers/文件名) 发给对方。用户明确要求“画一张/生成图片/发张图”时才调用。',
    parameters: {
      prompt: { type: 'string', required: true, description: '图片内容描述，尽量具体（主体、风格、背景、色调）' },
      size: { type: 'string', description: '可选尺寸：横版/竖版/方图，或 宽x高（512~4096、32 的倍数、比例 ≤3:1）。不填默认方图 1024x1024。' }
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }]
    },
    async execute(args) {
      const prompt = String(args?.prompt ?? '').trim();
      if (prompt === '') return '要说画什么才行。';
      if (prompt.length > 800) return '描述太长了，压到 800 字以内。';
      let size;
      try { size = parseSize(args?.size); } catch (e) { return String(e.message); }
      const [targetW, targetH] = size.split('x').map(Number);
      const plan = padCropPlan(targetW, targetH);
      try {
        const settings = await imageSettings();
        if (settings.model === '' || settings.endpoint === '') throw new Error('未配置生图模型或接口');
        const key = settings.apiKey || await omniKey();
        const res = await fetch(settings.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: JSON.stringify({ model: settings.model, prompt, n: 1, size: plan ? plan.requestSize : size, response_format: 'url' }),
          signal: AbortSignal.timeout(240000)
        });
        const data = await res.json();
        const url = data?.data?.[0]?.url;
        if (!url) throw new Error(data?.error?.message || '没拿到图片 URL');
        const img = await fetch(url, { signal: AbortSignal.timeout(120000) });
        if (!img.ok) throw new Error(`下载图片失败 HTTP ${img.status}`);
        const buf = Buffer.from(await img.arrayBuffer());
        if (buf.length < 1024 || buf.length > 25 * 1024 * 1024) throw new Error('图片大小异常');
        const dir = stickersDir(args?.workspacePath);
        await mkdir(dir, { recursive: true });
        const file = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`;
        const dest = path.join(dir, file);
        await writeFile(dest, buf);
        if (plan) {
          try { await cropPng(dest, targetW, targetH, plan.cropX); }
          catch (e) { try { await delogo(dest); } catch { /* 去水印失败不挡发图，原图照发 */ } }
        } else {
          try { await delogo(dest); } catch (e) { /* 去水印失败不挡发图，原图照发 */ }
        }
        return `图片已生成并保存到工作区：![图](_stickers/${file})\n请在回复里带上这张图。`;
      } catch (e) {
        return `生图失败：${String(e instanceof Error ? e.message : e)}。用文字解释一下，不要假装发图。`;
      }
    }
  })), 'fish-image-tool: generate_image');

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'generate_video',
    description: '文生视频：根据描述生成一段 5 秒小动画视频（先写 HTML 动画再渲染成 mp4），保存到工作区 _stickers，随后用 ![视频](_stickers/文件名) 发给对方。用户明确要求“拍个视频/做个动画/生成视频”时才调用。整个过程约 3~8 分钟，期间不用催。',
    parameters: {
      prompt: { type: 'string', required: true, description: '视频内容描述，尽量具体（主体、动作、场景、色调），越简单越稳' },
      secs: { type: 'number', description: '时长秒数，3~8，默认 5' }
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }]
    },
    async execute(args) {
      const prompt = String(args?.prompt ?? '').trim();
      if (prompt === '') return '要说做什么动画才行。';
      if (prompt.length > 600) return '描述太长了，压到 600 字以内。';
      const secs = Math.max(3, Math.min(8, Math.round(Number(args?.secs) || 5)));
      try {
        const vs = await videoSettings();
        if (vs.model === '' || vs.endpoint === '') throw new Error('未配置生视频模型或接口');
        const key = vs.apiKey !== '' ? vs.apiKey : await omniKey();
        const dir = stickersDir(args?.workspacePath);
        const file = await renderVideo({ prompt, secs, stickersDir: dir, apiKey: key, model: vs.model, endpoint: vs.endpoint });
        const st = await stat(path.join(dir, file)).catch(() => null);
        if (!st || st.size < 10 * 1024) throw new Error('视频文件没生成好');
        return `视频已生成并保存到工作区：![视频](_stickers/${file})\n请在回复里带上这个视频（就这样写，别改成图片语法以外的形式）。`;
      } catch (e) {
        return `做视频失败：${String(e instanceof Error ? e.message : e)}。用文字解释一下，不要假装发了视频。`;
      }
    }
  })), 'fish-image-tool: generate_video');
}
