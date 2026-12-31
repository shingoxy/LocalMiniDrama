const path = require('path');
const fs = require('fs');
const { getFfmpegPath, getFfprobePath, hasLocalFfmpeg } = require('../utils/ffmpegPath');
const storageLayout = require('./storageLayout');
const {
  resolveContainedStorageFile: resolveContainedStorageFileGuard,
  safeDecodeStaticRel,
} = require('../utils/storagePathGuard');
const {
  isDisallowedHostnameLiteral,
  fetchSafeRemoteUrl,
} = require('../utils/remoteUrlGuard');

function list(db, query) {
  let sql = 'FROM video_merges WHERE deleted_at IS NULL';
  const params = [];
  if (query.episode_id) {
    sql += ' AND episode_id = ?';
    params.push(query.episode_id);
  }
  if (query.drama_id) {
    sql += ' AND drama_id = ?';
    params.push(query.drama_id);
  }
  const rows = db.prepare('SELECT * ' + sql + ' ORDER BY created_at DESC').all(...params);
  return rows.map(rowToItem);
}

function rowToItem(r) {
  return {
    id: r.id,
    episode_id: r.episode_id,
    drama_id: r.drama_id,
    title: r.title,
    provider: r.provider,
    status: r.status,
    merged_url: r.merged_url,
    duration: r.duration ?? undefined,
    task_id: r.task_id,
    error_msg: r.error_msg ?? undefined,
    created_at: r.created_at,
    completed_at: r.completed_at,
  };
}

function getById(db, id) {
  const r = db.prepare('SELECT * FROM video_merges WHERE id = ? AND deleted_at IS NULL').get(Number(id));
  return r ? rowToItem(r) : null;
}

