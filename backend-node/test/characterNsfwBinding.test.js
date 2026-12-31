const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const Database = require('better-sqlite3');
const sharp = require('sharp');
const aiClient = require('../src/services/aiClient');
const characterLibraryService = require('../src/services/characterLibraryService');
const dramaService = require('../src/services/dramaService');
const localImageService = require('../src/services/localImageService');
const provider = require('../src/services/comfyImageProvider');
const costs = require('../src/services/costEngine');
const config = require('../src/config');
const characterRoutes = require('../src/routes/characters');

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
const cfgBase = {
  app: { language: 'zh' },
  style: { default_style: '写实电影感', default_style_zh: '写实电影感', default_style_en: 'cinematic film still' },
};

function makeFixture(t) {
  const db = new Database(':memory:');
  const oldLog = console.log;
  console.log = () => {};
  try {
    require('../src/db/migrate').runMigrationsAndEnsure(db);
  } finally {
    console.log = oldLog;
  }
  db.prepare(
    "INSERT INTO dramas(id,title,metadata) VALUES(1,'Adult Binding Test','{\"aspect_ratio\":\"9:16\",\"adult_mode\":\"adult\"}')"
  ).run();
  db.prepare('INSERT INTO episodes(id,drama_id,episode_number) VALUES(1,1,1)').run();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-nsfw-bind-'));
  t.mock.method(config, 'loadConfig', () => ({
    storage: { local_path: root },
    style: { default_style_en: 'cinematic film still', default_style_zh: '写实电影感' },
  }));
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { db, root };
}

async function waitForImageRow(db, id) {
  for (let i = 0; i < 300; i++) {
    const row = db.prepare('SELECT * FROM image_generations WHERE id = ?').get(id);
    if (['completed', 'failed', 'cancelled'].includes(row?.status)) return row;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Mock image task did not finish');
}

async function mockComfyServer(t) {
  const png = await sharp({ create: { width: 1792, height: 1024, channels: 3, background: '#445566' } }).png().toBuffer();
  const graphs = [];
  const uploads = [];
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
    const body = Buffer.concat(chunks);
    const send = (value) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(value));
    };
    if (req.url === '/object_info') return send(info);
    if (req.url === '/upload/image') {
      const idx = body.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const end = body.indexOf(Buffer.from('\r\n--'), idx);
      const pngBuf = idx >= 0 && end > idx ? body.subarray(idx, end) : null;
      const meta = pngBuf ? await sharp(pngBuf).metadata() : null;
      uploads.push({ text: body.toString('latin1').slice(0, 200), width: meta?.width, height: meta?.height });
      return send({ name: `uploaded_${uploads.length}.png`, subfolder: 'input' });
    }
    if (req.url === '/prompt') {
      graphs.push(JSON.parse(body.toString()).prompt);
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
  return { base: 'http://127.0.0.1:' + srv.address().port, graphs, uploads };
}

test('SFW character prompt skips adult content injection and mirrors polished_prompt_sfw', async (t) => {
  const { db } = makeFixture(t);
  db.prepare(
    "INSERT INTO characters(id,drama_id,name,appearance,nsfw_level,adult_profile) VALUES(1,1,'陈雅雯','女性，22岁，长发，职业西装裙','explicit','成年女性露骨档案')"
  ).run();

  let captured = null;
  t.mock.method(aiClient, 'generateText', async (_db, _log, _type, userPrompt, systemPrompt, options) => {
    captured = { userPrompt, systemPrompt, options };
    return '【基础设定】\n人物基础: 女性，22岁，白衬衫西装裙。';
  });

  const out = await characterLibraryService.generateCharacterPromptOnly(db, noopLog, cfgBase, 1);
  assert.equal(out.ok, true);
  assert.equal(captured.options.skipContentMode, true);
  assert.doesNotMatch(captured.userPrompt, /成年女性露骨档案/);
  const row = db.prepare('SELECT polished_prompt, polished_prompt_sfw FROM characters WHERE id = 1').get();
  assert.equal(row.polished_prompt, out.polished_prompt);
  assert.equal(row.polished_prompt_sfw, out.polished_prompt);
});

