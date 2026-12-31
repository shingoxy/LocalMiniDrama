const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const migrate = require('../src/db/migrate');
const { resolveEpisodeSourceText } = require('../src/utils/episodeSourceText');
const characterGenerationService = require('../src/services/characterGenerationService');

function fixture(t) {
  const db = new Database(':memory:');
  migrate.runMigrationsAndEnsure(db);
  t.after(() => db.close());
  return db;
}

describe('resolveEpisodeSourceText', () => {
  it('prefers description and returns it as the only source text', () => {
    assert.equal(
      resolveEpisodeSourceText({
        description: '  NEW_DESCRIPTION  ',
        script_content: 'OLD_SCRIPT',
        source_content: 'OLD_SOURCE',
      }),
      'NEW_DESCRIPTION'
    );
  });

  it('falls back to script_content only when description is missing or blank', () => {
    assert.equal(resolveEpisodeSourceText({ description: null, script_content: 'OLD_SCRIPT' }), 'OLD_SCRIPT');
    assert.equal(resolveEpisodeSourceText({ description: '   ', script_content: 'OLD_SCRIPT' }), 'OLD_SCRIPT');
  });

  it('falls back to source_content only when both description and script_content are empty', () => {
    assert.equal(
      resolveEpisodeSourceText({ description: '', script_content: '   ', source_content: 'SOURCE_FALLBACK' }),
      'SOURCE_FALLBACK'
    );
  });

  it('returns an empty string when description, script_content and source_content are empty', () => {
    assert.equal(resolveEpisodeSourceText({}), '');
    assert.equal(resolveEpisodeSourceText(null), '');
    assert.equal(resolveEpisodeSourceText({ description: null, script_content: null, source_content: null }), '');
  });
});

describe('episode generation uses description as the sole input', () => {
  it('whole-drama character chunks contain only description when it is present', (t) => {
    const db = fixture(t);
    db.prepare('INSERT INTO dramas (id, title) VALUES (1, ?)').run('测试项目');
    db.prepare(
      'INSERT INTO episodes (drama_id, episode_number, title, description, script_content, source_content) VALUES (1, 1, ?, ?, ?, ?)'
    ).run('第一集', 'ONLY_DESCRIPTION', 'OLD_SCRIPT', 'OLD_SOURCE');

    const built = characterGenerationService.buildWholeDramaChunks(db, { id: 1, title: '测试项目', description: '' }, {});
    const joined = built.chunks.join('\n');
    assert.match(joined, /ONLY_DESCRIPTION/);
    assert.doesNotMatch(joined, /OLD_SCRIPT|OLD_SOURCE/);
  });

  it('character-to-episode linking matches names from description, not script_content/source_content', (t) => {
    const db = fixture(t);
    db.prepare('INSERT INTO dramas (id, title) VALUES (1, ?)').run('测试项目');
    const epId = Number(db.prepare(
      'INSERT INTO episodes (drama_id, episode_number, title, description, script_content, source_content) VALUES (1, 1, ?, ?, ?, ?)'
    ).run('第一集', '程小月登台。', '陈皮皮追打。', '钟凡在码头。').lastInsertRowid);
    db.prepare('INSERT INTO characters (drama_id, name) VALUES (1, ?)').run('程小月');
    db.prepare('INSERT INTO characters (drama_id, name) VALUES (1, ?)').run('陈皮皮');
    db.prepare('INSERT INTO characters (drama_id, name) VALUES (1, ?)').run('钟凡');

    characterGenerationService.linkCharactersToEpisodes(db, 1, '2026-01-01T00:00:00.000Z');
    const names = db.prepare(
      'SELECT c.name FROM episode_characters ec JOIN characters c ON c.id = ec.character_id WHERE ec.episode_id = ? ORDER BY c.name'
    ).all(epId).map((row) => row.name);
    assert.deepEqual(names, ['程小月']);
  });
});