function create(db, log, req) {
  const now = new Date().toISOString();
  const taskService = require('./taskService');
  const task = taskService.createTask(db, log, 'video_merge', String(req.episode_id || ''));
  const mergeOptionsJson = (() => {
    const o = req.merge_options;
    if (o && typeof o === 'object') return JSON.stringify(o);
    return '{}';
  })();
  const info = db.prepare(
    `INSERT INTO video_merges (episode_id, drama_id, title, provider, model, status, scenes, merge_options, task_id, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
  ).run(
    Number(req.episode_id) || 0,
    Number(req.drama_id) || 0,
    req.title ?? null,
    req.provider || 'ffmpeg',
    req.model ?? null,
    req.scenes ? JSON.stringify(req.scenes) : '[]',
    mergeOptionsJson,
    task.id,
    now
  );
  return { merge_id: info.lastInsertRowid, task_id: task.id, ...getById(db, info.lastInsertRowid) };
}

function deleteById(db, log, id) {
  const now = new Date().toISOString();
  const result = db.prepare('UPDATE video_merges SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(now, Number(id));
  return result.changes > 0;
}

/** 获取 storage 根目录（绝对路径） */
function getStorageRoot() {
  const loadConfig = require('../config').loadConfig;
  const cfg = loadConfig();
  const p = cfg.storage?.local_path || './data/storage';
  return path.isAbsolute(p) ? p : path.join(process.cwd(), p);
}

/** 校验目标文件严格位于 storageRoot 目录内，并防御符号链接与 .. 路径穿越 */
function resolveContainedStorageFile(storageRoot, candidate, isAbsoluteCandidate = false) {
  return resolveContainedStorageFileGuard(storageRoot, candidate, {
    allowAbsolute: isAbsoluteCandidate,
    requireFile: true,
  });
}

/** 拦截本机回环、链路本地、内网地址及云元数据主机，降低远程视频下载 SSRF 风险 */
function isDisallowedRemoteHost(hostname) {
  return isDisallowedHostnameLiteral(hostname);
}

/** 将 video_url 解析为受限于 storageRoot 的本地文件路径，或校验后下载合法远程 HTTP(S) 视频 */
async function resolveVideoToLocalPath(videoUrl, baseUrl, storageRoot, tempDir, index, log) {
  if (!videoUrl || typeof videoUrl !== 'string') return null;
  const u = videoUrl.trim();
  const isHttp = /^https?:\/\//i.test(u);

  // 1) URL 以 baseUrl 开头，或本机 /static/ URL -> 仅允许映射到 storageRoot 内文件
  const cleanBase = baseUrl ? String(baseUrl).replace(/\/$/, '') : '';
  if (cleanBase && (u === cleanBase || u.startsWith(cleanBase + '/'))) {
    const rawRel = u.slice(cleanBase.length).replace(/^\//, '');
    const rel = safeDecodeStaticRel(rawRel);
    const localPath = rel ? resolveContainedStorageFile(storageRoot, rel.replace(/\//g, path.sep), false) : null;
    if (localPath) {
      log.info('Video merge: using local static file', { index, path: localPath });
      return localPath;
    }
    log.warn('Video merge: rejected or missing baseUrl local file', { index, url: u });
    return null;
  }
  if (isHttp) {
    let parsedUrl;
    try {
      parsedUrl = new URL(u);
    } catch (_) {
      log.warn('Video merge: invalid remote URL', { index, url: u });
      return null;
    }
    const hostNorm = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (['127.0.0.1', 'localhost', '::1'].includes(hostNorm) && parsedUrl.pathname.startsWith('/static/')) {
      const rel = safeDecodeStaticRel(parsedUrl.pathname.slice('/static/'.length));
      const localPath = rel ? resolveContainedStorageFile(storageRoot, rel.replace(/\//g, path.sep), false) : null;
      if (localPath) {
        log.info('Video merge: using localhost static file', { index, path: localPath });
        return localPath;
      }
      log.warn('Video merge: rejected or missing localhost static file', { index, url: u });
      return null;
    }
    // 3) 远程 HTTP(S) URL：拒绝凭据与内网/回环主机，限制超时与最大体积
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;
    if (parsedUrl.username || parsedUrl.password || isDisallowedRemoteHost(parsedUrl.hostname)) {
      log.warn('Video merge: rejected disallowed remote URL', { index, url: u });
      return null;
    }
    const ext = parsedUrl.pathname.toLowerCase().endsWith('.webm') ? '.webm' : '.mp4';
    const destPath = path.join(tempDir, `dl_${Date.now()}_${index}${ext}`);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 60000);
    try {
      const res = await fetchSafeRemoteUrl(
        parsedUrl.toString(),
        { method: 'GET', signal: ac.signal },
        { maxRedirects: 5, timeoutMs: 60000 }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
      if (ct && (ct.startsWith('text/html') || ct.includes('application/json'))) {
        throw new Error(`Unexpected content-type: ${ct}`);
      }
      const maxBytes = 500 * 1024 * 1024;
      const contentLen = Number(res.headers?.get?.('content-length') || 0);
      if (contentLen > maxBytes) throw new Error('Remote video exceeds 500MB limit');
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error('Remote video exceeds 500MB limit');
      fs.writeFileSync(destPath, buf);
      log.info('Video merge: downloaded to temp', { index, dest: destPath });
      return destPath;
    } catch (e) {
      log.warn('Video merge: download failed', { index, url: u, error: e.message });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // 2) 非 HTTP(S) 本地路径：一律限制在 storageRoot 内，不存在或越界直接返回 null
  let localPath = null;
  if (u.startsWith('/static/')) {
    const rel = safeDecodeStaticRel(u.slice('/static/'.length));
    localPath = rel ? resolveContainedStorageFile(storageRoot, rel.replace(/\//g, path.sep), false) : null;
  } else if (path.isAbsolute(u)) {
    localPath = resolveContainedStorageFile(storageRoot, u, true);
  } else {
    const rel = safeDecodeStaticRel(u);
    localPath = rel ? resolveContainedStorageFile(storageRoot, rel.replace(/\//g, path.sep), false) : null;
  }
  if (localPath) {
    log.info('Video merge: using contained local file', { index, path: localPath });
    return localPath;
  }
  log.warn('Video merge: rejected or missing local path', { index, path: u });
  return null;
}

/**
 * ffmpeg concat 参数构造：
 * - 默认 `-c copy` 流拷贝：快且无损，但要求各片段编码参数一致；
 * - transcode：重编码兜底。AI 分镜片段常出现编码/分辨率/采样率不一致，
 *   流拷贝 concat 会直接失败，整集退化成只有首段（issue #21 / #14）。
 */
function buildConcatArgs(listFile, outputPath, transcode = false) {
  if (!transcode) {
    return ['-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-y', outputPath];
  }
  return [
    '-f', 'concat', '-safe', '0', '-i', listFile,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '44100', '-ac', '2',
    '-movflags', '+faststart',
    '-y', outputPath,
  ];
}

function runFfmpegConcatOnce(listFile, outputPath, transcode, log) {
  const ffmpegBin = getFfmpegPath();
  const { spawnSync } = require('child_process');
  const result = spawnSync(ffmpegBin, buildConcatArgs(listFile, outputPath, transcode), {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) {
    log.warn('Video merge: ffmpeg spawn error', { error: result.error.message, transcode: !!transcode });
    return false;
  }
  if (result.status !== 0) {
    log.warn('Video merge: ffmpeg failed', {
      transcode: !!transcode,
      stderr: result.stderr?.slice(-500),
    });
    return false;
  }
  return true;
}

/** 使用 ffmpeg concat 合并多个视频文件：先流拷贝，失败再重编码兜底 */
function runFfmpegConcat(localPaths, outputPath, log) {
  const listFile = path.join(path.dirname(outputPath), `concat_list_${Date.now()}.txt`);
  try {
    const lines = localPaths.map((p) => {
      const normalized = p.replace(/\\/g, '/');
      return `file '${normalized.replace(/'/g, "'\\''")}'`;
    });
    fs.writeFileSync(listFile, lines.join('\n'), 'utf8');
    if (runFfmpegConcatOnce(listFile, outputPath, false, log)) return true;
    log.warn('Video merge: stream copy concat failed, retrying with re-encode', {
      clip_count: localPaths.length,
    });
    return runFfmpegConcatOnce(listFile, outputPath, true, log);
  } finally {
    try { if (fs.existsSync(listFile)) fs.unlinkSync(listFile); } catch (_) {}
  }
}

