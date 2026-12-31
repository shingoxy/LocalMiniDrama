const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_NUM = '[0-9０-９]+|[一二三四五六七八九十百千万零〇两]+';
const BOOK_HEADING_RE = new RegExp(`^陈皮皮的斗争\\s*(?:第\\s*)?(${CN_NUM})\\s*(?:章)?\\s*([上中下])?$`);
const GENERIC_HEADING_RE = new RegExp(`^第\\s*(${CN_NUM})\\s*[章回节](?:[\\s:：、.·—-]+(.+))?$`);

function parseChineseNumber(input) {
  const s = String(input == null ? '' : input).trim();
  if (!s) return NaN;
  if (/^[0-9０-９]+$/.test(s)) return parseInt(s.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xFEE0)), 10);
  let total = 0;
  let section = 0;
  let number = 0;
  for (const ch of s) {
    if (Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) {
      number = CN_DIGITS[ch];
    } else if (ch === '十') {
      section += (number || 1) * 10;
      number = 0;
    } else if (ch === '百') {
      section += (number || 1) * 100;
      number = 0;
    } else if (ch === '千') {
      section += (number || 1) * 1000;
      number = 0;
    } else if (ch === '万') {
      total += (section + number || 1) * 10000;
      section = 0;
      number = 0;
    } else {
      return NaN;
    }
  }
  return total + section + number;
}

function detectChapterHeading(line) {
  const s = String(line == null ? '' : line).trim().replace(/[ \t\u3000]+/g, ' ');
  if (!s || s.length > 90) return null;
  let m = s.match(BOOK_HEADING_RE);
  if (m) {
    const chapterNo = parseChineseNumber(m[1]);
    if (!Number.isFinite(chapterNo)) return null;
    // 本书第十回拆成“十上/十下”两段，按同一章合并，避免把同一章拆成两章。
    return { chapterNo, part: '', title: '', rawHeading: s, key: `${chapterNo}|` };
  }
  m = s.match(GENERIC_HEADING_RE);
  if (m) {
    const chapterNo = parseChineseNumber(m[1]);
    if (!Number.isFinite(chapterNo)) return null;
    const title = String(m[2] || '').trim();
    return { chapterNo, part: '', title, rawHeading: s, key: `${chapterNo}|` };
  }
  return null;
}

function isNoiseLine(line) {
  const s = String(line == null ? '' : line).trim();
  if (!s) return false;
  if (/^《?陈皮皮的斗争》?$/.test(s)) return true;
  if (s.length <= 32 && /^陈皮皮的斗争\s*(?:续?作者)\s*[:：；;]/.test(s)) return true;
  if (s.length <= 24 && /^作者\s*[:：]/.test(s)) return true;
  return false;
}

function splitNovelIntoChapters(text, options = {}) {
  const fallbackTitle = options.fallbackTitle || '全文';
  const normalized = String(text == null ? '' : text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks = [];
  const preamble = [];
  let current = null;
  for (const rawLine of lines) {
    const s = String(rawLine || '').trim();
    if (!s) {
      if (current) current.lines.push('');
      continue;
    }
    const heading = detectChapterHeading(s);
    if (heading) {
      if (!current || current.key !== heading.key) {
        current = { ...heading, lines: [] };
        blocks.push(current);
      }
      continue;
    }
    if (isNoiseLine(s)) continue;
    if (current) current.lines.push(s);
    else preamble.push(s);
  }
  if (!blocks.length) {
    const body = preamble.join('\n').trim();
    if (body) blocks.push({ chapterNo: 1, part: '', title: fallbackTitle, rawHeading: fallbackTitle, key: '1|', lines: preamble.slice() });
  } else if (preamble.length) {
    blocks[0].lines = [...preamble, ...blocks[0].lines];
  }
  return blocks
    .map((block) => ({
      chapterNo: block.chapterNo,
      part: block.part || '',
      title: block.title || '',
      rawHeading: block.rawHeading || '',
      key: block.key,
      text: block.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    }))
    .filter((block) => block.text);
}

function splitLongToken(token, maxChars) {
  if (token.length <= maxChars) return [token];
  const pieces = [];
  let pos = 0;
  while (pos < token.length) {
    let end = Math.min(pos + maxChars, token.length);
    if (end < token.length) {
      const window = token.slice(pos, end);
      const breakAt = Math.max(window.lastIndexOf('，'), window.lastIndexOf('；'), window.lastIndexOf('：'), window.lastIndexOf('、'), window.lastIndexOf(','), window.lastIndexOf(';'));
      if (breakAt >= Math.floor(window.length * 0.5)) end = pos + breakAt + 1;
    }
    pieces.push(token.slice(pos, end));
    pos = end;
  }
  return pieces;
}

function splitTextToSlices(text, maxChars) {
  const limit = Math.max(200, Number(maxChars) || 8000);
  const paragraphs = String(text || '').split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const units = [];
  for (const para of paragraphs) {
    let tokens = para.match(/[^。！？!?…]+(?:[。！？!?…]+[”」』"）)]*)?|[。！？!?…]+/g) || [para];
    if (tokens.join('') !== para) tokens = [para];
    let seq = 0;
    for (const token of tokens) {
      for (const piece of splitLongToken(token, limit)) {
        units.push({ text: piece, join: seq === 0 ? 'para' : 'same' });
        seq++;
      }
    }
  }
  const slices = [];
  let current = '';
  for (const unit of units) {
    const sep = !current ? '' : unit.join === 'para' ? '\n\n' : '';
    if (current && current.length + sep.length + unit.text.length > limit) {
      slices.push(current);
      current = unit.text;
    } else {
      current += sep + unit.text;
    }
  }
  if (current) slices.push(current);
  return slices;
}

function buildChapterChunks(chapters, maxChars = 8000) {
  const chunks = [];
  for (const chapter of chapters || []) {
    const slices = splitTextToSlices(chapter.text, maxChars);
    for (let i = 0; i < slices.length; i++) {
      chunks.push({
        text: slices[i],
        chapterNo: chapter.chapterNo,
        part: chapter.part || '',
        title: chapter.title || '',
        key: chapter.key || `${chapter.chapterNo}|${chapter.part || ''}`,
        slice: i + 1,
        sliceCount: slices.length,
        chars: slices[i].length,
      });
    }
  }
  return chunks;
}

function chapterLabel(meta) {
  if (!meta) return '';
  const no = meta.chapterNo != null ? `第${meta.chapterNo}章` : '分片';
  const part = meta.part ? `（${meta.part}）` : '';
  const title = meta.title ? `《${meta.title}》` : '';
  const slice = meta.sliceCount > 1 ? `·第${meta.slice}/${meta.sliceCount}片` : '';
  return `${no}${part}${title}${slice}`;
}

module.exports = {
  parseChineseNumber,
  detectChapterHeading,
  splitNovelIntoChapters,
  splitTextToSlices,
  buildChapterChunks,
  chapterLabel,
};
