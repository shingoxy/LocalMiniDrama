const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Database = require('better-sqlite3');
const express = require('express');

const videoMergeService = require('../src/services/videoMergeService');
const tela = require('../src/services/telaVideoProvider');
const costEngine = require('../src/services/costEngine');
const gpuLock = require('../src/services/localGpuLock');
const hybrid = require('../src/services/hybridVideoService');
const characterLibraryService = require('../src/services/characterLibraryService');
const migrate = require('../src/db/migrate');

const quiet = { info() {}, warn() {}, error() {}, debug() {}, errorw() {} };

function makeTempDb(t) {
  const db = new Database(':memory:');
  migrate.runMigrationsAndEnsure(db);
  t.after(() => db.close());
  return db;
}

test('videoMergeService.resolveVideoToLocalPath restricts local paths to storageRoot and blocks SSRF', async (t) => {
  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-merge-root-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-merge-outside-'));
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-merge-tmp-'));
  t.after(() => {
    fs.rmSync(storageRoot, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const insideFile = path.join(storageRoot, 'projects', 'clip.mp4');
  fs.mkdirSync(path.dirname(insideFile), { recursive: true });
  fs.writeFileSync(insideFile, 'mp4-data');
  const outsideFile = path.join(outsideDir, 'secret.mp4');
  fs.writeFileSync(outsideFile, 'secret');

  // 放行 storageRoot 内合法相对路径、/static、baseUrl 以及本机 /static
  const expected = fs.realpathSync(insideFile);
  assert.equal(await videoMergeService.resolveVideoToLocalPath('projects/clip.mp4', 'http://127.0.0.1:5679/static', storageRoot, tempDir, 0, quiet), expected);
  assert.equal(await videoMergeService.resolveVideoToLocalPath('/static/projects/clip.mp4', 'http://127.0.0.1:5679/static', storageRoot, tempDir, 1, quiet), expected);
  assert.equal(await videoMergeService.resolveVideoToLocalPath('http://127.0.0.1:5679/static/projects/clip.mp4', 'http://127.0.0.1:5679/static', storageRoot, tempDir, 2, quiet), expected);
  assert.equal(await videoMergeService.resolveVideoToLocalPath(insideFile, 'http://127.0.0.1:5679/static', storageRoot, tempDir, 3, quiet), expected);

  // 拦截目录外绝对路径、.. 路径穿越、缺失本地路径、内网与元数据地址
  let fetchCalled = false;
  t.mock.method(global, 'fetch', async () => { fetchCalled = true; throw new Error('should not fetch'); });
  const blocked = [
    outsideFile,
    '../' + path.basename(outsideDir) + '/secret.mp4',
    '/static/../../etc/passwd',
    'http://127.0.0.1:5679/static/../../etc/passwd',
    'http://127.0.0.1:5679/static/missing.mp4',
    'file:///etc/passwd',
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:8000/system_stats',
    'http://192.168.1.10/video.mp4',
  ];
  for (const input of blocked) {
    const out = await videoMergeService.resolveVideoToLocalPath(input, 'http://127.0.0.1:5679/static', storageRoot, tempDir, 4, quiet);
    assert.equal(out, null, `must reject ${input}`);
  }
  assert.equal(fetchCalled, false, 'blocked local/SSRF URLs must never invoke fetch');
});

test('validateTelaBin and costEngine.saveSettings allow only tela / tela.exe', (t) => {
  const db = makeTempDb(t);
  assert.equal(tela.validateTelaBin('tela'), 'tela');
  assert.equal(tela.validateTelaBin('tela.exe'), 'tela.exe');
  assert.equal(tela.validateTelaBin('D:\\Software\\tela\\bin\\tela.exe'), 'D:\\Software\\tela\\bin\\tela.exe');
  for (const bad of ['cmd.exe', 'powershell.exe', 'C:\\Windows\\System32\\cmd.exe', '..\\tela.exe', 'tela.exe & whoami', 'tela\nwhoami']) {
    assert.throws(() => tela.validateTelaBin(bad));
    assert.throws(() => costEngine.saveSettings(db, { tela: { bin: bad } }));
  }
  const saved = costEngine.saveSettings(db, { tela: { bin: 'tela.exe' } });
  assert.equal(saved.tela.bin, 'tela.exe');
});

test('runLocalTela optimizes outside GPU lock and aborts immediately when cancelled', async (t) => {
  const db = makeTempDb(t);
  const now = new Date().toISOString();
  const aiClient = require('../src/services/aiClient');
  const aiConfigService = require('../src/services/aiConfigService');
  aiConfigService.createConfig(db, quiet, {
    service_type: 'text',
    name: 'Mock DeepSeek',
    provider: 'deepseek',
    base_url: 'http://127.0.0.1:9/v1',
    api_key: 'mock-key',
    model: ['deepseek-chat'],
    default_model: 'deepseek-chat',
    is_default: true,
    is_active: true,
  });
  db.prepare('INSERT INTO dramas (id, title) VALUES (1, ?)').run('Tela 并发测试');
  db.prepare('INSERT INTO episodes (id, drama_id, episode_number, title) VALUES (1, 1, 1, ?)').run('EP1');
  db.prepare("INSERT INTO storyboards (id, episode_id, storyboard_number, duration, video_prompt) VALUES (1, 1, 1, 5, 'test')").run();
  const id = Number(db.prepare("INSERT INTO video_generations (drama_id, episode_id, storyboard_id, provider, model, duration, status, started_at, created_at, updated_at, estimated_cost) VALUES (1, 1, 1, 'local_tela', 'tela-minimax-h3', 5, 'processing', ?, ?, ?, 0)").run(now, now, now).lastInsertRowid);

  let releaseOptimize;
  let capturedSignal = null;
  let renderCalled = false;
  let lockAcquiredDuringOptimize = false;

  t.mock.method(aiClient, 'generateText', async (_db, _log, _type, _user, _system, options) => {
    capturedSignal = options.signal;
    await new Promise((resolve, reject) => {
      releaseOptimize = resolve;
      options.signal?.addEventListener('abort', () => reject(new Error('Local generation cancelled')), { once: true });
    });
    return 'mock prompt';
  });
  t.mock.method(tela, 'render', async () => { renderCalled = true; return {}; });

  const runPromise = hybrid.runLocalTela(db, quiet, id);
  // 等待 aiClient.generateText 启动并挂起
  for (let i = 0; i < 50 && !releaseOptimize; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(releaseOptimize, 'optimize should have invoked aiClient.generateText');

  // 优化阶段 GPU 锁必须未被占用，另一个本地任务可立即获取
  await gpuLock.withLock(async () => { lockAcquiredDuringOptimize = true; });
  assert.equal(lockAcquiredDuringOptimize, true);

  // 在优化阶段取消应立即中止 AbortSignal 且绝不启动 render
  await hybrid.cancel(db, id);
  assert.equal(capturedSignal?.aborted, true);
  await runPromise;
  assert.equal(renderCalled, false);
  assert.equal(db.prepare('SELECT status FROM video_generations WHERE id = ?').get(id).status, 'cancelled');
});

test('characterLibraryService.updateCharacter persists normalized aliases and preserves them when omitted', (t) => {
  const db = makeTempDb(t);
  db.prepare('INSERT INTO dramas (id, title) VALUES (1, ?)').run('别名测试');
  const cid = Number(db.prepare("INSERT INTO characters (drama_id, name, aliases) VALUES (1, '陈皮皮', '[]')").run().lastInsertRowid);

  assert.equal(characterLibraryService.updateCharacter(db, quiet, cid, { aliases: '皮皮、阿皮, 陈皮皮, 皮皮' }).ok, true);
  assert.deepEqual(JSON.parse(db.prepare('SELECT aliases FROM characters WHERE id = ?').get(cid).aliases), ['皮皮', '阿皮']);

  // 未传 aliases 时保持原值
  assert.equal(characterLibraryService.updateCharacter(db, quiet, cid, { description: '新简介' }).ok, true);
  assert.deepEqual(JSON.parse(db.prepare('SELECT aliases FROM characters WHERE id = ?').get(cid).aliases), ['皮皮', '阿皮']);

  // 传数组规范化
  assert.equal(characterLibraryService.updateCharacter(db, quiet, cid, { aliases: ['小陈', '陈皮皮', '小陈', ''] }).ok, true);
  assert.deepEqual(JSON.parse(db.prepare('SELECT aliases FROM characters WHERE id = ?').get(cid).aliases), ['小陈']);
});

test('app SPA fallback returns 404 for missing /static/* assets instead of index.html', async (t) => {
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-dist-'));
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-static-'));
  fs.writeFileSync(path.join(tmpDist, 'index.html'), '<!DOCTYPE html><html><body>SPA</body></html>');
  // 直接验证 app.js 中的 catch-all 路径判定逻辑，避免 createApp() 启动时拉起后台恢复任务
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.js'), 'utf8');
  assert.match(appSource, /req\.path === '\/static' \|\| req\.path\.startsWith\('\/static\/'\)/);

  const app = express();
  app.use('/static', express.static(tmpStorage));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/static' || req.path.startsWith('/static/')) return next();
    res.sendFile(path.join(tmpDist, 'index.html'));
  });
  app.use((req, res) => res.status(404).send('Not Found'));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    fs.rmSync(tmpDist, { recursive: true, force: true });
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const missingStatic = await fetch(`${base}/static/missing.png`);
  assert.equal(missingStatic.status, 404);
  const spaPage = await fetch(`${base}/drama/1`);
  assert.equal(spaPage.status, 200);
  assert.match(await spaPage.text(), /SPA/);
});

test('storagePathGuard blocks traversal, absolute, sibling prefix, and symlink escapes; write routes reject invalid local_path', (t) => {
  const guard = require('../src/utils/storagePathGuard');
  const configModule = require('../src/config');
  const oldLoadConfig = configModule.loadConfig;
  const uploadService = require('../src/services/uploadService');
  const imageClient = require('../src/services/imageClient');
  const imageService = require('../src/services/imageService');
  const sceneService = require('../src/services/sceneService');
  const propService = require('../src/services/propService');

  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-guard-'));
  const storageRoot = path.join(tmpParent, 'storage');
  const siblingRoot = path.join(tmpParent, 'storage2');
  fs.mkdirSync(path.join(storageRoot, 'characters'), { recursive: true });
  fs.mkdirSync(siblingRoot, { recursive: true });
  const insideFile = path.join(storageRoot, 'characters', 'ok.png');
  const siblingFile = path.join(siblingRoot, 'secret.png');
  fs.writeFileSync(insideFile, 'ok-bytes');
  fs.writeFileSync(siblingFile, 'secret-bytes');
  let symlinkPath = null;
  try {
    symlinkPath = path.join(storageRoot, 'characters', 'link.png');
    fs.symlinkSync(siblingFile, symlinkPath);
  } catch (_) {
    symlinkPath = null;
  }
  configModule.loadConfig = () => ({ storage: { local_path: storageRoot }, image_proxy: { enabled: true } });
  const db = makeTempDb(t);
  db.prepare('INSERT INTO dramas (id, title) VALUES (1, ?)').run('边界测试');
  const cid = Number(db.prepare("INSERT INTO characters (drama_id, name) VALUES (1, 'A')").run().lastInsertRowid);
  t.after(() => {
    configModule.loadConfig = oldLoadConfig;
    fs.rmSync(tmpParent, { recursive: true, force: true });
  });

  assert.equal(guard.validateStoredLocalPath('characters/ok.png', storageRoot).ok, true);
  assert.equal(guard.resolveContainedStorageFile(storageRoot, 'characters/ok.png'), fs.realpathSync(insideFile));

  const badInputs = [
    siblingFile,
    '../storage2/secret.png',
    'characters/../../storage2/secret.png',
    'C:\\Windows\\win.ini',
    '/etc/passwd',
    'characters/bad\0.png',
    ...(symlinkPath ? ['characters/link.png'] : []),
  ];
  for (const bad of badInputs) {
    assert.equal(guard.validateStoredLocalPath(bad, storageRoot).ok, false, `validateStoredLocalPath must reject ${bad}`);
    assert.equal(guard.resolveStorageInputToFile(storageRoot, bad, '', { allowAbsolute: true }), null, `resolveStorageInputToFile must reject ${bad}`);
    assert.equal(imageClient.resolveImageRef(bad, 'http://127.0.0.1:5679/static', storageRoot), null, `resolveImageRef must reject ${bad}`);
  }
  assert.equal(guard.resolveStorageInputToFile(storageRoot, 'http://127.0.0.1:5679/static/../storage2/secret.png', '', { allowAbsolute: true }), null);
  return uploadService.uploadLocalImageToProxy(storageRoot, siblingFile, quiet, 't').then((res) => {
    assert.equal(res, null);
    assert.equal(characterLibraryService.updateCharacter(db, quiet, cid, { local_path: siblingFile }).ok, false);
    assert.throws(() => imageService.upload(db, quiet, { drama_id: 1, local_path: '../storage2/secret.png' }), (e) => e.statusCode === 400);
    assert.throws(() => sceneService.createScene(db, quiet, 1, { location: 'X', local_path: siblingFile }), (e) => e.statusCode === 400);
    assert.throws(() => propService.create(db, quiet, { drama_id: 1, name: 'P', local_path: '../storage2/secret.png' }), (e) => e.statusCode === 400);

    const charRoutes = require('../src/routes/characters')(db, { storage: { local_path: storageRoot } }, quiet, uploadService);
    let statusCode = 200;
    const mockRes = { status(c) { statusCode = c; return this; }, json() { return this; } };
    charRoutes.putImage({ params: { id: String(cid) }, body: { local_path: siblingFile } }, mockRes);
    assert.equal(statusCode, 400);
  });
});

test('remoteUrlGuard blocks DNS-resolved private IPs, redirect hops to internal hosts, and invalid comfy_url', async (t) => {
  const remoteUrlGuard = require('../src/utils/remoteUrlGuard');
  const oldFetch = global.fetch;
  const oldLookup = remoteUrlGuard.defaultDeps.lookup;
  t.after(() => {
    global.fetch = oldFetch;
    remoteUrlGuard.defaultDeps.lookup = oldLookup;
  });

  remoteUrlGuard.defaultDeps.lookup = async (host) => {
    if (host === 'rebind-loop.test') return [{ address: '127.0.0.1', family: 4 }];
    if (host === 'rebind-meta.test') return [{ address: '169.254.169.254', family: 4 }];
    if (host === 'public.test') return [{ address: '93.184.216.34', family: 4 }];
    return [{ address: '127.0.0.1', family: 4 }];
  };
  await assert.rejects(() => remoteUrlGuard.assertSafeRemoteUrl('http://rebind-loop.test/a.png'), /内网|保留/);
  await assert.rejects(() => remoteUrlGuard.assertSafeRemoteUrl('http://rebind-meta.test/a.png'), /内网|保留/);
  await assert.doesNotReject(() => remoteUrlGuard.assertSafeRemoteUrl('https://public.test/a.png'));

  const fetched = [];
  global.fetch = async (url, init) => {
    fetched.push({ url, redirect: init.redirect });
    return new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
  };
  await assert.rejects(() => remoteUrlGuard.fetchSafeRemoteUrl('https://public.test/file.mp4'), /不安全|内网|回环/);
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].redirect, 'manual');

  const db = makeTempDb(t);
  for (const bad of ['http://127.0.0.1:5679', 'http://127.0.0.1:80', 'http://127.0.0.1:8188/api', 'http://169.254.169.254:8188']) {
    assert.throws(() => costEngine.saveSettings(db, { comfy_url: bad }));
  }

  const aiConfigService = require('../src/services/aiConfigService');
  const saved = aiConfigService.createConfig(db, quiet, {
    service_type: 'text',
    name: 'Saved',
    provider: 'openai',
    base_url: 'https://api.example.com/v1',
    api_key: 'sk-saved-secret',
    model: ['gpt-4o-mini'],
  });
  const aiRoutes = require('../src/routes/aiConfig')(db, quiet, {});
  let statusCode = 200;
  let body;
  const mockRes = { status(c) { statusCode = c; return this; }, json(v) { body = v; return this; } };
  await aiRoutes.testConnection({ body: { config_id: saved.id, base_url: 'https://evil.example.net/v1' } }, mockRes);
  assert.equal(statusCode, 400);
  assert.match(JSON.stringify(body), /Base URL/);
});

