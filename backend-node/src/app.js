require('./utils/preferIpv4Dns');
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { getDb } = require('./db/index.js');
const { loadConfig } = require('./config/index.js');
const logger = require('./logger.js');
const { setupRouter } = require('./routes/index.js');

function createApp() {
  const config = loadConfig();
  const db = getDb(config.database);
  const { runMigrationsAndEnsure } = require('./db/migrate.js');
  runMigrationsAndEnsure(db);
  const { registerConfigSecrets } = require('./services/aiConfigService');
  for (const row of db.prepare('SELECT api_key, settings FROM ai_service_configs').all()) registerConfigSecrets(row);
  require('./services/googleProxyService').initFromDb(db);

  // 厂商锁定模式：在迁移完成后同步 vendor_lock 配置
  const { applyVendorLock } = require('./services/aiConfigService');
  applyVendorLock(db, logger, config);
  const log = logger;

  const taskService = require('./services/taskService');
  const mergeService = require('./services/videoMergeService');
  const resumableMergeTasks = mergeService.resumeProcessingVideoMerges(db, log, config.storage?.base_url);
  const resumableImageTasks = require('./services/localImageService').recover(db, log);
  taskService.failOrphanedAsyncTasksOnStartup(db, log, [...resumableMergeTasks, ...resumableImageTasks]);

  const { resumeProcessingVideoGenerations } = require('./services/videoService');
  resumeProcessingVideoGenerations(db, log);

  const app = express();
  // Reject cross-site access before reading credentials or mutating local data.
  app.use((req, res, next) => {
    const allowed = config.server.cors_origins || [];
    if (req.headers.origin && !allowed.includes(req.headers.origin)) {
      return res.status(403).json({ success: false, error: { message: 'Origin is not allowed' } });
    }
    next();
  });
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.use(
    cors({
      origin: config.server.cors_origins && config.server.cors_origins.length
        ? config.server.cors_origins
        : '*',
    })
  );

  app.use((req, res, next) => {
    // 跳过日志面板自身的轮询请求，避免刷屏
    if (req.path === '/api/v1/logs' || req.path === '/api/v1/logs/clear') return next();
    log.info(req.method, req.path);
    next();
  });

  // 静态资源目录：统一转为绝对路径（打包 exe 下相对路径可能解析异常）
  const storageRoot = config.storage?.local_path
    ? (path.isAbsolute(config.storage.local_path)
        ? config.storage.local_path
        : path.join(process.cwd(), config.storage.local_path))
    : path.join(process.cwd(), 'data', 'storage');
  try {
    if (!fs.existsSync(storageRoot)) fs.mkdirSync(storageRoot, { recursive: true });
    app.use('/static', express.static(storageRoot));
  } catch (e) {
    console.warn('Static storage mount skipped:', e.message);
  }

  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      app: config.app.name,
      version: config.app.version,
    });
  });

  app.use('/api/v1', setupRouter(config, db, log));

  // 前端静态资源（sxy：web/dist）；Electron 打包时可设 WEB_DIST_PATH
  const webDist = process.env.WEB_DIST_PATH || path.join(process.cwd(), '..', 'frontweb', 'dist');
  console.log('webDist', webDist);
  if (fs.existsSync(webDist)) {
    app.use('/assets', express.static(path.join(webDist, 'assets')));
    // 服务 dist 根目录的静态文件（如 wx.jpg、favicon.ico 等）
    app.use(express.static(webDist, { index: false }));
    app.get('/favicon.ico', (req, res) => {
      const fav = path.join(webDist, 'favicon.ico');
      if (fs.existsSync(fav)) res.sendFile(fav);
      else res.status(404).end();
    });
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path === '/static' || req.path.startsWith('/static/')) return next();
      const indexHtml = path.join(webDist, 'index.html');
      if (fs.existsSync(indexHtml)) res.sendFile(indexHtml);
      else next();
    });
  } else {
    app.get('/', (req, res) => {
      res.send(
        '<!DOCTYPE html><html><head><meta charset="utf-8"><title>LocalMiniDrama</title></head><body>' +
          '<h1>LocalMiniDrama API</h1><p>后端已启动。请先构建前端：</p>' +
          '<pre>cd web &amp;&amp; pnpm install &amp;&amp; pnpm build</pre>' +
          '<p>然后将 <code>web/dist</code> 放到与 backend-node 同级的 <code>web/dist</code>，或访问 <a href="/health">/health</a> 检查接口。</p></body></html>'
      );
    });
  }

  app.use((req, res) => {
    if (req.path.startsWith('/api')) {
      return res.status(404).json({ error: 'API endpoint not found' });
    }
    res.status(404).send('Not Found');
  });

  app.use((err, req, res, next) => {
    log.errorw('Unhandled error', { error: err.message, path: req.path });
    if (!res.headersSent) {
      const isFileTooLarge = err.code === 'LIMIT_FILE_SIZE' || (err.message && err.message.includes('File too large'));
      if (isFileTooLarge) {
        let message = '文件大小超过限制，请压缩后重试';
        if (req.path === '/api/v1/dramas/import') message = '项目 ZIP 文件不能超过 500MB';
        else if (req.path === '/api/v1/dramas/import-novel') message = '小说文本文件不能超过 20MB';
        else if (req.path.endsWith('/sd2-voice-upload')) message = '音频文件不能超过 10MB';
        else if (req.path === '/api/v1/upload/image' || req.path.endsWith('/upload-image')) message = '图片大小不能超过 16MB，请压缩后重试';
        return res.status(413).json({ success: false, error: { code: 'FILE_TOO_LARGE', message }, timestamp: new Date().toISOString() });
      }
      const status = err.statusCode === 400 ? 400 : 500;
      const code = status === 400 ? 'BAD_REQUEST' : 'INTERNAL_ERROR';
      const message = err.message || '服务器错误';
      res.status(status).json({ success: false, error: { code, message }, timestamp: new Date().toISOString() });
    }
  });

  return { app, config, db };
}

module.exports = { createApp };
