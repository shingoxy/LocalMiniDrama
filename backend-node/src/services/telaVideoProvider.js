const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { execFile, spawn } = require('child_process');
const comfy = require('./comfyClient');

const DEFAULT_TELA_LORA = 'minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy_resized_avg_rank_21_bf16.safetensors';
const DEFAULT_TELA_CHECKPOINT = 'minimax_h3_fl2va_pruned_int8_convrot.safetensors';
const DEFAULT_TELA_TEXT_ENCODER = 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors';

// 记录当前运行中的 tela 子进程，支持按 video_generation id 取消
const activeProcesses = new Map();

/**
 * 按 H3 17k+5 帧网格与 24fps 计算合法输出帧数
 */
function h3Frames(duration) {
  const raw = Math.max(5, Math.round(Number(duration) * 24));
  // 避免 JS 对负数取模导致结果小于目标网格
  return raw + (((5 - (raw % 17)) % 17) + 17) % 17;
}

/**
 * 计算 Tela H3 目标分辨率（32 的倍数，默认约 1MP 且长边不超过 1344）
 */
function resolveSize(imgW, imgH, explicitW, explicitH) {
  if (explicitW != null || explicitH != null) {
    const width = Number(explicitW);
    const height = Number(explicitH);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 32 || height < 32 || width % 32 || height % 32) {
      throw new Error('H3 宽高必须为不小于 32 且为 32 倍数的整数');
    }
    return { width, height };
  }
  const w0 = Number(imgW);
  const h0 = Number(imgH);
  if (!Number.isFinite(w0) || !Number.isFinite(h0) || w0 <= 0 || h0 <= 0) {
    throw new Error('无法读取首帧尺寸以计算 H3 输出分辨率');
  }
  const scale = Math.sqrt(1048576 / (w0 * h0));
  let width = w0 * scale;
  let height = h0 * scale;
  const longSide = Math.max(width, height);
  if (longSide > 1344) {
    const cap = 1344 / longSide;
    width *= cap;
    height *= cap;
  }
  width = Math.min(1344, Math.max(256, Math.round(width / 32) * 32));
  height = Math.min(1344, Math.max(256, Math.round(height / 32) * 32));
  return { width, height };
}

function normalizeName(name) {
  return String(name || '').trim().replace(/\\/g, '/');
}

function normalizeLoras(loras) {
  if (!Array.isArray(loras)) return [];
  return loras
    .filter(l => l && l.enabled !== false && String(l.name || '').trim())
    .map(l => ({
      name: String(l.name).trim(),
      strength: Number.isFinite(Number(l.strength)) ? Number(l.strength) : 1,
      mode: ['auto', 'branch', 'fold', 'ref'].includes(l.mode) ? l.mode : 'branch',
    }));
}

/**
 * 校验 Tela 可执行文件配置，仅允许命令名 tela/tela.exe 或以其结尾的绝对路径，防止注入任意命令
 */