test('NSFW character prompt rejects none, allows suggestive/explicit, and auto-generates SFW baseline first', async (t) => {
  const { db } = makeFixture(t);
  db.prepare("INSERT INTO characters(id,drama_id,name,appearance,nsfw_level,adult_profile) VALUES(1,1,'普通角色','男性，20岁，卫衣','none',NULL)").run();
  db.prepare("INSERT INTO characters(id,drama_id,name,appearance,nsfw_level,adult_profile) VALUES(2,1,'陈雅玲','女性，25岁，高挑长发，黑色风衣','suggestive','黑色蕾丝睡衣，领口敞开，展现曲线。')").run();
  db.prepare("INSERT INTO characters(id,drama_id,name,appearance,nsfw_level,adult_profile) VALUES(3,1,'陈雅雯','女性，22岁，齐肩发，白衬衫','explicit','全裸状态，自然成年女性体型。')").run();

  const rejected = await characterLibraryService.generateCharacterNsfwPromptOnly(db, noopLog, cfgBase, 1);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /none/);

  const calls = [];
  t.mock.method(aiClient, 'generateText', async (_db, _log, _type, userPrompt, systemPrompt, options) => {
    calls.push({ userPrompt, systemPrompt, options });
    if (options.skipContentMode) return '【SFW基准】女性，25岁，鹅蛋脸，乌黑长发。';
    return '【NSFW润色】保留同一张鹅蛋脸与乌黑长发，换为黑色蕾丝睡衣/全裸状态。';
  });

  // suggestive：当前 SFW 为空 -> 必须先生成 SFW，再把 SFW 基准与 adult_profile 传给 NSFW
  const outSug = await characterLibraryService.generateCharacterNsfwPromptOnly(db, noopLog, cfgBase, 2);
  assert.equal(outSug.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.skipContentMode, true);
  assert.equal(calls[1].options.contentMode, 'adult');
  assert.match(calls[1].userPrompt, /SFW基准/);
  assert.match(calls[1].userPrompt, /黑色蕾丝睡衣/);
  assert.match(outSug.polished_prompt_nsfw, /Industrial adult \(18\+\) NSFW character reference sheet/);
  assert.match(outSug.polished_prompt_nsfw, /lingerie|sensual/i);

  // explicit：同样先 SFW 再 NSFW
  const outExp = await characterLibraryService.generateCharacterNsfwPromptOnly(db, noopLog, cfgBase, 3);
  assert.equal(outExp.ok, true);
  assert.equal(calls.length, 4);
  assert.match(calls[3].userPrompt, /全裸状态/);
  assert.match(outExp.polished_prompt_nsfw, /uncensored/i);
  const rowExp = db.prepare('SELECT polished_prompt, polished_prompt_sfw, polished_prompt_nsfw FROM characters WHERE id = 3').get();
  assert.ok(rowExp.polished_prompt && rowExp.polished_prompt_sfw && rowExp.polished_prompt_nsfw);
});

test('NSFW character image uses SFW cropped portrait in edit mode, writes nsfw slot only, and respects skip_ai_polish', async (t) => {
  const { db, root } = makeFixture(t);
  const mock = await mockComfyServer(t);
  costs.saveSettings(db, { comfy_url: mock.base });
  localImageService.saveConfig(db, { default_size: 'auto' });

  // 准备角色 1 的真实 SFW 参考表图片（1792x1024）
  const sfwRel = 'characters/sfw_sheet.png';
  const sfwAbs = path.join(root, sfwRel);
  fs.mkdirSync(path.dirname(sfwAbs), { recursive: true });
  await sharp({ create: { width: 1792, height: 1024, channels: 3, background: '#336699' } }).png().toFile(sfwAbs);

  db.prepare(
    `INSERT INTO characters(id,drama_id,name,appearance,nsfw_level,adult_profile,polished_prompt,polished_prompt_sfw,image_url,local_path)
     VALUES(1,1,'陈雅玲','女性，25岁，长发','suggestive','蕾丝睡衣，半敞领口。','Industrial character reference sheet SFW','Industrial character reference sheet SFW','/static/${sfwRel}','${sfwRel}')`
  ).run();

  let aiCalls = 0;
  t.mock.method(aiClient, 'generateText', async () => {
    aiCalls++;
    throw new Error('skip_ai_polish=true must not invoke text AI');
  });

  const out = await characterLibraryService.generateCharacterFourViewImage(
    db, noopLog, cfgBase, 1, undefined, undefined, {
      image_model_key: 'local:qwen-image-2.1',
      variant: 'nsfw',
      skip_ai_polish: true,
    }
  );
  assert.equal(out.ok, true);
  const row = await waitForImageRow(db, out.image_generation.id);
  assert.equal(row.status, 'completed', row.error_msg);
  assert.equal(row.generation_mode, 'edit');
  assert.equal(aiCalls, 0);
  assert.equal(mock.uploads.length, 1);
  // 确认上传的是裁切后的左栏正脸特写（547x916，而非原始 1792x1024 设定表）
  assert.match(mock.uploads[0].text, /filename="lmd_.*\.png"/);
  assert.ok(mock.uploads[0].width > 0 && mock.uploads[0].width < 800, `expected cropped width < 800, got ${mock.uploads[0].width}`);
  assert.ok(mock.uploads[0].height > mock.uploads[0].width, `expected portrait crop, got ${mock.uploads[0].width}x${mock.uploads[0].height}`);

  const meta = JSON.parse(row.generation_metadata);
  assert.equal(meta.target_slot, 'nsfw');
  assert.equal(meta.references[0].cropped_hero_portrait, true);
  assert.match(meta.compiled_prompt, /do NOT keep the SFW clothed outfit/i);
  assert.doesNotMatch(meta.compiled_prompt, /Preserve identity, framing, spatial layout and all unmentioned objects/);

  const afterChar = db.prepare('SELECT image_url, local_path, nsfw_image_url, nsfw_local_path, polished_prompt_nsfw FROM characters WHERE id = 1').get();
  // SFW 主图完全未被覆盖，polished_prompt_nsfw 未被降级文本污染
  assert.equal(afterChar.image_url, `/static/${sfwRel}`);
  assert.equal(afterChar.local_path, sfwRel);
  assert.ok(afterChar.nsfw_local_path && afterChar.nsfw_image_url);
  assert.equal(afterChar.polished_prompt_nsfw, null);
});

