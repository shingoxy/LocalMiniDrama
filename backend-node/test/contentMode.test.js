const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const http = require('node:http');
const service = require('../src/services/contentModeService');
const ai = require('../src/services/aiClient');
const aiConfigService = require('../src/services/aiConfigService');
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

function fixture(t) {
  const db = new Database(':memory:');
  require('../src/db/migrate').runMigrationsAndEnsure(db);
  t.after(() => db.close());
  return db;
}

test('content mode truth table, persistence and invalid fallback', (t) => {
  const db = fixture(t);
  const insert = db.prepare('INSERT INTO dramas (id, title, metadata) VALUES (?, ?, ?)');
  insert.run(1, 'missing', '{}');
  insert.run(2, 'adult', JSON.stringify({ adult_mode: 'adult', aspect_ratio: '9:16' }));
  insert.run(3, 'inherit', JSON.stringify({ adult_mode: 'inherit' }));
  insert.run(4, 'invalid', JSON.stringify({ adult_mode: 'bogus' }));
  insert.run(5, 'broken', 'not-json');
  insert.run(6, 'standard', JSON.stringify({ adult_mode: 'standard' }));

  assert.equal(service.getGlobalDefaultMode(db), 'standard');
  assert.equal(service.getDramaMode(db, 1), 'standard');
  assert.equal(service.getDramaMode(db, 4), 'standard');
  assert.equal(service.getDramaMode(db, 5), 'standard');
  assert.equal(service.resolveEffectiveMode(db), 'standard');
  assert.equal(service.resolveEffectiveMode(db, { dramaId: 2 }), 'adult');

  assert.equal(service.updateGlobalDefaultMode(db, 'adult'), 'adult');
  assert.equal(service.getGlobalDefaultMode(db), 'adult');
  const saved = db.prepare("SELECT value FROM global_settings WHERE key = 'content_mode.adult_default'").get();
  assert.ok(saved);
  assert.equal(JSON.parse(saved.value), 'adult');

  // Explicit project mode wins over global default; inherit follows it.
  assert.equal(service.resolveEffectiveMode(db, { dramaId: 1 }), 'standard');
  assert.equal(service.resolveEffectiveMode(db, { dramaId: 2 }), 'adult');
  assert.equal(service.resolveEffectiveMode(db, { dramaId: 3 }), 'adult');
  assert.equal(service.resolveEffectiveMode(db, { dramaId: 4 }), 'standard');
  assert.equal(service.resolveEffectiveMode(db, { dramaId: 5 }), 'standard');
  assert.equal(service.resolveEffectiveMode(db, { dramaId: 6 }), 'standard');
  assert.equal(service.resolveEffectiveMode(db, { dramaId: 2, contentMode: 'standard' }), 'standard');
  assert.equal(service.resolveEffectiveMode(db, { dramaId: 6, content_mode: 'adult' }), 'adult');
  assert.equal(service.resolveEffectiveMode(db, { contentMode: 'adult' }), 'adult');

  assert.equal(service.updateGlobalDefaultMode(db, 'standard'), 'standard');
  assert.equal(service.resolveEffectiveMode(db, { dramaId: 3 }), 'standard');

  const updated = service.updateDramaContentMode(db, quiet, 2, 'inherit');
  assert.deepEqual(updated, { adult_mode: 'inherit', effective_mode: 'standard', global_default: 'standard' });
  const metadata = JSON.parse(db.prepare('SELECT metadata FROM dramas WHERE id = 2').get().metadata);
  assert.equal(metadata.adult_mode, 'inherit');
  assert.equal(metadata.aspect_ratio, '9:16', 'updating content mode must preserve other metadata');
  assert.equal(service.getDramaMode(db, 2), 'inherit');
  assert.throws(() => service.updateGlobalDefaultMode(db, 'other'), /只支持 standard 或 adult/);
  assert.throws(() => service.updateDramaContentMode(db, quiet, 2, 'other'), /只支持 inherit、standard 或 adult/);
  assert.equal(service.updateDramaContentMode(db, quiet, 999, 'adult'), null);
});