function validateTelaBin(rawBin) {
  const bin = String(rawBin == null || rawBin === '' ? 'tela' : rawBin).trim();
  if (!bin) return 'tela';
  if (/[\0\r\n"'`|&;<>]/.test(bin)) {
    throw new Error('Tela 可执行文件路径无效');
  }
  const hasSep = /[\\/]/.test(bin);
  if (!hasSep) {
    if (!/^tela(\.exe)?$/i.test(bin)) {
      throw new Error('Tela 可执行文件仅允许 tela 或 tela.exe');
    }
    return bin;
  }
  if (!path.isAbsolute(bin) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(bin) || !/^tela(\.exe)?$/i.test(path.basename(bin))) {
    throw new Error('Tela 可执行文件路径必须是名为 tela 或 tela.exe 的绝对路径');
  }
  return bin;
}

/**
 * 可取消的延时：收到 AbortSignal 后立即解除定时器并抛取消错误
 */
function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error('Local generation cancelled'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Local generation cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 调用 `tela doctor --json` 检查本机环境与可用模型/LoRA
 */
function doctor(telaCfg = {}) {
  const bin = validateTelaBin(telaCfg?.bin);
  return new Promise((resolve, reject) => {
    execFile(bin, ['doctor', '--json'], { windowsHide: true, timeout: 15000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || err.message || '').trim().slice(0, 400);
        return reject(new Error('Tela 未安装或不可执行: ' + (detail || bin)));
      }
      let data;
      try {
        data = JSON.parse(String(stdout || '').trim());
      } catch {
        return reject(new Error('Tela doctor 返回了无效 JSON'));
      }
      const allCheckpoints = Array.isArray(data.models?.checkpoints) ? data.models.checkpoints : [];
      resolve({
        ok: !!data.ok,
        version: data.version || null,
        gpu: data.gpu || null,
        checkpoints: allCheckpoints.filter(c => !c.upscaler && c.family === 'h3').map(c => c.name),
        all_checkpoints: allCheckpoints,
        loras: Array.isArray(data.models?.loras) ? data.models.loras : [],
        text_encoders: Array.isArray(data.models?.text_encoders) ? data.models.text_encoders : [],
        vaes: Array.isArray(data.models?.vaes) ? data.models.vaes : [],
        media: data.media || null,
      });
    });
  });
}

function hasAsset(name, list) {
  const target = normalizeName(name);
  if (!target) return false;
  if (list.some(item => normalizeName(item) === target)) return true;
  if (path.isAbsolute(name) && fs.existsSync(name)) return true;
  return false;
}

/**
 * 校验 Tela 可执行环境、所选底模及所有启用的 LoRA 是否可用
 */
async function checkAvailable(telaCfg = {}) {
  const info = await doctor(telaCfg);
  if (!info.ok || info.gpu?.ok === false) {
    throw new Error('Tela 环境检查未通过，请确认 GPU、驱动与 FFmpeg 正常');
  }
  const checkpoint = String(telaCfg?.checkpoint || DEFAULT_TELA_CHECKPOINT).trim();
  const ckptNames = info.all_checkpoints.map(c => c.name);
  if (!hasAsset(checkpoint, ckptNames)) {
    throw new Error(`Tela 缺少视频底模: ${checkpoint}`);
  }
  for (const lora of normalizeLoras(telaCfg?.loras)) {
    if (!hasAsset(lora.name, info.loras)) {
      throw new Error(`Tela 缺少 LoRA: ${lora.name}`);
    }
  }
  return info;
}

/**
 * 启动 Tela 前协调 12GB 显存：若 ComfyUI 在线，则等待队列空闲并请求 /free 卸载模型
 */
async function freeComfyUiMemory(comfyUrl, options = {}) {
  if (!comfyUrl) return { skipped: true, reason: 'no_url' };
  const pollMs = options.poll_interval_ms || 2000;
  const deadline = Date.now() + (options.timeout_minutes || 120) * 60000;
  let queue;
  try {
    queue = await comfy.request(comfyUrl, '/queue', null, {}, 3000);
  } catch {
    return { skipped: true, reason: 'offline' };
  }
  while ((queue.queue_running?.length || 0) > 0 || (queue.queue_pending?.length || 0) > 0) {
    if (options.signal?.aborted || options.isCancelled?.()) throw new Error('Local generation cancelled');
    if (Date.now() > deadline) throw new Error('等待 ComfyUI 队列空闲超时');
    options.onWait?.({
      running: queue.queue_running?.length || 0,
      pending: queue.queue_pending?.length || 0,
    });
    await sleepAbortable(pollMs, options.signal);
    if (options.signal?.aborted || options.isCancelled?.()) throw new Error('Local generation cancelled');
    try {
      queue = await comfy.request(comfyUrl, '/queue', null, {}, 3000);
    } catch {
      return { skipped: true, reason: 'offline' };
    }
  }
  try {
    await comfy.request(comfyUrl, '/free', { unload_models: true, free_memory: true }, {}, 5000);
  } catch {
    // 忽略旧版或受限环境的 /free 失败，继续执行 Tela
  }
  return { freed: true };
}

