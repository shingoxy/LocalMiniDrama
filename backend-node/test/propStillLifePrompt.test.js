const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const Database = require('better-sqlite3');
const sharp = require('sharp');
const aiClient = require('../src/services/aiClient');
const promptI18n = require('../src/services/promptI18n');
const propService = require('../src/services/propService');
const propImageGenerationService = require('../src/services/propImageGenerationService');
const localImageService = require('../src/services/localImageService');
const provider = require('../src/services/comfyImageProvider');
const costs = require('../src/services/costEngine');
const config = require('../src/config');

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

function makeFixture(t) {
  const db = new Database(':memory:');
  const oldLog = console.log;
  console.log = () => {};
  try {
    require('../src/db/migrate').runMigrationsAndEnsure(db);
  } finally {
    console.log = oldLog;
  }
  const meta = JSON.stringify({
    aspect_ratio: '9:16',
    script_language: 'zh',
    adult_mode: 'adult',
    style_prompt_zh: '超写实摄影风格，8K超清细节，真实皮肤纹理，专业摄影机拍摄，RAW原片质感，人物面部毛孔清晰可见',
    style_prompt_en: 'photorealistic, ultra-detailed, 8k uhd, sharp focus, natural lighting, real skin texture, hyperrealism, professional photography, RAW photo',
  });
  db.prepare('INSERT INTO dramas(id,title,metadata) VALUES(1,?,?)').run('Prop Test', meta);
  db.prepare('INSERT INTO props(id,drama_id,name,type,description,prompt) VALUES(1,1,?,?,?,?)').run(
    '白色棉质胸罩与三角裤',
    '贴身衣物',
    '纯白素面棉质胸罩与同色三角裤',
    '正上方俯拍平铺静物商品摄影，纯白素面棉质胸罩与三角裤空衣物平整展开'
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-prop-still-'));
  t.mock.method(config, 'loadConfig', () => ({
    storage: { local_path: root },
    app: { language: 'zh' },
    style: {
      default_style_zh: '超写实摄影风格，真实皮肤纹理，人物面部毛孔清晰可见',
      default_style_en: 'photorealistic, real skin texture, RAW photo',
    },
  }));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, root };
}

async function waitForImageRow(db, taskId) {
  for (let i = 0; i < 300; i++) {
    const row = db.prepare('SELECT * FROM image_generations WHERE task_id = ?').get(taskId);
    if (row && ['completed', 'failed', 'cancelled'].includes(row.status)) return row;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Mock prop image task did not finish');
}

async function mockComfyServer(t) {
  const png = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#999999' } }).png().toBuffer();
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
    const send = (value) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(value));
    };
    if (req.url === '/object_info') return send(info);
    if (req.url === '/prompt') return send({ prompt_id: 'prop-mock-1', node_errors: {} });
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
          outputs: { '8': { images: [{ filename: 'prop.png', type: 'output' }] } },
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
  return 'http://127.0.0.1:' + srv.address().port;
}

test('stripPortraitStyleTokens removes skin/pore/portrait words while preserving photo quality tokens', () => {
  const en = 'photorealistic, ultra-detailed, 8k uhd, sharp focus, natural lighting, real skin texture, skin pores, portrait photography, hyperrealism, professional photography, RAW photo';
  const cleanEn = propImageGenerationService.stripPortraitStyleTokens(en);
  assert.doesNotMatch(cleanEn, /skin texture|skin pores|portrait photography/i);
  assert.match(cleanEn, /photorealistic/);
  assert.match(cleanEn, /8k uhd/);
  assert.match(cleanEn, /RAW photo/);

  const zh = '超写实摄影风格，8K超清细节，真实皮肤纹理，专业摄影机拍摄，RAW原片质感，人物面部毛孔清晰可见';
  const cleanZh = propImageGenerationService.stripPortraitStyleTokens(zh);
  assert.doesNotMatch(cleanZh, /皮肤纹理|毛孔/);
  assert.match(cleanZh, /超写实摄影风格/);
  assert.match(cleanZh, /RAW原片质感/);
});

test('local prop still-life generation strips real skin texture and uses flat-lay isolation instruction', async (t) => {
  const { db } = makeFixture(t);
  const base = await mockComfyServer(t);
  costs.saveSettings(db, { comfy_url: base });
  localImageService.saveConfig(db, { default_size: '512x512' });

  const taskId = propImageGenerationService.generatePropImage(db, noopLog, 1, {
    drama_id: 1,
    image_model_key: 'local:qwen-image-2.1',
  });
  const row = await waitForImageRow(db, taskId);
  assert.equal(row.status, 'completed', row.error_msg);
  const meta = JSON.parse(row.generation_metadata);
  assert.doesNotMatch(meta.compiled_prompt, /real skin texture/i);
  assert.doesNotMatch(meta.compiled_prompt, /Use references for identity/i);
  assert.match(meta.compiled_prompt, /empty unworn garments laid flat/i);
  assert.match(meta.compiled_prompt, /photorealistic/);
});

test('generatePropPromptOnly skips adult mode, uses max_tokens 2048, honors zh language, and polish prompt enforces flat-lay', async (t) => {
  const { db } = makeFixture(t);
  let captured = null;
  t.mock.method(aiClient, 'generateText', async (_db, _log, _type, userPrompt, systemPrompt, options) => {
    captured = { userPrompt, systemPrompt, options };
    return '正上方俯拍平铺静物商品摄影，纯白素面棉质胸罩与三角裤作为空衣物平整展开。';
  });

  const cfgZh = { app: { language: 'zh' }, style: { default_style_zh: '超写实摄影风格，真实皮肤纹理' } };
  const out = await propService.generatePropPromptOnly(db, noopLog, cfgZh, 1);
  assert.equal(out.ok, true);
  assert.equal(captured.options.skipContentMode, true);
  assert.equal(captured.options.max_tokens, 2048);
  assert.doesNotMatch(captured.userPrompt, /一段英文/);
  assert.match(captured.userPrompt, /一段中文/);
  // 校验 systemPrompt 中实际注入的画风行和输出格式行已剥离「真实皮肤纹理 / 人物面部毛孔」
  const styleLine = captured.systemPrompt.split('\n').find((l) => l.includes('画风风格'));
  assert.ok(styleLine);
  assert.doesNotMatch(styleLine, /真实皮肤纹理|面部毛孔/);
  assert.match(captured.systemPrompt, /超写实摄影风格, 8K超清细节, 专业摄影机拍摄, RAW原片质感 静物渲染质感/);
  assert.match(promptI18n.getPropPolishPrompt(cfgZh), /正上方俯拍平铺/);
  assert.match(promptI18n.getPropPolishPrompt({ app: { language: 'en' } }), /empty unworn garment/);
});