test('dramaService separates SFW/NSFW candidates and exposes bound fields; storyboard auto-switches NSFW refs', (t) => {
  const { db } = makeFixture(t);
  db.prepare(
    `INSERT INTO characters(id,drama_id,name,appearance,nsfw_level,adult_profile,polished_prompt,polished_prompt_sfw,polished_prompt_nsfw,image_url,local_path,nsfw_image_url,nsfw_local_path)
     VALUES(1,1,'陈雅雯','女性，22岁','explicit','全裸档案','sfw-p','sfw-p','nsfw-p','/static/sfw.png','sfw.png','/static/nsfw.png','nsfw.png')`
  ).run();
  db.prepare(
    `INSERT INTO image_generations(id,drama_id,character_id,engine,model_key,status,image_url,local_path,generation_metadata,created_at,updated_at)
     VALUES(10,1,1,'comfyui','local:qwen-image-2.1','completed','/static/sfw_cand.png','sfw_cand.png','{"target_slot":"sfw","result_usage":"candidate"}','2026-01-01','2026-01-01')`
  ).run();
  db.prepare(
    `INSERT INTO image_generations(id,drama_id,character_id,engine,model_key,status,image_url,local_path,generation_metadata,created_at,updated_at)
     VALUES(11,1,1,'comfyui','local:qwen-image-2.1','completed','/static/nsfw_cand.png','nsfw_cand.png','{"target_slot":"nsfw","result_usage":"candidate"}','2026-01-02','2026-01-02')`
  ).run();

  const drama = dramaService.getDrama(db, 1);
  const c = drama.characters[0];
  assert.equal(c.polished_prompt_sfw, 'sfw-p');
  assert.equal(c.polished_prompt_nsfw, 'nsfw-p');
  assert.equal(c.nsfw_image_url, '/static/nsfw.png');
  assert.equal(c.nsfw_local_path, 'nsfw.png');
  assert.equal(c.image_candidate?.id, 10);
  assert.equal(c.nsfw_image_candidate?.id, 11);

  // 分镜自动参考切换：普通分镜用 SFW，NSFW 分镜用绑定 NSFW 图
  db.prepare("INSERT INTO storyboards(id,episode_id,storyboard_number,characters,image_prompt,action) VALUES(1,1,1,'[1]','她在客厅喝茶看报','端起茶杯')").run();
  db.prepare("INSERT INTO storyboards(id,episode_id,storyboard_number,characters,image_prompt,action) VALUES(2,1,2,'[1]','她全裸躺在卧室床上','褪去最后衣物')").run();

  const sfwRefs = localImageService.references(db, { drama_id: 1, storyboard_id: 1, prompt: '喝茶', generation_metadata: '{}' }, {});
  assert.equal(sfwRefs[0].source, 'sfw.png');
  const nsfwRefs = localImageService.references(db, { drama_id: 1, storyboard_id: 2, prompt: '全裸', generation_metadata: '{}' }, {});
  assert.equal(nsfwRefs[0].source, 'nsfw.png');
  assert.match(nsfwRefs[0].role, /adult character identity and body state reference/);
});