/**
 * 异步处理视频合成：优先使用 ffmpeg 真正合并多段视频；失败或无 ffmpeg 时用首段作为 merged_url。
 */
async function runVideoMerge(db, log, mergeId, baseUrl) {
  const r = db.prepare('SELECT * FROM video_merges WHERE id = ? AND deleted_at IS NULL').get(mergeId);
  if (!r || r.status === 'completed' || r.status === 'failed') return;
  const taskId = r.task_id;
  const episodeId = r.episode_id;
  let scenes = [];
  try {
    scenes = JSON.parse(r.scenes || '[]');
  } catch (_) {
    log.warn('video merge parse scenes failed', { merge_id: mergeId });
  }
  db.prepare('UPDATE video_merges SET status = ? WHERE id = ?').run('processing', mergeId);
  const taskService = require('./taskService');
  if (taskId) taskService.updateTaskStatus(db, taskId, 'processing', 10, '正在合成视频');
  if (scenes.length === 0) {
    db.prepare('UPDATE video_merges SET status = ?, error_msg = ? WHERE id = ?').run('failed', '无有效视频片段', mergeId);
    if (taskId) taskService.updateTaskError(db, taskId, '无有效视频片段');
    return;
  }
  const first = scenes[0];
  const mergedUrlFallback = first && first.video_url ? first.video_url : null;
  if (!mergedUrlFallback) {
    db.prepare('UPDATE video_merges SET status = ?, error_msg = ? WHERE id = ?').run('failed', '首段无视频地址', mergeId);
    if (taskId) taskService.updateTaskError(db, taskId, '首段无视频地址');
    return;
  }

  const totalDuration = scenes.reduce((sum, s) => sum + (Number(s.duration) || 0), 0);
  const storageRoot = getStorageRoot();
  const tempDir = path.join(require('os').tmpdir(), 'drama-video-merge');
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

  const localPaths = [];
  const toCleanup = [];
  for (let i = 0; i < scenes.length; i++) {
    const p = await resolveVideoToLocalPath(
      scenes[i].video_url,
      baseUrl,
      storageRoot,
      tempDir,
      i,
      log
    );
    if (p) {
      localPaths.push(p);
      if (p.startsWith(tempDir)) toCleanup.push(p);
    }
  }

  const ffmpegAvailable = hasLocalFfmpeg();
  log.info('Video merge: ffmpeg check', {
    merge_id: mergeId,
    has_ffmpeg: ffmpegAvailable,
    ffmpeg_path: getFfmpegPath(),
    local_video_count: localPaths.length,
    cwd: process.cwd(),
  });

  const savedPath = r.merged_url && path.resolve(storageRoot, r.merged_url);
  let mergedRelativePath = savedPath && savedPath.startsWith(path.resolve(storageRoot) + path.sep) && fs.existsSync(savedPath)
    ? r.merged_url : null;
  if (!mergedRelativePath && localPaths.length > 0 && ffmpegAvailable && localPaths.length <= 100) {
    const projectSubdir = storageLayout.getProjectStorageSubdir(db, r.drama_id);
    const sub = projectSubdir && String(projectSubdir).trim();
    const mergedDir = sub
      ? path.join(storageRoot, sub, 'videos', 'merged')
      : path.join(storageRoot, 'videos', 'merged');
    if (!fs.existsSync(mergedDir)) fs.mkdirSync(mergedDir, { recursive: true });
    const outputFileName = `merged_${mergeId}_${Date.now()}.mp4`;
    const outputPath = path.join(mergedDir, outputFileName);
    const ok = runFfmpegConcat(localPaths, outputPath, log);
    if (ok && fs.existsSync(outputPath)) {
      mergedRelativePath = sub
        ? path.join(sub, 'videos', 'merged', outputFileName).replace(/\\/g, '/')
        : path.join('videos', 'merged', outputFileName).replace(/\\/g, '/');
      db.prepare('UPDATE video_merges SET merged_url = ?, duration = ? WHERE id = ?')
        .run(mergedRelativePath, Math.round(totalDuration) || null, mergeId);
      if (taskId) taskService.updateTaskStatus(db, taskId, 'processing', 70, '视频已拼接，正在处理字幕和声音');
      log.info('Video merge completed (ffmpeg)', { merge_id: mergeId, episode_id: episodeId, output: mergedRelativePath });
    }
  }

  let mergeOpts = {};
  try {
    mergeOpts = JSON.parse(r.merge_options || '{}');
  } catch (_) {
    mergeOpts = {};
  }
  const postNeed =
    !!mergeOpts.burn_narration_subtitles
    || !!mergeOpts.burn_dialogue_audio
    || !!(mergeOpts.watermark_text && String(mergeOpts.watermark_text).trim());
  const concatRelativePath = mergedRelativePath;
  if (mergedRelativePath && ffmpegAvailable && postNeed) {
    const mergedAbsPath = path.join(storageRoot, mergedRelativePath.replace(/\//g, path.sep));
    if (fs.existsSync(mergedAbsPath)) {
      const mergedPP = require('./mergedEpisodePostProcess');
      const post = await mergedPP.runMergedEpisodePostProcess(db, log, {
        mergedAbsPath,
        storageRoot,
        scenes,
        episodeId,
        dramaId: r.drama_id,
        mergeOpts,
      });
      if (post.ok && post.relativePath) {
        mergedRelativePath = post.relativePath;
        log.info('Video merge: merged episode post-process', { merge_id: mergeId, out: mergedRelativePath });
      } else if (post.error && post.error !== 'NO_POST_OPTS') {
        throw new Error(post.error);
      }
    }
  }

  for (const p of toCleanup) {
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
  }

  if (taskId && taskService.getTask(db, taskId)?.status === 'failed') {
    throw new Error(taskService.getTask(db, taskId).error || '任务已取消');
  }
  const finalMergedUrl = mergedRelativePath || mergedUrlFallback;
  const completedAt = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      'UPDATE video_merges SET status = ?, merged_url = ?, duration = ?, completed_at = ?, error_msg = ? WHERE id = ?'
    ).run('completed', finalMergedUrl, Math.round(totalDuration) || null, completedAt, null, mergeId);
    db.prepare('UPDATE episodes SET video_url = ?, status = ?, updated_at = ? WHERE id = ?').run(finalMergedUrl, 'completed', completedAt, episodeId);
    if (taskId) taskService.updateTaskResult(db, taskId, { merge_id: mergeId, video_url: finalMergedUrl, duration: Math.round(totalDuration) });
  })();
  if (concatRelativePath && concatRelativePath !== finalMergedUrl) {
    try { fs.unlinkSync(path.join(storageRoot, concatRelativePath)); }
    catch (e) { log.warn('Video merge: intermediate cleanup failed', { merge_id: mergeId, error: e.message }); }
  }
  if (!mergedRelativePath) {
    log.info('Video merge completed (first-clip fallback)', { merge_id: mergeId, episode_id: episodeId });
  }
}

