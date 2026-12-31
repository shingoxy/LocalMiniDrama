const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const Database = require('better-sqlite3');
const sharp = require('sharp');
const aiClient = require('../src/services/aiClient');
const aiConfigService = require('../src/services/aiConfigService');
const characterLibraryService = require('../src/services/characterLibraryService');
const sceneService = require('../src/services/sceneService');
const imageClient = require('../src/services/imageClient');
const imageService = require('../src/services/imageService');
const localImageService = require('../src/services/localImageService');
const provider = require('../src/services/comfyImageProvider');
const costs = require('../src/services/costEngine');
const config = require('../src/config');
const storyboardRoutes = require('../src/routes/storyboards');

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

function makeDbFixture(t) {
  const db = new Database(':memory:');
  const oldLog = console.log;
  console.log = () => {};
  try {
    require('../src/db/migrate').runMigrationsAndEnsure(db);
  } finally {
    console.log = oldLog;
  }
  db.prepare("INSERT INTO dramas(id,title,metadata) VALUES(1,'Test Drama','{\"aspect_ratio\":\"16:9\"}')").run();
  db.prepare('INSERT INTO episodes(id,drama_id,episode_number) VALUES(1,1,1)').run();
  db.prepare("INSERT INTO characters(id,drama_id,name,appearance) VALUES(1,1,'Alice','Tall woman in red coat')").run();
  db.prepare("INSERT INTO scenes(id,drama_id,location,time,prompt) VALUES(1,1,'Cafe','Night','Warm rain-soaked street cafe')").run();
  db.prepare(
    "INSERT INTO storyboards(id,episode_id,storyboard_number,characters,scene_id,image_prompt,action,result,duration) VALUES(1,1,1,'[1]',1,'Original shot prompt','Open a letter','Letter is open',5)"
  ).run();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-serial-guard-'));
  t.mock.method(config, 'loadConfig', () => ({
    storage: { local_path: root },
    style: { default_style_en: 'cinematic film still' },
  }));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  localImageService.saveConfig(db, { default_size: '256x256' });
  return { db, root };
}

async function waitForImageRow(db, id) {
  for (let i = 0; i < 200; i++) {
    const row = db.prepare('SELECT * FROM image_generations WHERE id = ?').get(id);
    if (['completed', 'failed', 'cancelled'].includes(row?.status)) return row;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Mock image task did not finish');
}

async function mockComfyServer(t) {
  const png = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#335577' } }).png().toBuffer();
  const graphs = [];
  const info = {};
  for (const key of provider.KEYS) {
    for (const node of Object.values(provider.loadTemplate(key).workflow)) {
      info[node.class_type] = { input: { required: {} } };
    }
  }
  info.LoadImage = { input: { required: {} } };
  info.LoraLoaderModelOnly = { input: { required: {} } };
  info.ImageScaleToTotalPixels = { input: { required: {} } };
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const send = (value) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(value));
    };
    if (req.url === '/object_info') return send(info);
    if (req.url === '/upload/image') return send({ name: 'uploaded.png', subfolder: 'input' });
    if (req.url === '/prompt') {
      graphs.push(JSON.parse(body).prompt);
      return send({ prompt_id: 'mock-' + graphs.length, node_errors: {} });
    }
    if (req.url.startsWith('/history/')) {
      return send({
        [req.url.slice('/history/'.length)]: {
          status: {
            completed: true,
            status_str: 'success',
            messages: [
              ['execution_start', { timestamp: 1000 }],
              ['execution_success', { timestamp: 2000 }],
            ],
          },
          outputs: { '8': { images: [{ filename: 'result.png', type: 'output' }] } },
        },
      });
    }
    if (req.url === '/queue') return send({ queue_pending: [], queue_running: [] });
    if (req.url.startsWith('/view?')) return res.end(png);
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  return { base: 'http://127.0.0.1:' + srv.address().port, graphs };
}