test('characters putImage updates NSFW slot without triggering SFW Seedance asset drift', (t) => {
  const { db } = makeFixture(t);
  db.prepare(
    `INSERT INTO characters(id,drama_id,name,image_url,local_path,seedance2_asset)
     VALUES(1,1,'陈雅雯','/static/sfw.png','sfw.png','{"status":"active","asset_id":"a1"}')`
  ).run();

  let statusCode = null;
  let bodyOut = null;
  const res = { status(c) { statusCode = c; return this; }, json(b) { bodyOut = b; return this; } };
  const routes = characterRoutes(db, cfgBase, noopLog, {});
  routes.putImage({ params: { id: '1' }, body: { nsfw_image_url: '/static/n1.png', nsfw_local_path: 'n1.png' } }, res);

  assert.equal(statusCode, 200);
  assert.equal(bodyOut.success, true);
  const row = db.prepare('SELECT image_url, local_path, nsfw_image_url, nsfw_local_path, seedance2_asset FROM characters WHERE id = 1').get();
  assert.equal(row.image_url, '/static/sfw.png');
  assert.equal(row.local_path, 'sfw.png');
  assert.equal(row.nsfw_image_url, '/static/n1.png');
  assert.equal(row.nsfw_local_path, 'n1.png');
  assert.equal(JSON.parse(row.seedance2_asset).status, 'active');
});

test('SFW prompt templates enforce clothed baseline without affecting NSFW templates', () => {
  const promptI18n = require('../src/services/promptI18n');
  assert.match(promptI18n.getRolePolishPrompt(cfgBase), /SFW 全衣基准铁律/);
  assert.match(promptI18n.getRoleGenerateImagePrompt(), /SFW CLOTHED BASELINE ONLY/);
  assert.match(promptI18n.getRoleNsfwPolishPrompt(cfgBase, { nsfwLevel: 'explicit' }), /裸露|裸体/);
});

test('stripContentModeLeakage removes leaked 18+ blocks from SFW prompt while keeping body and footer', () => {
  const leaked = [
    '【基础设定】\n人物基础: 女性，25岁，衬衫长裤。',
    '【内容模式：18+ 成人创作】\n\n本作品面向成年读者，所有角色均为成年人。剧情需要时可直接描写性行为。',
    '---',
    'GENDER: female only — feminine build and facial features; do not masculinize.',
  ].join('\n\n');
  const cleaned = characterLibraryService.stripContentModeLeakage(leaked);
  assert.match(cleaned, /衬衫长裤/);
  assert.match(cleaned, /---\s+GENDER: female only/);
  assert.doesNotMatch(cleaned, /内容模式：18\+/);
  assert.doesNotMatch(cleaned, /可直接描写性行为/);
});

test('generateCharacterFourViewImage strips legacy 18+ leakage on SFW path only and keeps NSFW prompt untouched', async (t) => {
  const { db } = makeFixture(t);
  const imageClient = require('../src/services/imageClient');
  const legacySfw = 'SFW body text\n\n【内容模式：18+ 成人创作】\n\n可直接描写性行为。\n\n---\n\nGENDER: female only';
  const rawNsfw = 'NSFW body text\n\n【内容模式：18+ 成人创作】\n\n保留成人描写。';
  db.prepare(
    `INSERT INTO characters(id,drama_id,name,appearance,nsfw_level,adult_profile,polished_prompt,polished_prompt_sfw,polished_prompt_nsfw)
     VALUES(1,1,'测试角色','女性，25岁','explicit','全裸档案',?,?,?)`
  ).run(legacySfw, legacySfw, rawNsfw);

  const submitted = [];
  t.mock.method(imageClient, 'createAndGenerateImage', (_db, _log, req) => {
    submitted.push(req);
    return { id: submitted.length };
  });

  const sfwOut = await characterLibraryService.generateCharacterFourViewImage(db, noopLog, cfgBase, 1, undefined, undefined, { skip_ai_polish: true });
  assert.equal(sfwOut.ok, true);
  assert.doesNotMatch(submitted[0].prompt, /内容模式：18\+/);
  assert.match(submitted[0].prompt, /SFW body text/);
  assert.match(submitted[0].prompt, /GENDER: female only/);

  const nsfwOut = await characterLibraryService.generateCharacterFourViewImage(db, noopLog, cfgBase, 1, undefined, undefined, { variant: 'nsfw', skip_ai_polish: true });
  assert.equal(nsfwOut.ok, true);
  assert.equal(submitted[1].prompt, rawNsfw);
});