/**
 * 拼装 `tela render` 命令行参数；无启用 LoRA 时显式传 `--lora none` 防止回退默认 preset
 */
function buildArgs(input, telaCfg = {}) {
  const duration = Number(input.duration);
  if (!(duration >= 4 && duration <= 15)) {
    throw new Error('H3 时长必须为 4–15 秒');
  }
  if (!input.first_frame) throw new Error('Tela H3 需要首帧图像');
  if (!input.prompt_file) throw new Error('Tela H3 缺少提示词文件');
  if (!input.output_file) throw new Error('Tela H3 缺少输出路径');
  const width = Number(input.width);
  const height = Number(input.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 32 || height < 32 || width % 32 || height % 32) {
    throw new Error('H3 宽高必须为不小于 32 且为 32 倍数的整数');
  }

  const args = [
    'render',
    '--checkpoint', String(telaCfg.checkpoint || DEFAULT_TELA_CHECKPOINT).trim(),
  ];
  if (telaCfg.text_encoder) {
    args.push('--text-encoder', String(telaCfg.text_encoder).trim());
  }
  args.push(
    '--quant', 'dit=' + (telaCfg.quant_dit || 'int8'),
    '--quant', 'text=' + (telaCfg.quant_text || 'nvfp4a8'),
    '--quant', 'vae-video-dec=' + (telaCfg.quant_vae_video_dec || 'int8:bf16'),
    '--quant', 'attn-dense=' + (telaCfg.quant_attn_dense || 'f16'),
    '--spark', telaCfg.spark === false ? 'off' : 'on',
    '--sampler', String(telaCfg.sampler || 'euler'),
    '--steps', String(telaCfg.steps ?? 4),
    '--cfg', String(telaCfg.cfg ?? 1),
  );
  if (telaCfg.shift) {
    args.push('--shift', String(telaCfg.shift).trim());
  }
  args.push('--audio', String(telaCfg.audio || 'generate'));

  const activeLoras = normalizeLoras(input.loras !== undefined ? input.loras : telaCfg.loras);
  if (activeLoras.length === 0) {
    args.push('--lora', 'none');
  } else {
    for (const lora of activeLoras) {
      const spec = lora.mode && lora.mode !== 'auto'
        ? `${lora.name}:${lora.strength}:${lora.mode}`
        : `${lora.name}:${lora.strength}`;
      args.push('--lora', spec);
    }
  }

  args.push('--first-frame', String(input.first_frame));
  if (input.last_frame) {
    args.push('--last-frame', String(input.last_frame));
  }
  args.push(
    '--size', `${width}x${height}`,
    '--frames', String(h3Frames(duration)),
    '--seed', String(input.seed ?? Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)),
    '--vram-budget', String(telaCfg.vram_budget || '8gb'),
    '--cuda-graph', String(telaCfg.cuda_graph || 'off'),
    '--preview', 'off',
    '--prompt', '@' + String(input.prompt_file),
    '-o', String(input.output_file),
  );
  return args;
}

function killChild(child) {
  if (!child || child.killed || child.exitCode != null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      return;
    } catch {
      // 回退到 Node kill
    }
  }
  try { child.kill('SIGTERM'); } catch {}
}

function cancelProcess(jobId) {
  const entry = activeProcesses.get(String(jobId));
  if (!entry) return false;
  entry.cancelled = true;
  killChild(entry.child);
  return true;
}