test('aiClient forwards settings.reasoning_effort only for non-DeepSeek OpenAI-compatible configs', async (t) => {
  const { db } = makeDbFixture(t);
  const receivedBodies = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + srv.address().port;

  // 1) 非 DeepSeek 且配置 reasoning_effort=none
  const cfgA = aiConfigService.createConfig(db, noopLog, {
    service_type: 'text',
    name: 'Local Strata',
    provider: 'openai',
    api_protocol: 'openai',
    base_url: baseUrl,
    api_key: 'strata-local',
    endpoint: '/chat/completions',
    model: ['strata-model'],
    default_model: 'strata-model',
    is_default: true,
    settings: JSON.stringify({ reasoning_effort: 'none' }),
  });
  const replyA = await aiClient.generateText(db, noopLog, 'text', 'hi', 'sys', {
    config_id: cfgA.id,
    max_tokens: 32,
    skipContentMode: true,
  });
  assert.equal(replyA, 'OK');
  assert.equal(receivedBodies[0].reasoning_effort, 'none');

  // 2) 非 DeepSeek 且未配置 settings
  const cfgB = aiConfigService.createConfig(db, noopLog, {
    service_type: 'text',
    name: 'Plain OpenAI',
    provider: 'openai',
    api_protocol: 'openai',
    base_url: baseUrl,
    api_key: 'k',
    endpoint: '/chat/completions',
    model: ['plain-model'],
    default_model: 'plain-model',
    settings: null,
  });
  await aiClient.generateText(db, noopLog, 'text', 'hi', 'sys', {
    config_id: cfgB.id,
    max_tokens: 32,
    skipContentMode: true,
  });
  assert.equal('reasoning_effort' in receivedBodies[1], false);

  // 3) DeepSeek 官方配置走 deepseek 专用规则，不透传 reasoning_effort: 'none'
  const cfgC = aiConfigService.createConfig(db, noopLog, {
    service_type: 'text',
    name: 'DeepSeek Official',
    provider: 'deepseek',
    api_protocol: 'openai',
    base_url: baseUrl,
    api_key: 'k',
    endpoint: '/chat/completions',
    model: ['deepseek-flash'],
    default_model: 'deepseek-flash',
    settings: JSON.stringify({ deepseek_thinking: 'disabled', reasoning_effort: 'none' }),
  });
  await aiClient.generateText(db, noopLog, 'text', 'hi', 'sys', {
    config_id: cfgC.id,
    max_tokens: 32,
    skipContentMode: true,
  });
  assert.deepEqual(receivedBodies[2].thinking, { type: 'disabled' });
  assert.equal('reasoning_effort' in receivedBodies[2], false);

  // 4) streamGenerateText 同样透传 reasoning_effort
  await aiClient.streamGenerateText(db, noopLog, 'text', 'hi', 'sys', {
    model: 'strata-model',
    max_tokens: 32,
    skipContentMode: true,
  }, () => {});
  assert.equal(receivedBodies[3].reasoning_effort, 'none');
});

test('character generation skips text AI and leaves polished_prompt empty when skip_ai_polish is true', async (t) => {
  const { db } = makeDbFixture(t);
  let aiCalls = 0;
  let captured = null;
  t.mock.method(aiClient, 'generateText', async () => {
    aiCalls++;
    throw new Error('Should not call text AI');
  });
  t.mock.method(imageClient, 'createAndGenerateImage', (_db, _log, opts) => {
    captured = opts;
    return { id: 101, task_id: 't-char' };
  });

  const out = await characterLibraryService.generateCharacterFourViewImage(
    db, noopLog, { style: { default_style_en: 'cinematic film still' } }, 1, undefined, undefined, { skip_ai_polish: true }
  );
  assert.equal(out.ok, true);
  assert.equal(aiCalls, 0);
  assert.match(captured.prompt, /Tall woman in red coat/);
  const row = db.prepare('SELECT polished_prompt FROM characters WHERE id = 1').get();
  assert.equal(row.polished_prompt, null);
});