test('characters.multi_seed persists 1/0/null and exposes through dramaService.getDrama', (t) => {
  const { db } = makeFixture(t);
  db.prepare("INSERT INTO characters(id,drama_id,name,role) VALUES(1,1,'主角A','main')").run();
  db.prepare("INSERT INTO characters(id,drama_id,name,role) VALUES(2,1,'配角B','supporting')").run();

  let drama = dramaService.getDrama(db, 1);
  assert.equal(drama.characters.find((c) => c.id === 1).multi_seed, null);
  assert.equal(drama.characters.find((c) => c.id === 2).multi_seed, null);

  assert.equal(characterLibraryService.updateCharacter(db, noopLog, 2, { multi_seed: 1 }).ok, true);
  assert.equal(characterLibraryService.updateCharacter(db, noopLog, 1, { multi_seed: 0 }).ok, true);
  drama = dramaService.getDrama(db, 1);
  assert.equal(drama.characters.find((c) => c.id === 1).multi_seed, 0);
  assert.equal(drama.characters.find((c) => c.id === 2).multi_seed, 1);

  assert.equal(characterLibraryService.updateCharacter(db, noopLog, 1, { multi_seed: null }).ok, true);
  drama = dramaService.getDrama(db, 1);
  assert.equal(drama.characters.find((c) => c.id === 1).multi_seed, null);
});

test('character candidate pool returns all seeds for SFW and NSFW and tracks is_selected across adopt switches', (t) => {
  const { db } = makeFixture(t);
  db.prepare(
    `INSERT INTO characters(id,drama_id,name,role,nsfw_level,image_url,local_path,nsfw_image_url,nsfw_local_path)
     VALUES(1,1,'主角A','main','explicit','/static/sfw1.png','sfw1.png','/static/nsfw1.png','nsfw1.png')`
  ).run();
  const ins = db.prepare(
    `INSERT INTO image_generations(id,drama_id,character_id,engine,model_key,status,seed,image_url,local_path,generation_metadata,created_at,updated_at)
     VALUES(?,?,1,'comfyui','local:krea2','completed',?,?,?,?,?,?)`
  );
  ins.run(101, 1, 1111, '/static/sfw1.png', 'sfw1.png', '{"target_slot":"sfw","result_usage":"selected"}', '2026-12-31T01:00:00Z', '2026-12-31T01:00:00Z');
  ins.run(102, 1, 2222, '/static/sfw2.png', 'sfw2.png', '{"target_slot":"sfw","result_usage":"candidate"}', '2026-12-31T01:01:00Z', '2026-12-31T01:01:00Z');
  ins.run(103, 1, 3333, '/static/sfw3.png', 'sfw3.png', '{"target_slot":"sfw","result_usage":"candidate"}', '2026-12-31T01:02:00Z', '2026-12-31T01:02:00Z');
  ins.run(201, 1, 4444, '/static/nsfw1.png', 'nsfw1.png', '{"target_slot":"nsfw","result_usage":"selected"}', '2026-12-31T01:03:00Z', '2026-12-31T01:03:00Z');
  ins.run(202, 1, 5555, '/static/nsfw2.png', 'nsfw2.png', '{"target_slot":"nsfw","result_usage":"candidate"}', '2026-12-31T01:04:00Z', '2026-12-31T01:04:00Z');

  let c = dramaService.getDrama(db, 1).characters[0];
  assert.deepEqual(c.image_candidates.map((x) => x.seed), [3333, 2222, 1111]);
  assert.equal(c.image_candidates.find((x) => x.id === 101).is_selected, true);
  assert.equal(c.image_candidates.find((x) => x.id === 102).is_selected, false);
  assert.deepEqual(c.nsfw_image_candidates.map((x) => x.seed), [5555, 4444]);
  assert.equal(c.nsfw_image_candidates.find((x) => x.id === 201).is_selected, true);

  // 切换到 SFW 候选 102 和 NSFW 候选 202，再切回 101，卡池总数不丢失且 is_selected 实时准确
  localImageService.adopt(db, 102);
  localImageService.adopt(db, 202, { target: 'nsfw' });
  c = dramaService.getDrama(db, 1).characters[0];
  assert.equal(c.image_candidates.length, 3);
  assert.equal(c.image_candidates.find((x) => x.id === 102).is_selected, true);
  assert.equal(c.image_candidates.find((x) => x.id === 101).is_selected, false);
  assert.equal(c.nsfw_image_candidates.length, 2);
  assert.equal(c.nsfw_image_candidates.find((x) => x.id === 202).is_selected, true);
  assert.equal(c.nsfw_image_candidates.find((x) => x.id === 201).is_selected, false);

  localImageService.adopt(db, 101);
  c = dramaService.getDrama(db, 1).characters[0];
  assert.equal(c.image_candidates.find((x) => x.id === 101).is_selected, true);
  assert.equal(c.image_candidates.find((x) => x.id === 102).is_selected, false);
});
