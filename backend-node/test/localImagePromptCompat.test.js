const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const Database = require('better-sqlite3');
const sharp = require('sharp');
const {
  CHARACTER_CASTING_PRESETS,
  adaptLocalImagePromptForModel,
} = require('../src/utils/localImagePromptCompat');
const localImageService = require('../src/services/localImageService');
const characterLibraryService = require('../src/services/characterLibraryService');
const dramaService = require('../src/services/dramaService');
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
  db.prepare("INSERT INTO dramas(id,title,metadata) VALUES(1,'Compat Test','{\"aspect_ratio\":\"9:16\",\"adult_mode\":\"adult\"}')").run();
  db.prepare('INSERT INTO episodes(id,drama_id,episode_number) VALUES(1,1,1)').run();
  db.prepare(
    `INSERT INTO characters(id,drama_id,name,role,nsfw_level,polished_prompt,polished_prompt_sfw,polished_prompt_nsfw)
     VALUES(1,1,'陈雅玲','main','explicit','**基础设定** 证件照式平静，面部无妆感，GENDER: female only','**基础设定** 证件照式平静，面部无妆感，GENDER: female only','NSFW body GENDER: female only')`
  ).run();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-compat-'));
  t.mock.method(config, 'loadConfig', () => ({
    storage: { local_path: root },
    style: { default_style_en: 'photorealistic, hyperrealism, RAW photo' },
  }));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, root };
}

async function mockComfyServer(t) {
  const png = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#334455' } }).png().toBuffer();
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
    if (req.url === '/prompt') return send({ prompt_id: 'compat-mock-1', node_errors: {} });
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
          outputs: { '8': { images: [{ filename: 'out.png', type: 'output' }] } },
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

test('5 casting presets differ by gender, soften passport phrasing, and never affect NSFW', () => {
  assert.equal(CHARACTER_CASTING_PRESETS.female.length, 5);
  assert.equal(CHARACTER_CASTING_PRESETS.male.length, 5);
  assert.equal(new Set(CHARACTER_CASTING_PRESETS.female.map((p) => p.label)).size, 5);
  assert.equal(new Set(CHARACTER_CASTING_PRESETS.male.map((p) => p.label)).size, 5);

  const fem = adaptLocalImagePromptForModel({
    modelKey: 'local:krea2',
    purpose: 'character',
    targetSlot: 'sfw',
    prompt: '**脸部**\n证件照式平静，毛孔粗大，面部无妆感。\nGENDER: female only',
    castingPresetIndex: 2,
  });
  assert.equal(fem.castingPreset.label, '明艳大气脸');
  assert.match(fem.prompt, /CASTING VARIANT 3\/5 — 明艳大气脸/);
  assert.doesNotMatch(fem.prompt, /证件照式平静|毛孔粗大|面部无妆感|\*\*/);

  const male = adaptLocalImagePromptForModel({
    modelKey: 'local:krea2',
    purpose: 'character',
    targetSlot: 'sfw',
    prompt: '男性青年，GENDER: male only',
    castingPresetIndex: 1,
  });
  assert.equal(male.castingPreset.label, '棱角硬朗脸');

  const nsfw = adaptLocalImagePromptForModel({
    modelKey: 'local:krea2',
    purpose: 'character',
    targetSlot: 'nsfw',
    prompt: 'NSFW 锁脸图，证件照式平静，GENDER: female only',
    castingPresetIndex: 2,
  });
  assert.equal(nsfw.castingPreset, null);
  assert.doesNotMatch(nsfw.prompt, /CASTING VARIANT/);
  assert.match(nsfw.prompt, /证件照式平静/);
});

test('model-aware prompt compat injects Qwen 2.1 negatives cleanly and keeps Krea 2 negative empty', () => {
  const qwenChar = adaptLocalImagePromptForModel({
    modelKey: 'local:qwen-image-2.1',
    purpose: 'character',
    targetSlot: 'sfw',
    prompt: '### 角色\n`photorealistic`, hyperrealism, natural light',
    negativePrompt: 'extra hat, plastic skin',
  });
  assert.doesNotMatch(qwenChar.prompt, /###|`|hyperrealism/i);
  assert.match(qwenChar.prompt, /avoid waxy or plastic sheen/i);
  assert.match(qwenChar.negativePrompt, /extra hat/);
  assert.match(qwenChar.negativePrompt, /plastic skin/);
  assert.match(qwenChar.negativePrompt, /deformed hands/);
  // 去重检查：plastic skin 只应出现一次
  assert.equal((qwenChar.negativePrompt.match(/plastic skin/gi) || []).length, 1);

  const qwenProp = adaptLocalImagePromptForModel({
    modelKey: 'local:qwen-image-2.1',
    purpose: 'prop',
    prompt: 'empty unworn garment laid flat',
  });
  assert.match(qwenProp.negativePrompt, /mannequin/);
  assert.match(qwenProp.negativePrompt, /torso/);

  const qwenScene = adaptLocalImagePromptForModel({
    modelKey: 'local:qwen-image-2.1',
    purpose: 'scene',
    prompt: 'quiet hallway',
  });
  assert.match(qwenScene.negativePrompt, /human silhouette/);

  const krea = adaptLocalImagePromptForModel({
    modelKey: 'local:krea2',
    purpose: 'character',
    targetSlot: 'sfw',
    prompt: '**Title**\nplain portrait',
    negativePrompt: '',
  });
  assert.doesNotMatch(krea.prompt, /\*\*/);
  assert.equal(krea.negativePrompt, '');
});

test('localImageService persists casting preset metadata and exposes model_key + casting_label in candidate pool', async (t) => {
  const { db } = makeFixture(t);
  const base = await mockComfyServer(t);
  costs.saveSettings(db, { comfy_url: base });
  localImageService.saveConfig(db, { default_size: '1024x1024' });

  const out = await characterLibraryService.generateCharacterFourViewImage(
    db, noopLog, { app: { language: 'zh' }, style: { default_style_en: 'photorealistic' } }, 1, undefined, undefined, {
      image_model_key: 'local:krea2',
      casting_preset_index: 2,
      skip_ai_polish: true,
    }
  );
  assert.equal(out.ok, true);

  let row;
  for (let i = 0; i < 300; i++) {
    row = db.prepare('SELECT * FROM image_generations WHERE id = ?').get(out.image_generation.id);
    if (['completed', 'failed', 'cancelled'].includes(row?.status)) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(row.status, 'completed', row.error_msg);
  const meta = JSON.parse(row.generation_metadata);
  assert.equal(meta.casting_preset_index, 2);
  assert.equal(meta.casting_preset_label, '明艳大气脸');
  assert.match(meta.workflow_snapshot['5'].inputs.text, /CASTING VARIANT 3\/5 — 明艳大气脸/);

  const drama = dramaService.getDrama(db, 1);
  const cand = drama.characters[0].image_candidates[0];
  assert.equal(cand.model_key, 'local:krea2');
  assert.equal(cand.casting_label, '明艳大气脸');
});