test('scene single and four-view generation skip text AI and leave polished_prompt fields empty when skip_ai_polish is true', async (t) => {
  const { db } = makeDbFixture(t);
  let aiCalls = 0;
  const captured = [];
  t.mock.method(aiClient, 'generateText', async () => {
    aiCalls++;
    throw new Error('Should not call text AI');
  });
  t.mock.method(imageClient, 'createAndGenerateImage', (_db, _log, opts) => {
    captured.push(opts);
    return { id: 100 + captured.length, task_id: 't-scene-' + captured.length };
  });

  const outSingle = await sceneService.generateSceneSingleImage(
    db, noopLog, { style: { default_style_en: 'cinematic film still' } }, 1, undefined, undefined, { skip_ai_polish: true }
  );
  const outQuad = await sceneService.generateSceneFourViewImage(
    db, noopLog, { style: { default_style_en: 'cinematic film still' } }, 1, undefined, undefined, { skip_ai_polish: true }
  );
  assert.equal(outSingle.ok, true);
  assert.equal(outQuad.ok, true);
  assert.equal(aiCalls, 0);
  assert.match(captured[0].prompt, /Warm rain-soaked street cafe/);
  assert.match(captured[1].prompt, /Warm rain-soaked street cafe/);
  const row = db.prepare('SELECT polished_prompt, polished_prompt_single FROM scenes WHERE id = 1').get();
  assert.equal(row.polished_prompt, null);
  assert.equal(row.polished_prompt_single, null);
});

test('local quad-grid storyboard skips buildQuadGridPrompt when skip_ai_polish is true', async (t) => {
  const { db } = makeDbFixture(t);
  const mock = await mockComfyServer(t);
  costs.saveSettings(db, { comfy_url: mock.base });
  let gridCalls = 0;
  t.mock.method(imageService, 'buildQuadGridPrompt', async () => {
    gridCalls++;
    throw new Error('Should not call grid prompt builder');
  });

  const rec = imageService.create(db, noopLog, {
    drama_id: 1,
    storyboard_id: 1,
    frame_type: 'quad_grid',
    prompt: 'Direct prebuilt grid prompt.',
    image_model_key: 'local:qwen-image-2.1',
    skip_ai_polish: true,
  });
  const row = await waitForImageRow(db, rec.id);
  assert.equal(row.status, 'completed', row.error_msg);
  assert.equal(gridCalls, 0);
  assert.match(mock.graphs[0]['5'].inputs.prompt, /Direct prebuilt grid prompt\./);
});

test('cloud imageService.processImageGeneration skips Step 3.5 AI polish and snapshot when skip_ai_polish is true', async (t) => {
  const { db } = makeDbFixture(t);
  aiConfigService.createConfig(db, noopLog, {
    service_type: 'text',
    name: 'Local Text',
    provider: 'openai',
    base_url: 'http://127.0.0.1:8080/v1',
    api_key: 'strata-local',
    model: ['m'],
    default_model: 'm',
    is_default: true,
  });
  const cloudCfg = aiConfigService.createConfig(db, noopLog, {
    service_type: 'storyboard_image',
    name: 'Mock Cloud Image',
    provider: 'openai',
    base_url: 'http://127.0.0.1:1',
    api_key: 'mock-key',
    model: ['mock-img'],
    default_model: 'mock-img',
    is_default: true,
  });
  let aiCalls = 0;
  let capturedPrompt = '';
  t.mock.method(aiClient, 'generateText', async () => {
    aiCalls++;
    throw new Error('Should not call text AI in Step 3.5');
  });
  t.mock.method(imageClient, 'callImageApi', async (_db, _log, opts) => {
    capturedPrompt = opts.prompt;
    return { error: 'mock stop after step 3.5' };
  });

  const rec = imageService.create(db, noopLog, {
    drama_id: 1,
    storyboard_id: 1,
    image_model_key: `cloud:${cloudCfg.id}:mock-img`,
    prompt: 'Original shot prompt',
    skip_ai_polish: true,
  });
  const row = await waitForImageRow(db, rec.id);
  assert.equal(row.status, 'failed');
  assert.equal(row.error_msg, 'mock stop after step 3.5');
  assert.equal(aiCalls, 0);
  assert.match(capturedPrompt, /Original shot prompt/);
});