async function processVideoMerge(db, log, mergeId, baseUrl) {
  const row = db.prepare('SELECT task_id FROM video_merges WHERE id = ? AND deleted_at IS NULL').get(mergeId);
  if (!row) return;
  const taskService = require('./taskService');
  if (row.task_id && taskService.getTask(db, row.task_id)?.status === 'failed') return;
  try {
    await runVideoMerge(db, log, mergeId, baseUrl);
  } catch (e) {
    const error = e.message || String(e);
    db.prepare("UPDATE video_merges SET status = 'failed', error_msg = ? WHERE id = ?").run(error, mergeId);
    if (row.task_id) taskService.updateTaskError(db, row.task_id, error);
    log.error('Video merge failed', { merge_id: mergeId, error });
  }
}

// Local concat/post-processing can resume from persisted scenes and the concat output.
function resumeProcessingVideoMerges(db, log, baseUrl) {
  db.prepare(`UPDATE video_merges SET status = 'failed', error_msg = (
      SELECT t.error FROM async_tasks t WHERE t.id = video_merges.task_id
    ) WHERE status IN ('pending', 'processing') AND deleted_at IS NULL
      AND EXISTS (SELECT 1 FROM async_tasks t WHERE t.id = video_merges.task_id AND t.status = 'failed')`).run();
  const rows = db.prepare(`SELECT m.id, m.task_id FROM video_merges m
    JOIN async_tasks t ON t.id = m.task_id
    WHERE m.status IN ('pending', 'processing') AND t.status IN ('pending', 'processing')
      AND m.deleted_at IS NULL AND t.deleted_at IS NULL`).all();
  for (const row of rows) {
    log.info('Resuming local video merge after startup', { merge_id: row.id, task_id: row.task_id });
    setImmediate(() => { processVideoMerge(db, log, row.id, baseUrl); });
  }
  return rows.map((row) => row.task_id);
}

module.exports = {
  list,
  getById,
  create,
  deleteById,
  resolveVideoToLocalPath,
  processVideoMerge,
  resumeProcessingVideoMerges,
  buildConcatArgs,
  runFfmpegConcat,
};