test('logs guard requires loopback + UI header + allowed origin; diagnostics redact secrets', async (t) => {
  const { createLocalUiLogGuard } = require('../src/routes/index');
  const guard = createLocalUiLogGuard({ server: { port: 5679, cors_origins: ['http://127.0.0.1:3013'] } });
  const runGuard = (headers, remoteAddress = '127.0.0.1') => {
    let status = 200;
    let passed = false;
    const req = { headers, socket: { remoteAddress, localPort: 5679 }, ip: remoteAddress };
    const res = { status(c) { status = c; return this; }, json() { return this; } };
    guard(req, res, () => { passed = true; });
    return { status, passed };
  };
  assert.equal(runGuard({ origin: 'http://127.0.0.1:3013' }).status, 403);
  assert.equal(runGuard({ 'x-localminidrama-ui': '1', origin: 'https://evil.com' }).status, 403);
  assert.equal(runGuard({ 'x-localminidrama-ui': '1', 'sec-fetch-site': 'cross-site', referer: 'http://127.0.0.1:3013/' }).status, 403);
  assert.equal(runGuard({ 'x-localminidrama-ui': '1', origin: 'http://127.0.0.1:3013' }, '192.168.1.5').status, 403);
  assert.equal(runGuard({ 'x-localminidrama-ui': '1', referer: 'http://127.0.0.1:3013/' }).passed, true);
  assert.equal(runGuard({ 'x-localminidrama-ui': '1', 'sec-fetch-site': 'same-origin' }).passed, true);

  const { registerSecret } = require('../src/utils/redactSecrets');
  const { writeExtractionDiagnostic } = require('../src/services/characterGenerationService');
  registerSecret('diag-secret-value-999');
  const diagFile = writeExtractionDiagnostic('sec-test', 1, 'raw diag-secret-value-999 {"kling_access_key":"ak-leak"}');
  assert.ok(diagFile);
  t.after(() => { try { fs.unlinkSync(diagFile); } catch (_) {} });
  const content = fs.readFileSync(diagFile, 'utf8');
  assert.ok(!content.includes('diag-secret-value-999'));
  assert.ok(!content.includes('ak-leak'));
});