test('storyboards.polishPrompt awaits continuity_snapshot when sync_snapshot is true', async (t) => {
  const { db } = makeDbFixture(t);
  let callIndex = 0;
  t.mock.method(aiClient, 'generateText', async () => {
    callIndex++;
    if (callIndex === 1) return 'Polished static single-frame prompt for shot one.';
    await new Promise((r) => setTimeout(r, 60));
    return '{"location":"Cafe","characters":["Alice"]}';
  });

  let statusCode = null;
  let payload = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(body) { payload = body; return this; },
  };
  const handlers = storyboardRoutes(db, noopLog);
  await handlers.polishPrompt({ params: { id: '1' }, body: { sync_snapshot: true } }, res);

  assert.equal(statusCode, 200);
  assert.equal(payload.data.polished_prompt, 'Polished static single-frame prompt for shot one.');
  assert.equal(callIndex, 2);
  const row = db.prepare('SELECT polished_prompt, continuity_snapshot FROM storyboards WHERE id = 1').get();
  assert.equal(row.polished_prompt, 'Polished static single-frame prompt for shot one.');
  assert.equal(row.continuity_snapshot, '{"location":"Cafe","characters":["Alice"]}');
});

test('aiClient serializes concurrent requests to local loopback endpoints', async (t) => {
  const { db } = makeDbFixture(t);
  let inFlight = 0;
  let maxInFlight = 0;
  const srv = http.createServer(async (req, res) => {
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    await new Promise((r) => setTimeout(r, 50));
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
    inFlight--;
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + srv.address().port;

  const cfgLocal = aiConfigService.createConfig(db, noopLog, {
    service_type: 'text',
    name: 'Local Serial Mock',
    provider: 'openai',
    api_protocol: 'openai',
    base_url: baseUrl,
    api_key: 'strata-local',
    endpoint: '/chat/completions',
    model: ['m-local'],
    default_model: 'm-local',
    is_default: true,
  });

  const results = await Promise.all([
    aiClient.generateText(db, noopLog, 'text', '1', 'sys', { config_id: cfgLocal.id, skipContentMode: true }),
    aiClient.generateText(db, noopLog, 'text', '2', 'sys', { config_id: cfgLocal.id, skipContentMode: true }),
    aiClient.generateText(db, noopLog, 'text', '3', 'sys', { config_id: cfgLocal.id, skipContentMode: true }),
  ]);

  assert.deepEqual(results, ['OK', 'OK', 'OK']);
  assert.equal(maxInFlight, 1);
});

test('aiClient uses high reasoning_effort on long tasks, auto-downgrades short tasks to none, and honors explicit override', async (t) => {
  const { db } = makeDbFixture(t);
  const receivedBodies = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + srv.address().port;

  const cfgHigh = aiConfigService.createConfig(db, noopLog, {
    service_type: 'text',
    name: 'Local Strata High',
    provider: 'openai',
    api_protocol: 'openai',
    base_url: baseUrl,
    api_key: 'strata-local',
    endpoint: '/chat/completions',
    model: ['strata-high'],
    default_model: 'strata-high',
    is_default: true,
    settings: JSON.stringify({ reasoning_effort: 'high' }),
  });

  await aiClient.generateText(db, noopLog, 'text', 'long', 'sys', {
    config_id: cfgHigh.id,
    max_tokens: 1200,
    skipContentMode: true,
  });
  await aiClient.generateText(db, noopLog, 'text', 'short800', 'sys', {
    config_id: cfgHigh.id,
    max_tokens: 800,
    skipContentMode: true,
  });
  await aiClient.generateText(db, noopLog, 'text', 'short300', 'sys', {
    config_id: cfgHigh.id,
    max_tokens: 300,
    skipContentMode: true,
  });
  await aiClient.generateText(db, noopLog, 'text', 'override', 'sys', {
    config_id: cfgHigh.id,
    max_tokens: 500,
    reasoning_effort: 'high',
    skipContentMode: true,
  });

  assert.equal(receivedBodies[0].reasoning_effort, 'high');
  assert.equal(receivedBodies[1].reasoning_effort, 'none');
  assert.equal(receivedBodies[2].reasoning_effort, 'none');
  assert.equal(receivedBodies[3].reasoning_effort, 'high');
});

test('mergeExtractedCharacters blocks opposite-gender alias pollution and generic pronoun merging', () => {
  const characterGenerationService = require('../src/services/characterGenerationService');
  const merged = characterGenerationService.mergeExtractedCharacters([
    {
      name: '陈文俊',
      aliases: ['阿俊', '我'],
      role: 'main',
      appearance: '男性，十七岁高中生，短发清秀。',
      description: '陈家长子兼唯一男孩。',
      adult_profile: '成年男性体型，阴茎粗硬。',
      nsfw_level: 'explicit',
    },
    {
      name: '阿俊',
      aliases: ['雅雯', '小弟'],
      role: 'main',
      appearance: '男性，年轻大学生体型。',
      description: '弟弟。',
      nsfw_level: 'explicit',
    },
    {
      name: '雅雯',
      aliases: ['二姐', '小凤'],
      role: 'main',
      appearance: '女性，二十多岁，身材高挑窈窕，长发柔顺，职场女强人气场。',
      description: '陈文俊二姐，电视台记者。',
      nsfw_level: 'explicit',
    },
    {
      name: '林小红',
      aliases: ['我'],
      role: 'supporting',
      appearance: '女性，短发干练，常穿白衬衫。',
      description: '同学。',
      nsfw_level: 'none',
    },
  ], true);

  assert.equal(merged.length, 3);
  const jun = merged.find((c) => c.name === '陈文俊');
  const yawen = merged.find((c) => c.name === '雅雯');
  const hong = merged.find((c) => c.name === '林小红');
  assert.ok(jun && yawen && hong);
  assert.equal(characterGenerationService.inferCharacterGender(jun), 'male');
  assert.match(jun.appearance, /^男性/);
  assert.equal(characterGenerationService.inferCharacterGender(yawen), 'female');
  assert.match(yawen.appearance, /^女性/);
  assert.equal(characterGenerationService.shouldMergeNames('陈文俊', ['我'], '林小红', ['我']), false);
});

test('two-pass whole-novel character extraction reuses identical systemPrompt and novel prefix', async (t) => {
  const { db } = makeDbFixture(t);
  const characterGenerationService = require('../src/services/characterGenerationService');
  const taskService = require('../src/services/taskService');
  db.prepare('DELETE FROM characters WHERE drama_id = 1').run();
  db.prepare("UPDATE dramas SET metadata = '{\"adult_mode\":\"adult\"}' WHERE id = 1").run();
  db.prepare("UPDATE episodes SET title = '第一章 起点', description = '第一章 起点\n陈文俊和二姐陈雅雯在家对话。', script_content = '第一章 起点\n陈文俊和二姐陈雅雯在家对话。', source_title = '第一章 起点', source_content = '第一章 起点\n陈文俊和二姐陈雅雯在家对话。' WHERE id = 1").run();
  db.prepare("INSERT INTO episodes (id, drama_id, episode_number, title, description, script_content, source_title, source_content) VALUES (2, 1, 2, '第二章 相逢', '第二章 相逢\n陈雅雯去电视台工作，陈文俊在门口等待。', '第二章 相逢\n陈雅雯去电视台工作，陈文俊在门口等待。', '第二章 相逢', '第二章 相逢\n陈雅雯去电视台工作，陈文俊在门口等待。')").run();

  const captured = [];
  t.mock.method(aiClient, 'generateText', async (_db, _log, _type, userPrompt, systemPrompt, options) => {
    if (options.scene_key === 'identity_anchors') return '{}';
    captured.push({ userPrompt, systemPrompt, options });
    if (captured.length === 1) {
      return JSON.stringify([
        { name: '陈文俊', gender: 'male', aliases: ['阿俊'], role: 'main', brief: '男主，弟弟' },
        { name: '陈雅雯', gender: 'female', aliases: ['雅雯'], role: 'main', brief: '二姐，记者' },
        { name: '我', gender: 'male', aliases: [], role: 'main', brief: '代词重复' },
      ]);
    }
    if (captured.length === 2) {
      return JSON.stringify({
        name: '陈文俊',
        gender: 'male',
        aliases: ['阿俊'],
        role: 'main',
        appearance: '男性，二十岁，短发清秀，体型匀称。',
        description: '男主，陈雅雯弟弟。',
        voice_style: '清亮青年男声',
        nsfw_level: 'none',
        adult_profile: '',
      });
    }
    return JSON.stringify({
      name: '陈雅雯',
      gender: 'female',
      aliases: ['雅雯'],
      role: 'main',
      appearance: '女性，二十二岁，高挑长发，职业装。',
      description: '电视台记者，陈文俊二姐。',
      voice_style: '干练知性女声',
      nsfw_level: 'none',
      adult_profile: '',
    });
  });
  t.mock.method(characterLibraryService, 'generateCharacterPromptOnly', async () => ({ ok: true }));

  const taskId = characterGenerationService.generateCharacters(
    db,
    { app: { language: 'zh' }, style: { default_style: '写实电影感', default_image_ratio: '9:16' } },
    noopLog,
    { drama_id: 1, scope: 'drama', extract_mode: 'two_pass' }
  );
  let task = null;
  for (let i = 0; i < 400; i++) {
    task = taskService.getTask(db, taskId);
    if (task && ['completed', 'failed'].includes(task.status)) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(task.status, 'completed', task.error || task.message);
  assert.equal(captured.length, 3);
  const marker = '【全剧原文结束】';
  const getPrefix = (p) => p.slice(0, p.indexOf(marker) + marker.length);
  assert.equal(captured[1].systemPrompt, captured[0].systemPrompt);
  assert.equal(captured[2].systemPrompt, captured[0].systemPrompt);
  assert.equal(getPrefix(captured[1].userPrompt), getPrefix(captured[0].userPrompt));
  assert.equal(getPrefix(captured[2].userPrompt), getPrefix(captured[0].userPrompt));

  const result = typeof task.result === 'string' ? JSON.parse(task.result) : task.result;
  assert.equal(result.extract_mode, 'two_pass');
  assert.equal(result.count, 2);
  const chars = db.prepare('SELECT name FROM characters WHERE drama_id = 1 AND deleted_at IS NULL ORDER BY id').all();
  assert.deepEqual(chars.map((c) => c.name), ['陈文俊', '陈雅雯']);
  const links = db.prepare('SELECT COUNT(*) AS n FROM episode_characters WHERE episode_id IN (1, 2)').get();
  assert.equal(links.n, 4);
  await new Promise((r) => setTimeout(r, 20));
});

test('logger ring buffer redacts secrets, supports sinceId, and clears cleanly', () => {
  const logger = require('../src/logger');
  const { registerSecret } = require('../src/utils/redactSecrets');
  const secretToken = 'sk-test-secret-9876543210-abcdef';
  registerSecret(secretToken);

  logger.clearLogs();
  const oldConsoleLog = console.log;
  console.log = () => {};
  try {
    logger.info('first msg', { token: secretToken });
    const mid = logger.getRecentLogs();
    assert.equal(mid.logs.length, 1);
    assert.equal(mid.logs[0].line.includes(secretToken), false);
    assert.match(mid.logs[0].line, /REDACTED|\*\*\*/);
    const firstId = mid.latest_id;

    logger.warn('second msg');
    const inc = logger.getRecentLogs({ sinceId: firstId });
    assert.equal(inc.logs.length, 1);
    assert.equal(inc.logs[0].level, 'WARN');
    assert.match(inc.logs[0].msg, /second msg/);

    const cleared = logger.clearLogs();
    assert.ok(cleared.latest_id >= inc.latest_id);
    assert.equal(logger.getRecentLogs().logs.length, 0);
  } finally {
    console.log = oldConsoleLog;
  }
});