test('adult instruction is appended once to creative/translation prompts; standard and skipped paths stay byte-identical', (t) => {
  const db = fixture(t);
  db.prepare('INSERT INTO dramas (id, title, metadata) VALUES (?, ?, ?)').run(1, 'Mock', JSON.stringify({ adult_mode: 'inherit' }));
  service.updateGlobalDefaultMode(db, 'adult');
  const base = '你是编剧，保持既定格式。';
  const creative = service.applyContentModeToPrompt(db, base, { dramaId: 1 });
  assert.ok(creative.startsWith(base + '\n\n'));
  assert.equal(service.hasAdultInstruction(creative), true);
  assert.equal(creative.split('【内容模式：18+ 成人创作】').length - 1, 1);
  assert.equal(service.applyContentModeToPrompt(db, creative, { dramaId: 1 }), creative, 'must not append twice');
  assert.equal(service.applyContentModeToPrompt(db, base, { dramaId: 1, contentMode: 'standard' }), base);
  assert.equal(service.applyContentModeToPrompt(db, base, { dramaId: 1, skipContentMode: true }), base);
  assert.equal(service.applyContentModeToPrompt(db, base, { dramaId: 1, contentModePurpose: 'none' }), base);

  const english = service.applyContentModeToPrompt(db, 'Write a scene.', { dramaId: 1, contentModeLanguage: 'en' });
  assert.match(english, /\[Content Mode: Adult 18\+\]/);
  assert.equal(english.split('[Content Mode: Adult 18+]').length - 1, 1);

  const translation = service.applyContentModeToPrompt(db, 'Translate to English.', { dramaId: 1, contentModePurpose: 'translation' });
  assert.match(translation, /\[Content mode: adult translation \(18\+\)\]/);
  assert.match(translation, /preserve explicit sexual content/i);
  assert.doesNotMatch(translation, /【内容模式：18\+ 成人创作】/);

  // Translation call sites must forward the translation purpose and project.
  db.prepare('UPDATE dramas SET metadata = ? WHERE id = 1').run(JSON.stringify({ adult_mode: 'adult', media_language: 'en', script_language: 'zh' }));
  let captured = null;
  t.mock.method(ai, 'generateText', async (_db, _log, _type, _prompt, _system, options) => {
    captured = options;
    return '{"prompt":"Adult English prompt"}';
  });
  const media = require('../src/services/mediaLanguage');
  return media.translateMediaTexts(db, quiet, 1, { prompt: '中文露骨描述' }).then((result) => {
    assert.equal(result.prompt, 'Adult English prompt');
    assert.equal(captured.dramaId, 1);
    assert.equal(captured.contentModePurpose, 'translation');
  });
});

test('aiClient injects per project for generate, stream, vision and o-series and isolates concurrent projects', async (t) => {
  const db = fixture(t);
  service.updateGlobalDefaultMode(db, 'adult');
  const insert = db.prepare('INSERT INTO dramas (id, title, metadata) VALUES (?, ?, ?)');
  insert.run(1, 'inherit adult', JSON.stringify({ adult_mode: 'inherit' }));
  insert.run(2, 'forced standard', JSON.stringify({ adult_mode: 'standard' }));
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ url: req.url, body });
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'VISION OK' } }] }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  aiConfigService.createConfig(db, quiet, {
    name: 'Mock OpenAI-compatible', service_type: 'text', provider: 'openai',
    base_url: `http://127.0.0.1:${port}/v1`, api_key: 'mock-key',
    model: ['gpt-4o-mini', 'o3-mini'], default_model: 'gpt-4o-mini', is_default: true, priority: 10,
  });
  const SYS = 'BASE SYSTEM';
  const sig = '【内容模式：18+ 成人创作】';
  const count = (text, part) => text.split(part).length - 1;
  const byUser = (text) => requests.find((r) => (r.body.messages || []).some((m) => m.role === 'user' && (typeof m.content === 'string' ? m.content.endsWith(text) : m.content.some((p) => typeof p.text === 'string' && p.text.endsWith(text)))));

  assert.equal(await ai.generateText(db, quiet, 'text', 'plain', SYS, { dramaId: 1 }), 'OK');
  let req = byUser('plain');
  assert.equal(count(req.body.messages[0].content, sig), 1);
  assert.equal(req.body.messages[1].content, 'plain');

  const deltas = [];
  assert.equal(await ai.streamGenerateText(db, quiet, 'text', 'streamed', SYS, { dramaId: 1 }, (d) => deltas.push(d)), 'OK');
  req = byUser('streamed');
  assert.equal(count(req.body.messages[0].content, sig), 1);
  assert.deepEqual(deltas, ['OK']);

  assert.equal(await ai.generateTextWithVision(db, quiet, 'text', 'vision-request', SYS, { imageUrl: 'data:image/png;base64,AAAA' }, { dramaId: 1 }), 'VISION OK');
  req = byUser('vision-request');
  assert.equal(req.body.messages[0].role, 'system');
  assert.equal(count(req.body.messages[0].content, sig), 1);
  assert.equal(req.body.messages[1].content[0].text, 'vision-request');

  assert.equal(await ai.generateTextWithVision(db, quiet, 'text', 'vision-o', SYS, { imageUrl: 'data:image/png;base64,AAAA' }, { dramaId: 1, model: 'o3-mini' }), 'VISION OK');
  req = byUser('vision-o');
  assert.equal(req.body.messages.length, 1, 'o-series folds system content into the user message');
  assert.equal(req.body.messages[0].content[0].text, `${SYS}\n\n${service.getAdultModeInstruction('zh')}\n\nvision-o`);

  const [adultText, standardText] = await Promise.all([
    ai.generateText(db, quiet, 'text', 'concurrent-adult', SYS, { dramaId: 1 }),
    ai.generateText(db, quiet, 'text', 'concurrent-standard', SYS, { dramaId: 2 }),
  ]);
  assert.equal(adultText, 'OK');
  assert.equal(standardText, 'OK');
  assert.equal(count(byUser('concurrent-adult').body.messages[0].content, sig), 1);
  assert.equal(byUser('concurrent-standard').body.messages[0].content, SYS);
  assert.equal(byUser('concurrent-standard').body.messages[0].content.includes(sig), false);
});