test('POST /episodes/:episode_id/characters/extract uses real generation and import filter rejects non-zip', async (t) => {
  const { setupRouter } = require('../src/routes/index');
  const characterGenerationService = require('../src/services/characterGenerationService');
  const db = makeTempDb(t);
  db.prepare('INSERT INTO dramas (id, title) VALUES (1, ?)').run('路由测试');
  const epId = Number(db.prepare('INSERT INTO episodes (drama_id, episode_number, title, description) VALUES (1, 1, ?, ?)').run('EP1', '程小月登场。').lastInsertRowid);
  let capturedReq = null;
  t.mock.method(characterGenerationService, 'generateCharacters', (_db, _cfg, _log, req) => {
    capturedReq = req;
    return 'task-real-extract';
  });
  const app = express();
  app.use(express.json());
  app.use('/api/v1', setupRouter({ server: { port: 5679, cors_origins: [] }, storage: {} }, db, quiet));
  app.use((err, _req, res, _next) => res.status(err.statusCode === 400 ? 400 : 500).json({ error: err.message }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/episodes/${epId}/characters/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.data.task_id, 'task-real-extract');
  assert.equal(capturedReq.episode_id, epId);
  assert.equal(capturedReq.outline, '程小月登场。');

  const form = new FormData();
  form.append('file', new Blob(['not zip'], { type: 'text/plain' }), 'evil.exe');
  const badImport = await fetch(`http://127.0.0.1:${port}/api/v1/dramas/import`, { method: 'POST', body: form });
  assert.equal(badImport.status, 400);
});
