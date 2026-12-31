const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const splitter = require('../src/utils/novelSplitter');

describe('novelSplitter', () => {
  it('parses arabic and Chinese chapter numbers', () => {
    assert.equal(splitter.parseChineseNumber('一'), 1);
    assert.equal(splitter.parseChineseNumber('十'), 10);
    assert.equal(splitter.parseChineseNumber('二十三'), 23);
    assert.equal(splitter.parseChineseNumber('四十五'), 45);
    assert.equal(splitter.parseChineseNumber('一百零五'), 105);
    assert.equal(splitter.parseChineseNumber('５１'), 51);
  });

  it('recognizes book-style headings and merges 十上/十下 into one chapter', () => {
    const h1 = splitter.detectChapterHeading('陈皮皮的斗争一');
    const h45 = splitter.detectChapterHeading('陈皮皮的斗争第45章');
    const h10a = splitter.detectChapterHeading('陈皮皮的斗争十上');
    const h10b = splitter.detectChapterHeading('陈皮皮的斗争十下');
    assert.equal(h1.chapterNo, 1);
    assert.equal(h45.chapterNo, 45);
    assert.equal(h10a.chapterNo, 10);
    assert.equal(h10b.chapterNo, 10);
    assert.equal(h10a.key, h10b.key);
    const text = ['陈皮皮的斗争一', '第一章正文。', '陈皮皮的斗争二', '第二章正文。', '陈皮皮的斗争十上', '上半段。', '陈皮皮的斗争十下', '下半段。', '陈皮皮的斗争第45章', '四十五章正文。'].join('\n');
    const chapters = splitter.splitNovelIntoChapters(text, { fallbackTitle: '全书' });
    assert.deepEqual(chapters.map((c) => c.chapterNo), [1, 2, 10, 45]);
    assert.equal(chapters[2].text, '上半段。\n下半段。');
    assert.doesNotMatch(chapters[0].text, /陈皮皮的斗争/);
  });

  it('splits long chapters at sentence boundaries and keeps all content', () => {
    const sentence = '陈皮皮沿着墙根走，心里盘算着晚上的事情。';
    const long = Array.from({ length: 80 }, (_, i) => `第${i + 1}句，${sentence}`).join('');
    const chapters = splitter.splitNovelIntoChapters(`第一章 长章\n${long}`, { fallbackTitle: '测试' });
    const chunks = splitter.buildChapterChunks(chapters, 600);
    assert.ok(chunks.length > 1);
    assert.ok(chunks.every((c) => c.chars <= 600));
    assert.ok(chunks.every((c) => c.sliceCount === chunks.length));
    const clean = (s) => String(s || '').replace(/\s+/g, '');
    assert.equal(clean(chunks.map((c) => c.text).join('')), clean(long));
    assert.match(splitter.chapterLabel(chunks[0]), /第1章《长章》·第1\//);
  });
});
