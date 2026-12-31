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

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const cfg = { app: { language: 'zh' }, style: {} };

function fixture(t) {
  const db = new Database(':memory:');
  migrate.runMigrationsAndEnsure(db);
  t.after(() => db.close());
  return db;
}

async function waitTask(db, taskId) {
  for (let i = 0; i < 1400; i++) {
    const task = taskService.getTask(db, taskId);
    if (task && ['completed', 'failed'].includes(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('character generation task timeout');
}

describe('whole-drama character library', () => {
  it('merges name/alias collisions and keeps the highest NSFW level and longest profile', () => {
    const merged = characterGenerationService.mergeExtractedCharacters([
      { name: '皮皮', aliases: ['陈皮皮', '妈妈'], role: 'minor', appearance: '短乱发', adult_profile: '前期只到亲吻', nsfw_level: 'suggestive' },
      { name: '陈皮皮', aliases: ['阿皮'], role: 'main', appearance: '成年青年，短乱发，肩背结实，常穿球衣。', adult_profile: '全剧成年档案，含具体场景与边界。', nsfw_level: 'explicit' },
      { name: '程小月', aliases: ['妈妈'], role: 'main', appearance: '高挑成年女性', adult_profile: '成年女性档案', nsfw_level: 'explicit' },
    ], true);
    assert.equal(merged.length, 2);
    const pipi = merged.find((m) => m.name === '皮皮');
    assert.equal(pipi.role, 'main');
    assert.equal(pipi.nsfw_level, 'explicit');
    assert.equal(pipi.adult_profile, '全剧成年档案，含具体场景与边界。');
    assert.match(pipi.appearance, /成年青年/);
    assert.ok(pipi.aliases.includes('陈皮皮'));
    assert.ok(merged.some((m) => m.name === '程小月'), 'shared generic alias 妈妈 must not collapse different people');
  });

  it('extracts once from full source text, updates existing characters, does not duplicate, and relinks without removing manual links', async (t) => {
    const db = fixture(t);
    promptI18n.clearOverrideInMemory('character_extraction');
    t.after(() => promptI18n.clearOverrideInMemory('character_extraction'));
    t.mock.method(console, 'log', () => {});
    db.prepare('INSERT INTO dramas (id, title, metadata) VALUES (1, ?, ?)').run('全剧测试', JSON.stringify({ adult_mode: 'adult' }));
    const ep1Source = '程小月追打陈皮皮。'+ '正文专属细节。'.repeat(50) + '阿福伯从旁经过。';
    const epId1 = Number(db.prepare('INSERT INTO episodes (drama_id, episode_number, title, description, script_content, source_title, source_content) VALUES (1, 1, ?, ?, ?, ?, ?)').run('一分', ep1Source, '程小月在家教子。', '第一章 一分', ep1Source).lastInsertRowid);
    const epId2 = Number(db.prepare('INSERT INTO episodes (drama_id, episode_number, title, description, script_content, source_title, source_content) VALUES (1, 2, ?, ?, ?, ?, ?)').run('重逢', '程小月与钟凡在码头见面。', '程小月与钟凡在码头见面。', '第二章 重逢', '程小月与钟凡在码头见面。').lastInsertRowid);
    const existingId = Number(db.prepare("INSERT INTO characters (drama_id, name, role, description, appearance, nsfw_level, adult_profile, sort_order) VALUES (1, '陈皮皮', 'main', '旧简介', '旧外貌', 'none', NULL, 1)").run().lastInsertRowid);
    // 人工关联必须跨自动重关联保留
    db.prepare("INSERT INTO episode_characters (episode_id, character_id, source, created_at) VALUES (?, ?, 'manual', '2026-01-01T00:00:00.000Z')").run(epId2, existingId);
    const calls = [];
    t.mock.method(aiClient, 'generateText', async (_db, _log, _type, userPrompt, systemPrompt, options) => {
      if (options.scene_key === 'identity_anchors') return '{}';
      calls.push({ userPrompt, systemPrompt, options });
      return JSON.stringify([
        { name: '皮皮', aliases: ['陈皮皮', '皮皮'], role: 'minor', appearance: '短乱发', description: '前期简介', nsfw_level: 'suggestive', adult_profile: '前期只到亲吻。' },
        { name: '陈皮皮', aliases: ['皮皮'], role: 'main', appearance: '成年青年，短乱发，肩背结实，常穿球衣。', description: '全剧主角简介', nsfw_level: 'explicit', adult_profile: '全剧成年档案：体型、性征反应、关系阶段与场景边界，仅依据原文。' },
        { name: '程小月', aliases: ['妈妈'], role: 'main', appearance: '高挑成年女性，舞者身段，素色长裙。', description: '文工团演员', nsfw_level: 'explicit', adult_profile: '成年女性档案：体型、情欲反应、服装状态与叙事边界。' },
        { name: '钟凡', aliases: [], role: 'supporting', appearance: '成熟男性，曾穿军装。', description: '齐齐父亲', nsfw_level: 'suggestive', adult_profile: '暗示档案。' },
      ]);
    });
    const promptCalls = [];
    t.mock.method(promptI18n, 'formatUserPrompt', (cfgArg, key, ...args) => {
      promptCalls.push({ key, args });
      return key === 'character_request_whole' ? args[0] : `legacy:${key}`;
    });
    t.mock.method(characterLibraryService, 'generateCharacterPromptOnly', async () => ({ ok: true }));

    const taskId = characterGenerationService.generateCharacters(db, cfg, quiet, { drama_id: 1, scope: 'drama', overwrite_existing: true });
    const task = await waitTask(db, taskId);
    assert.equal(task.status, 'completed', task.error_msg || task);
    assert.equal(calls.length, 2, '应按第一章、第二章分成两片，而不是整部原文混成一片');
    assert.equal(calls[0].options.scene_key, 'role_extraction');
    assert.match(calls[0].systemPrompt, /全剧/);
    assert.match(calls[0].systemPrompt, /aliases/);
    const allPrompts = calls.map((c) => c.userPrompt).join('\n');
    assert.match(allPrompts, /阿福伯/);
    assert.match(allPrompts, /正文专属细节/);
    assert.match(allPrompts, /第1章《一分》/);
    assert.match(allPrompts, /第2章《重逢》/);
    assert.equal(promptCalls.filter((c) => c.key === 'character_request_whole').length, 2);

    const result = typeof task.result === 'string' ? JSON.parse(task.result) : task.result;
    assert.equal(result.scope, 'drama');
    assert.equal(result.count, 3);
    assert.equal(result.chunk_count || result.chunks, 2);
    assert.equal(result.chapter_count, 2);
    assert.equal(result.linked_episode_characters, 4);
    const chars = db.prepare('SELECT * FROM characters WHERE drama_id = 1 AND deleted_at IS NULL ORDER BY id').all();
    assert.equal(chars.length, 3);
    const pipi = chars.find((c) => c.id === existingId);
    assert.equal(pipi.name, '陈皮皮');
    assert.equal(pipi.nsfw_level, 'explicit');
    assert.match(pipi.adult_profile, /全剧成年档案/);
    assert.match(pipi.appearance, /成年青年/);
    assert.ok(JSON.parse(pipi.aliases).includes('皮皮'));
    assert.equal(chars.filter((c) => c.name === '程小月' || c.name === '钟凡').length, 2);

    const links = (episodeId) => db.prepare('SELECT c.name, ec.source FROM episode_characters ec JOIN characters c ON c.id = ec.character_id WHERE ec.episode_id = ? ORDER BY c.name').all(episodeId);
    assert.deepEqual(links(epId1).map((l) => l.name), ['程小月', '陈皮皮']);
    assert.deepEqual(links(epId2).map((l) => l.name), ['程小月', '钟凡', '陈皮皮']);
    const manual = links(epId2).find((l) => l.name === '陈皮皮' && l.source === 'manual');
    assert.ok(manual);

    const apiDrama = dramaService.getDrama(db, 1);
    const apiEp = apiDrama.episodes.find((e) => e.id === epId1);
    assert.equal(apiEp.source_title, '第一章 一分');
    assert.match(apiEp.source_content, /阿福伯/);
    assert.ok(apiEp.characters.some((c) => c.name === '程小月'));
    assert.ok(apiEp.characters.every((c) => Array.isArray(c.aliases)));

    // 保存分集未提交 source 字段时不覆盖原文
    dramaService.saveEpisodes(db, quiet, 1, { episodes: [{ episode_number: 1, title: '一分', script_content: '新梗概', duration: 0 }] });
    const saved = db.prepare('SELECT source_title, source_content FROM episodes WHERE id = ?').get(epId1);
    assert.equal(saved.source_title, '第一章 一分');
    assert.match(saved.source_content, /阿福伯/);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('salvages complete character objects from a malformed array response', () => {
    const broken = '前导格式已损坏 {"broken": } {"name":"乙","role":"main","adult_profile":"正常档案"}';
    const parsed = characterGenerationService.parseCharacterExtractionList(broken, quiet);
    assert.equal(parsed.salvaged, true);
    assert.deepEqual(parsed.items.map((c) => c.name), ['乙']);
  });

  it('retries a malformed chunk response and completes when the retry is valid JSON', async (t) => {
    const db = fixture(t);
    promptI18n.clearOverrideInMemory('character_extraction');
    t.after(() => promptI18n.clearOverrideInMemory('character_extraction'));
    t.mock.method(console, 'log', () => {});
    db.prepare('INSERT INTO dramas (id, title, metadata) VALUES (1, ?, ?)').run('重试测试', JSON.stringify({ adult_mode: 'adult' }));
    db.prepare('INSERT INTO episodes (drama_id, episode_number, title, script_content, source_content) VALUES (1, 1, ?, ?, ?)').run('一分', '短剧本', '短原文');
    let attempts = 0;
    t.mock.method(aiClient, 'generateText', async (_db, _log, _type, userPrompt, _system, options) => {
      if (options.scene_key === 'identity_anchors') return '{}';
      attempts++;
      if (attempts === 1) return '抱歉，上一轮格式输出失败，没有 JSON 数组。';
      assert.match(userPrompt, /格式纠正/);
      return JSON.stringify([{ name: '陈皮皮', aliases: ['皮皮'], role: 'main', appearance: '成年青年', description: '主角', nsfw_level: 'explicit', adult_profile: '全剧成年档案' }]);
    });
    t.mock.method(promptI18n, 'formatUserPrompt', (_cfg, key, ...args) => args[0]);
    t.mock.method(characterLibraryService, 'generateCharacterPromptOnly', async () => ({ ok: true }));

    const taskId = characterGenerationService.generateCharacters(db, cfg, quiet, { drama_id: 1, scope: 'drama' });
    const task = await waitTask(db, taskId);
    assert.equal(task.status, 'completed', task.error || task.message);
    assert.equal(attempts, 2);
    const result = typeof task.result === 'string' ? JSON.parse(task.result) : task.result;
    assert.equal(result.parse_retries, 1);
    assert.equal(result.chapter_count, 1);
    assert.equal(result.count, 1);
    const row = db.prepare("SELECT name, nsfw_level, adult_profile FROM characters WHERE drama_id = 1 AND name = '陈皮皮'").get();
    assert.equal(row.nsfw_level, 'explicit');
    assert.equal(row.adult_profile, '全剧成年档案');
  });

  it('retries a transient empty AI call and completes the chunk', async (t) => {
    const db = fixture(t);
    promptI18n.clearOverrideInMemory('character_extraction');
    t.after(() => promptI18n.clearOverrideInMemory('character_extraction'));
    t.mock.method(console, 'log', () => {});
    db.prepare('INSERT INTO dramas (id, title, metadata) VALUES (1, ?, ?)').run('空响应重试', JSON.stringify({ adult_mode: 'adult' }));
    db.prepare('INSERT INTO episodes (drama_id, episode_number, title, script_content, source_content) VALUES (1, 1, ?, ?, ?)').run('一分', '短剧本', '短原文');
    let attempts = 0;
    t.mock.method(aiClient, 'generateText', async (_db, _log, _type, _user, _system, options) => {
      if (options.scene_key === 'identity_anchors') return '{}';
      attempts++;
      if (attempts === 1) throw new Error('AI 返回内容为空');
      return JSON.stringify([{ name: '程小月', aliases: ['妈妈'], role: 'main', appearance: '高挑成年女性', description: '主角母亲', nsfw_level: 'explicit', adult_profile: '全剧成年档案' }]);
    });
    t.mock.method(promptI18n, 'formatUserPrompt', (_cfg, key, ...args) => args[0]);
    t.mock.method(characterLibraryService, 'generateCharacterPromptOnly', async () => ({ ok: true }));

    const taskId = characterGenerationService.generateCharacters(db, cfg, quiet, { drama_id: 1, scope: 'drama' });
    const task = await waitTask(db, taskId);
    assert.equal(task.status, 'completed', task.error || task.message);
    assert.equal(attempts, 2);
    const row = db.prepare("SELECT nsfw_level FROM characters WHERE drama_id = 1 AND name = '程小月'").get();
    assert.equal(row.nsfw_level, 'explicit');
  });

  it('fails honestly with chunk details after parse retries are exhausted and writes raw diagnostics', async (t) => {
    const db = fixture(t);
    promptI18n.clearOverrideInMemory('character_extraction');
    t.after(() => promptI18n.clearOverrideInMemory('character_extraction'));
    t.mock.method(console, 'log', () => {});
    db.prepare('INSERT INTO dramas (id, title) VALUES (1, ?)').run('失败测试');
    db.prepare('INSERT INTO episodes (drama_id, episode_number, title, script_content) VALUES (1, 1, ?, ?)').run('一分', '短剧本');
    let attempts = 0;
    t.mock.method(aiClient, 'generateText', async () => {
      attempts++;
      return '完全不是JSON的响应，无法解析。';
    });
    t.mock.method(promptI18n, 'formatUserPrompt', (_cfg, key, ...args) => args[0]);

    const taskId = characterGenerationService.generateCharacters(db, cfg, quiet, { drama_id: 1, scope: 'drama' });
    const task = await waitTask(db, taskId);
    assert.equal(task.status, 'failed');
    assert.equal(attempts, 3);
    assert.match(task.error, /解析AI返回结果失败（第 1\/1 片[^，]*，已尝试 3 次）/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM characters WHERE drama_id = 1').get().n, 0);
    const diagMatch = String(task.error).match(/原始响应：(.*)$/);
    assert.ok(diagMatch, 'error should include diagnostic path');
    t.after(() => { try { require('fs').unlinkSync(diagMatch[1]); } catch (_) {} });
  });

  it('preserves existing manual character fields and NSFW profile by default during whole-drama re-extraction', async (t) => {
    const db = fixture(t);
    promptI18n.clearOverrideInMemory('character_extraction');
    t.after(() => promptI18n.clearOverrideInMemory('character_extraction'));
    db.prepare('INSERT INTO dramas (id, title, metadata) VALUES (1, ?, ?)').run('保留测试', JSON.stringify({ adult_mode: 'standard' }));
    db.prepare('INSERT INTO episodes (drama_id, episode_number, title, description, source_content) VALUES (1, 1, ?, ?, ?)').run('一分', '陈皮皮和程小月对话。', '陈皮皮和程小月对话。');
    const existingId = Number(db.prepare(
      "INSERT INTO characters (drama_id, name, role, description, personality, appearance, voice_style, nsfw_level, adult_profile, aliases) VALUES (1, '陈皮皮', 'main', '手工简介', '', '手工外貌', '手工音色', 'explicit', '手工成人档案', '[\"小陈\"]')"
    ).run().lastInsertRowid);
    t.mock.method(aiClient, 'generateText', async (_db, _log, _type, _user, _system, options) => {
      if (options.scene_key === 'identity_anchors') return '{}';
      return JSON.stringify([
        { name: '陈皮皮', aliases: ['皮皮'], role: 'minor', description: 'AI简介', personality: 'AI补空性格', appearance: 'AI外貌', voice_style: 'AI音色', nsfw_level: 'none', adult_profile: '' },
        { name: '程小月', aliases: [], role: 'main', description: '新角色简介', appearance: '新角色外貌' },
      ]);
    });
    t.mock.method(promptI18n, 'formatUserPrompt', (_cfg, key, ...args) => args[0]);
    t.mock.method(characterLibraryService, 'generateCharacterPromptOnly', async () => ({ ok: true }));

    const taskId = characterGenerationService.generateCharacters(db, cfg, quiet, { drama_id: 1, scope: 'drama' });
    const task = await waitTask(db, taskId);
    assert.equal(task.status, 'completed', task.error || task.message);

    const pipi = db.prepare('SELECT * FROM characters WHERE id = ?').get(existingId);
    assert.equal(pipi.role, 'main');
    assert.equal(pipi.description, '手工简介');
    assert.equal(pipi.appearance, '手工外貌');
    assert.equal(pipi.voice_style, '手工音色');
    assert.equal(pipi.personality, 'AI补空性格');
    assert.equal(pipi.nsfw_level, 'explicit');
    assert.equal(pipi.adult_profile, '手工成人档案');
    assert.deepEqual(JSON.parse(pipi.aliases).sort(), ['小陈', '皮皮'].sort());
    assert.ok(db.prepare("SELECT id FROM characters WHERE drama_id = 1 AND name = '程小月'").get());
  });
});
