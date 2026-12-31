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
  for (const bad of [
    'http://127.0.0.1:5679',
    'http://127.0.0.1:80',
    'http://127.0.0.1:8188/api',
    'http://169.254.169.254:8188',
    'http://192.168.1.10:8188',
    'http://10.0.0.5:8188',
    'http://172.16.0.8:8188',
    'https://evil.example.com:8188',
  ]) {
    assert.throws(() => costEngine.saveSettings(db, { comfy_url: bad }), `must reject ${bad}`);
  }
  for (const okUrl of ['http://127.0.0.1:8188', 'http://localhost:8188', 'http://[::1]:8188']) {
    const savedComfy = costEngine.saveSettings(db, { comfy_url: okUrl });
    assert.equal(savedComfy.comfy_url, okUrl);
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

test('videoClient blocks traversal, absolute paths, and SSRF redirects across Jimeng, Omni, Sora, and Volc', async (t) => {
  const videoClient = require('../src/services/videoClient');
  const remoteUrlGuard = require('../src/utils/remoteUrlGuard');
  const aiConfigService = require('../src/services/aiConfigService');
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-vc-sec-'));
  const storageRoot = path.join(tmpParent, 'storage');
  const outsideDir = path.join(tmpParent, 'outside');
  fs.mkdirSync(path.join(storageRoot, 'images'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const okFile = path.join(storageRoot, 'images', 'ok.png');
  const secretFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(okFile, 'safe-img-bytes');
  fs.writeFileSync(secretFile, 'TOP-SECRET-TOKEN');
  const oldFetch = global.fetch;
  const oldLookup = remoteUrlGuard.defaultDeps.lookup;
  const db = makeTempDb(t);
  t.after(() => {
    global.fetch = oldFetch;
    remoteUrlGuard.defaultDeps.lookup = oldLookup;
    fs.rmSync(tmpParent, { recursive: true, force: true });
  });

  remoteUrlGuard.defaultDeps.lookup = async (host) => {
    if (host === 'public-ref.test') return [{ address: '93.184.216.34', family: 4 }];
    if (host === 'internal-hop.test') return [{ address: '127.0.0.1', family: 4 }];
    return [{ address: '127.0.0.1', family: 4 }];
  };
  require('../src/services/googleProxyService').saveConfig(db, { enabled: false });

  // 合法素材目录内文件仍正常读取
  const okJimeng = await videoClient.resolveJimengApiImageBuffer('images/ok.png', 'http://127.0.0.1:5679/static', storageRoot, quiet, 1, 0);
  assert.equal(okJimeng.buffer.toString(), 'safe-img-bytes');

  const okOmni = await videoClient.loadImageAsOmniBase64Part('http://127.0.0.1:5679/static/images/ok.png', 'http://127.0.0.1:5679/static', storageRoot, db);
  assert.equal(Buffer.from(okOmni.data, 'base64').toString(), 'safe-img-bytes');

  // 绝对路径与穿越路径必须全部拦截
  for (const bad of [secretFile, '../outside/secret.txt', '/static/../../outside/secret.txt', 'http://127.0.0.1:5679/static/../../outside/secret.txt']) {
    assert.equal(await videoClient.resolveJimengApiImageBuffer(bad, 'http://127.0.0.1:5679/static', storageRoot, quiet, 2, 0), null, `Jimeng must reject ${bad}`);
    assert.equal(await videoClient.loadImageAsOmniBase64Part(bad, 'http://127.0.0.1:5679/static', storageRoot, db), null, `Omni must reject ${bad}`);
  }
  const travUrl = 'http://127.0.0.1:5679/static/../../outside/secret.txt';
  assert.equal(await videoClient.resolveImageInputForOmniLocalBase64(travUrl, 'http://127.0.0.1:5679/static', storageRoot, quiet, 3), travUrl);
  assert.equal(await videoClient.resolveVolcClassicImage(travUrl, 'http://127.0.0.1:5679/static', storageRoot, quiet, 4, 'first_frame'), travUrl);

  // 远程 302 跳转至云元数据/内网必须被拦截
  const fetchedUrls = [];
  global.fetch = async (url, init = {}) => {
    fetchedUrls.push({ url: String(url), redirect: init.redirect });
    if (String(url).startsWith('https://public-ref.test/')) {
      return new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    }
    if (String(url).includes('/videos')) {
      return new Response(JSON.stringify({ id: 'sora-task-1', status: 'processing' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('Unexpected fetch: ' + url);
  };
  await assert.rejects(
    () => videoClient.resolveJimengApiImageBuffer('https://public-ref.test/a.png', 'http://127.0.0.1:5679/static', storageRoot, quiet, 5, 0),
    /不安全|内网|回环/
  );
  assert.equal(await videoClient.loadImageAsOmniBase64Part('https://public-ref.test/a.png', 'http://127.0.0.1:5679/static', storageRoot, db), null);

  // Sora: 拦截 /static/../../ 越界读盘，以及拦截远程 302 SSRF 跳转，不把秘密字节打进 multipart
  aiConfigService.createConfig(db, quiet, {
    service_type: 'video',
    name: 'Sora Test',
    provider: 'openai',
    api_protocol: 'openai',
    base_url: 'https://sora-upstream.test/v1',
    api_key: 'sk-sora-test',
    model: ['sora-2'],
    default_model: 'sora-2',
    is_default: true,
    is_active: true,
  });
  let capturedSoraBodies = [];
  global.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://public-ref.test/')) {
      return new Response('', { status: 302, headers: { location: 'http://internal-hop.test/secret' } });
    }
    if (String(url).includes('sora-upstream.test')) {
      capturedSoraBodies.push(Buffer.from(init.body).toString('utf8'));
      return new Response(JSON.stringify({ id: 'sora-ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('Unexpected Sora fetch: ' + url);
  };
  await videoClient.callVideoApi(db, quiet, {
    prompt: 'test',
    model: 'sora-2',
    image_url: travUrl,
    files_base_url: 'http://127.0.0.1:5679/static',
    storage_local_path: storageRoot,
    video_gen_id: 6,
  });
  await videoClient.callVideoApi(db, quiet, {
    prompt: 'test',
    model: 'sora-2',
    image_url: 'https://public-ref.test/sora.png',
    files_base_url: 'http://127.0.0.1:5679/static',
    storage_local_path: storageRoot,
    video_gen_id: 7,
  });
  assert.equal(capturedSoraBodies.length, 2);
  for (const body of capturedSoraBodies) {
    assert.ok(!body.includes('TOP-SECRET-TOKEN'), 'outside file must never be leaked');
    assert.ok(!body.includes('name="input_reference"'), 'blocked image must not be attached');
  }
});

test('dramaExportService skips out-of-bounds local_path entries while keeping valid storage files', (t) => {
  const AdmZip = require('adm-zip');
  const { exportDrama } = require('../src/services/dramaExportService');
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-export-sec-'));
  const storageRoot = path.join(tmpParent, 'storage');
  const outsideDir = path.join(tmpParent, 'outside');
  fs.mkdirSync(path.join(storageRoot, 'characters'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(storageRoot, 'characters', 'valid.png'), 'valid-char-bytes');
  const secretPath = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(secretPath, 'EXPORT-SECRET');
  t.after(() => fs.rmSync(tmpParent, { recursive: true, force: true }));

  const db = makeTempDb(t);
  db.prepare('INSERT INTO dramas (id, title) VALUES (1, ?)').run('导出边界测试');
  db.prepare('INSERT INTO characters (id, drama_id, name, local_path) VALUES (1, 1, ?, ?)').run('合法角色', 'characters/valid.png');
  db.prepare('INSERT INTO characters (id, drama_id, name, local_path) VALUES (2, 1, ?, ?)').run('越界绝对路径', secretPath);
  db.prepare('INSERT INTO characters (id, drama_id, name, local_path) VALUES (3, 1, ?, ?)').run('越界相对路径', '../outside/secret.txt');

  const { buffer } = exportDrama(db, { storage: { local_path: storageRoot } }, quiet, 1);
  const zip = new AdmZip(buffer);
  const entryNames = zip.getEntries().map((e) => e.entryName);
  assert.ok(entryNames.includes('media/characters/char_1.png'));
  assert.ok(!entryNames.includes('media/characters/char_2.txt'));
  assert.ok(!entryNames.includes('media/characters/char_3.txt'));
});

test('remoteUrlGuard pins first validated DNS IP and blocks rebinding across hops', async (t) => {
  const remoteUrlGuard = require('../src/utils/remoteUrlGuard');

  // 1) 真实 TCP 验证 requestWithPinnedAddress：使用不可解析域名并钉住 127.0.0.1，保留 Host 头
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ host: req.headers.host, url: req.url }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const pinnedRes = await remoteUrlGuard.requestWithPinnedAddress(
    new URL(`http://rebind.invalid:${port}/ok`),
    { method: 'GET' },
    { address: '127.0.0.1', family: 4 },
    5000
  );
  assert.equal(pinnedRes.status, 200);
  assert.deepEqual(await pinnedRes.json(), { host: `rebind.invalid:${port}`, url: '/ok' });

  // 2) 验证 fetchSafeRemoteUrl 每跳只解析一次 DNS 并把首跳 IP 传给 pinnedRequest，第二跳切回内网被拦截
  const lookupCalls = [];
  const requestCalls = [];
  let rebindCount = 0;
  const mockLookup = async (host) => {
    lookupCalls.push(host);
    if (host === 'rebind-hop.test') {
      rebindCount++;
      return rebindCount === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    }
    if (host === 'hop2-internal.test') {
      return [{ address: '127.0.0.1', family: 4 }];
    }
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const mockPinnedRequest = async (parsed, _init, pinnedAddr) => {
    requestCalls.push({ url: parsed.toString(), pinnedAddr });
    return new Response('', { status: 302, headers: { location: 'https://hop2-internal.test/secret' } });
  };
  await assert.rejects(
    () => remoteUrlGuard.fetchSafeRemoteUrl(
      'https://rebind-hop.test/start',
      { method: 'GET' },
      { forcePinnedHttp: true, lookup: mockLookup, pinnedRequest: mockPinnedRequest }
    ),
    /内网|保留|不安全/
  );
  assert.deepEqual(lookupCalls, ['rebind-hop.test', 'hop2-internal.test']);
  assert.equal(requestCalls.length, 1);
  assert.deepEqual(requestCalls[0].pinnedAddr, { address: '93.184.216.34', family: 4 });
});
