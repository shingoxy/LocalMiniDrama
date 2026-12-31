const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const migrate = require('../src/db/migrate');
const promptI18n = require('../src/services/promptI18n');
const aiClient = require('../src/services/aiClient');
const characterLibraryService = require('../src/services/characterLibraryService');
const characterGenerationService = require('../src/services/characterGenerationService');
const dramaService = require('../src/services/dramaService');
const taskService = require('../src/services/taskService');
const nsfw = require('../src/utils/nsfwProfile');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const cfg = { app: { language: 'zh' }, style: {} };

function fixture(t) {
  const db = new Database(':memory:');
  migrate.runMigrationsAndEnsure(db);
  t.after(() => db.close());
  return db;
}

function addDrama(db, id, title, mode) {
  db.prepare('INSERT INTO dramas (id, title, metadata) VALUES (?, ?, ?)').run(id, title, JSON.stringify({ adult_mode: mode }));
}

async function waitTask(db, taskId) {
  for (let i = 0; i < 200; i++) {
    const task = taskService.getTask(db, taskId);
    if (task && ['completed', 'failed'].includes(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('character generation task timeout');
}

describe('nsfwProfile normalization and patch rules', () => {
  it('normalizes levels, clears none, and JSON-stringifies object profiles', () => {
    assert.deepEqual(nsfw.normalizeCharacterNsfw({ nsfw_level: 'EXPLICIT', adult_profile: '  成年档案  ' }, true), {
      nsfw_level: 'explicit', adult_profile: '成年档案',
    });
    assert.deepEqual(nsfw.normalizeCharacterNsfw({ nsfw_level: 'none', adult_profile: '不该保留' }, true), {
      nsfw_level: 'none', adult_profile: null,
    });
    assert.deepEqual(nsfw.normalizeCharacterNsfw({ nsfw_level: 'bogus', adult_profile: 'x' }, true), {
      nsfw_level: 'none', adult_profile: null,
    });
    assert.deepEqual(nsfw.normalizeCharacterNsfw({ nsfw_level: 'explicit', adult_profile: { 体型: '成熟' } }, true), {
      nsfw_level: 'explicit', adult_profile: JSON.stringify({ 体型: '成熟' }, null, 2),
    });
    assert.deepEqual(nsfw.normalizeCharacterNsfw({ nsfw_level: 'explicit', adult_profile: 'x' }, false), {
      nsfw_level: 'none', adult_profile: null,
    });
  });

  it('patch only changes explicit fields and rejects invalid levels', () => {
    const base = { nsfw_level: 'suggestive', adult_profile: '旧档案' };
    assert.deepEqual(nsfw.resolveNsfwPatch(base, {}), { changed: false, nsfw_level: 'suggestive', adult_profile: '旧档案' });
    assert.deepEqual(nsfw.resolveNsfwPatch(base, { adult_profile: '新档案' }), { changed: true, nsfw_level: 'suggestive', adult_profile: '新档案' });
    assert.deepEqual(nsfw.resolveNsfwPatch(base, { nsfw_level: 'none', adult_profile: '新档案' }), { changed: true, nsfw_level: 'none', adult_profile: null });
    assert.equal(nsfw.resolveNsfwPatch(base, { nsfw_level: 'hard' }).error, 'nsfw_level 仅支持 none / suggestive / explicit');
  });
});

describe('character extraction adult-mode prompt and persistence', () => {
  it('adds adult profile requirements only in adult mode (zh/en)', () => {
    promptI18n.clearOverrideInMemory('character_extraction');
    const zhStd = promptI18n.getCharacterExtractionPrompt(cfg, { adultMode: false });
    const zhAdult = promptI18n.getCharacterExtractionPrompt(cfg, { adultMode: true });
    assert.match(zhStd, /次要角色可简化/);
    assert.doesNotMatch(zhStd, /nsfw_level/);
    assert.match(zhAdult, /【18\+ 成人档案判定（必须执行）】/);
    assert.match(zhAdult, /nsfw_level.*none \/ suggestive \/ explicit/s);
    assert.match(zhAdult, /普通互动不得抬升等级/);
    assert.match(zhAdult, /禁止补写无关情节/);
    const enStd = promptI18n.getCharacterExtractionPrompt({ app: { language: 'en' }, style: {} }, { adultMode: false });
    const enAdult = promptI18n.getCharacterExtractionPrompt({ app: { language: 'en' }, style: {} }, { adultMode: true });
    assert.doesNotMatch(enStd, /nsfw_level/);
    assert.match(enAdult, /Adult Character Profile/);
    assert.match(enAdult, /Do not infer a level from gender, role, identity, or clothing/);
  });

  it('adult project: auto-judges new characters, updates existing ones, and forces none/null for none', async (t) => {
    const db = fixture(t);
    promptI18n.clearOverrideInMemory('character_extraction');
    t.after(() => promptI18n.clearOverrideInMemory('character_extraction'));
    t.mock.method(console, 'log', () => {});
    addDrama(db, 1, '成人项目', 'adult');
    db.prepare("INSERT INTO characters (drama_id, name, role, appearance, description, nsfw_level, adult_profile, sort_order) VALUES (1, '于敏', 'main', '旧外貌', '旧简介', 'suggestive', '旧档案', 0)").run();
    const returned = [
      { name: '于敏', role: 'main', appearance: '成年女性教师形象', description: '数学教师', nsfw_level: 'explicit', adult_profile: '成年女性体检式档案：体型、性征、情欲反应、服装状态、关系阶段与叙事边界。' },
      { name: '陈皮皮', role: 'main', appearance: '成年青年足球前锋', description: '学生', nsfw_level: 'none', adult_profile: '普通互动不应生成此档案' },
      { name: '程小月', role: 'supporting', appearance: '高挑成年女性', description: '文工团演员', nsfw_level: 'suggestive', adult_profile: { 体型: '成年', 性征: '仅据剧本' } },
    ];
    const calls = [];
    t.mock.method(aiClient, 'generateText', async (_db, _log, _type, userPrompt, systemPrompt, options) => {
      if (options.scene_key === 'identity_anchors') return JSON.stringify({ color_anchors: {} });
      calls.push({ userPrompt, systemPrompt, options });
      return JSON.stringify(returned);
    });
    t.mock.method(characterLibraryService, 'generateCharacterPromptOnly', async () => ({ ok: true }));

    const taskId = characterGenerationService.generateCharacters(db, cfg, quiet, {
      drama_id: 1, outline: '第1集梗概：于敏与陈皮皮、程小月的情感冲突。', overwrite_existing: true,
    });
    const task = await waitTask(db, taskId);
    assert.equal(task.status, 'completed', task.error || 'task should complete');
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.options.max_tokens, 9000);
    assert.match(call.systemPrompt, /成人档案判定/);
    assert.match(call.userPrompt, /于敏与陈皮皮、程小月的情感冲突/);

    const rows = db.prepare("SELECT name, nsfw_level, adult_profile FROM characters WHERE drama_id = 1 AND deleted_at IS NULL ORDER BY name").all();
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    assert.equal(rows.length, 3);
    assert.equal(byName['于敏'].nsfw_level, 'explicit');
    assert.match(byName['于敏'].adult_profile, /成年女性体检式档案/);
    assert.equal(byName['陈皮皮'].nsfw_level, 'none');
    assert.equal(byName['陈皮皮'].adult_profile, null);
    assert.equal(byName['程小月'].nsfw_level, 'suggestive');
    assert.match(byName['程小月'].adult_profile, /"体型": "成年"/);
    assert.deepEqual(rows.map((r) => r.nsfw_level).sort(), ['explicit', 'none', 'suggestive']);
  });

  it('standard project: ignores AI adult fields, stores none/null, and keeps 6000 token budget', async (t) => {
    const db = fixture(t);
    promptI18n.clearOverrideInMemory('character_extraction');
    t.after(() => promptI18n.clearOverrideInMemory('character_extraction'));
    t.mock.method(console, 'log', () => {});
    addDrama(db, 2, '标准项目', 'standard');
    let captured = null;
    t.mock.method(aiClient, 'generateText', async (_db, _log, _type, userPrompt, systemPrompt, options) => {
      if (options.scene_key === 'identity_anchors') return JSON.stringify({ color_anchors: {} });
      captured = { userPrompt, systemPrompt, options };
      return JSON.stringify([{ name: '陈皮皮', role: 'main', appearance: '成年青年', description: '足球前锋', nsfw_level: 'explicit', adult_profile: '不应入库的成人档案' }]);
    });
    t.mock.method(characterLibraryService, 'generateCharacterPromptOnly', async () => ({ ok: true }));

    const taskId = characterGenerationService.generateCharacters(db, cfg, quiet, { drama_id: 2, outline: '标准剧本内容' });
    const task = await waitTask(db, taskId);
    assert.equal(task.status, 'completed', task.error || 'task should complete');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(captured);
    assert.equal(captured.options.max_tokens, 6000);
    assert.doesNotMatch(captured.systemPrompt, /nsfw_level|成人档案判定/);
    const row = db.prepare("SELECT nsfw_level, adult_profile FROM characters WHERE drama_id = 2 AND name = '陈皮皮'").get();
    assert.deepEqual(row, { nsfw_level: 'none', adult_profile: null });
  });
});

describe('character editing and API serialization', () => {
  it('validates manual edits, preserves omitted fields, clears profile on none, and serializes fields', (t) => {
    const db = fixture(t);
    addDrama(db, 3, '编辑测试', 'adult');
    const info = db.prepare("INSERT INTO characters (drama_id, name, role, appearance, description, nsfw_level, adult_profile, sort_order) VALUES (3, '胡玫', 'main', '成年女性', '前空姐', 'suggestive', '旧档案', 0)").run();
    const id = Number(info.lastInsertRowid);

    assert.equal(characterLibraryService.updateCharacter(db, quiet, id, { nsfw_level: 'hard' }).ok, false);
    assert.equal(db.prepare('SELECT nsfw_level FROM characters WHERE id = ?').get(id).nsfw_level, 'suggestive');

    assert.equal(characterLibraryService.updateCharacter(db, quiet, id, { appearance: '只改外貌' }).ok, true);
    assert.deepEqual(db.prepare('SELECT appearance, nsfw_level, adult_profile FROM characters WHERE id = ?').get(id), {
      appearance: '只改外貌', nsfw_level: 'suggestive', adult_profile: '旧档案',
    });

    assert.equal(characterLibraryService.updateCharacter(db, quiet, id, { adult_profile: '人工修订档案', nsfw_level: 'explicit' }).ok, true);
    assert.deepEqual(db.prepare('SELECT nsfw_level, adult_profile FROM characters WHERE id = ?').get(id), { nsfw_level: 'explicit', adult_profile: '人工修订档案' });

    assert.equal(characterLibraryService.updateCharacter(db, quiet, id, { nsfw_level: 'none', adult_profile: '应清空' }).ok, true);
    assert.deepEqual(db.prepare('SELECT nsfw_level, adult_profile FROM characters WHERE id = ?').get(id), { nsfw_level: 'none', adult_profile: null });

    const list = dramaService.getCharacters(db, 3);
    const target = list.find((c) => c.id === id);
    assert.ok(target, 'edited character should be returned by getCharacters');
    assert.equal(target.nsfw_level, 'none');
    assert.equal(target.adult_profile, null);
  });
});