function parseProgressLine(line, state) {
  const stepMatch = /step\s+(\d+)\s*\/\s*(\d+)/i.exec(line);
  if (stepMatch) {
    const value = Number(stepMatch[1]);
    const max = Number(stepMatch[2]);
    if (max > 0 && value <= max) return { value, max, line };
  }
  const totalMatch = /total=([\d.]+)s/i.exec(line);
  if (totalMatch) {
    state.elapsedSeconds = Number(totalMatch[1]);
    return null;
  }
  const renderMatch = /render\s*·.*·\s*([\d.]+)\s*s\s*\(/i.exec(line);
  if (renderMatch && state.elapsedSeconds == null) {
    state.elapsedSeconds = Number(renderMatch[1]);
  }
  return null;
}

/**
 * 启动 `tela render` 生成 MP4，支持进度回调、超时与子进程取消
 */
async function render(input, telaCfg = {}, options = {}) {
  const destination = String(input.output_file || '');
  if (!destination) throw new Error('Tela H3 缺少输出路径');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const partFile = destination + '.part.mp4';
  const promptFile = path.join(os.tmpdir(), `lmd-tela-prompt-${randomUUID()}.txt`);
  fs.writeFileSync(promptFile, String(input.prompt || ''), 'utf8');

  const args = buildArgs({ ...input, prompt_file: promptFile, output_file: partFile }, telaCfg);
  const bin = validateTelaBin(telaCfg?.bin);
  const key = options.jobId != null ? String(options.jobId) : randomUUID();
  const state = { elapsedSeconds: null, tail: [], timedOut: false, cancelled: false };

  let timer = null;
  let child;
  const startedAt = Date.now();
  try {
    if (options.signal?.aborted) throw new Error('Local generation cancelled');
    await new Promise((resolve, reject) => {
      child = spawn(bin, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TELA_OVERWRITE: '1' },
      });
      const entry = { child, cancelled: false };
      activeProcesses.set(key, entry);
      const onAbort = () => {
        entry.cancelled = true;
        killChild(child);
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const handleChunk = chunk => {
        const text = chunk.toString('utf8');
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          state.tail.push(line);
          if (state.tail.length > 30) state.tail.shift();
          const progress = parseProgressLine(line, state);
          if (progress) options.onProgress?.(progress);
        }
      };
      child.stdout.on('data', handleChunk);
      child.stderr.on('data', handleChunk);

      timer = setTimeout(() => {
        state.timedOut = true;
        killChild(child);
      }, (options.timeout_minutes || 120) * 60000);

      child.on('error', err => {
        options.signal?.removeEventListener('abort', onAbort);
        activeProcesses.delete(key);
        reject(new Error('Tela 启动失败: ' + err.message));
      });
      child.on('close', code => {
        options.signal?.removeEventListener('abort', onAbort);
        state.cancelled = entry.cancelled || !!options.signal?.aborted;
        activeProcesses.delete(key);
        if (state.cancelled) return reject(new Error('Local generation cancelled'));
        if (state.timedOut) return reject(new Error('Tela 生成超时'));
        if (code !== 0) {
          const detail = state.tail.slice(-6).join(' | ').slice(0, 600);
          return reject(new Error(`Tela 退出码 ${code}` + (detail ? ': ' + detail : '')));
        }
        resolve();
      });
    });

    if (!fs.existsSync(partFile)) {
      throw new Error('Tela 未生成输出文件');
    }
    const stat = fs.statSync(partFile);
    if (stat.size < 16) {
      throw new Error('Tela 输出 MP4 文件过小');
    }
    const fd = fs.openSync(partFile, 'r');
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
    if (!head.includes(Buffer.from('ftyp'))) {
      throw new Error('Tela 输出不是有效的 MP4 文件');
    }
    fs.renameSync(partFile, destination);
    return {
      destination,
      generation_elapsed_seconds: state.elapsedSeconds ?? (Date.now() - startedAt) / 1000,
    };
  } catch (err) {
    if (fs.existsSync(partFile)) {
      try { fs.unlinkSync(partFile); } catch {}
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (fs.existsSync(promptFile)) {
      try { fs.unlinkSync(promptFile); } catch {}
    }
  }
}

module.exports = {
  DEFAULT_TELA_LORA,
  DEFAULT_TELA_CHECKPOINT,
  DEFAULT_TELA_TEXT_ENCODER,
  validateTelaBin,
  h3Frames,
  resolveSize,
  normalizeLoras,
  doctor,
  checkAvailable,
  freeComfyUiMemory,
  buildArgs,
  render,
  cancelProcess,
};
