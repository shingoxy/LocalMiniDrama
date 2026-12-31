const taskService = require('./taskService');
const fs = require('fs');
const path = require('path');
const aiClient = require('./aiClient');
const promptI18n = require('./promptI18n');
const contentModeService = require('./contentModeService');
const { safeParseAIJSON, extractFirstArray } = require('../utils/safeJson');
const characterLibraryService = require('./characterLibraryService');
const { mergeCfgStyleWithDrama } = require('../utils/dramaStyleMerge');
const { normalizeCharacterNsfw, parseNsfwLevel } = require('../utils/nsfwProfile');
const { splitNovelIntoChapters, buildChapterChunks, chapterLabel } = require('../utils/novelSplitter');
const { resolveEpisodeSourceText } = require('../utils/episodeSourceText');

const WHOLE_CHUNK_CHARS = 8000;
const MAX_WHOLE_CHUNKS = 400;
const WHOLE_EXTRACTION_CONCURRENCY = 1;
const ROLE_EXTRACTION_MAX_RETRIES = 2;
const TWO_PASS_MIN_CHARS = 1000;
const TWO_PASS_MAX_CHARS = 220000;

// 泛称/代词别名集合：允许展示在角色卡片中，但禁止作为跨角色合并依据，避免“我/二姐/妈妈”等把不同人物缝合
const GENERIC_PRONOUN_ALIASES = new Set([
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '她们', '它们',
  '本人', '自己', '叙述者', '旁白', '主角', '男主', '女主', '作者',
  '先生', '小姐', '女士', '老板', '老师', '医生', '护士', '司机', '服务员',
  '父亲', '母亲', '爸爸', '妈妈', '老爸', '老妈', '哥哥', '弟弟', '姐姐', '妹妹',
  '大姐', '二姐', '三姐', '小弟', '大哥', '二哥',
  'me', 'i', 'you', 'he', 'she', 'narrator',
]);

// 纯第一人称/占位名：两阶段花名册若出现此类独立条目，不作为单独角色展开总结
const PURE_PRONOUN_NAMES = new Set([
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '她们', '叙述者', '旁白', '主角', '男主', '女主',
  'me', 'i', 'you', 'he', 'she', 'narrator',
]);

function writeExtractionDiagnostic(taskID, chunkNo, text, suffix = '') {
  try {
    const { redactSecrets } = require('../utils/redactSecrets');
    const dir = path.join(__dirname, '..', '..', 'data', 'diagnostics');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `role-extraction-${taskID}-chunk${chunkNo}${suffix}.txt`);
    fs.writeFileSync(file, redactSecrets(String(text || '')), 'utf8');
    return file;
  } catch (_) {
    return null;
  }
}

/**
 * 解析角色提取响应。优先走统一 JSON 修复；整段无法修复时，尝试逐个抢救完整的平铺角色对象，
 * 避免个别未转义引号或截断导致整片角色全部丢失。
 */
function parseCharacterExtractionList(text, log) {
  let wholeError = null;
  try {
    const parsed = safeParseAIJSON(text, [], log);
    const arr = extractFirstArray(parsed) || [];
    if (Array.isArray(arr) && arr.length > 0) return { items: arr, salvaged: false };
  } catch (err) {
    wholeError = err;
  }
  const candidates = String(text || '').match(/\{[^{}]*\}/gs) || [];
  const recovered = [];
  for (const candidate of candidates) {
    try {
      const obj = safeParseAIJSON(candidate, {}, log);
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && typeof obj.name === 'string' && obj.name.trim()) {
        recovered.push(obj);
      }
    } catch (_) {}
  }
  if (recovered.length > 0) {
    log.warn('[角色生成] 整段 JSON 修复失败，已按角色对象逐个抢救', { recovered: recovered.length });
    return { items: recovered, salvaged: true };
  }
  if (wholeError) throw wholeError;
  return { items: [], salvaged: false };
}

function normKey(value) {
  return String(value == null ? '' : value).trim().toLowerCase().replace(/\s+/g, '');
}

function parseAliases(value) {
  let list = [];
  if (Array.isArray(value)) {
    list = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) list = parsed;
        else list = trimmed.split(/[,，、;；|/]+/);
      } catch (_) {
        list = trimmed.split(/[,，、;；|/]+/);
      }
    } else {
      list = trimmed.split(/[,，、;；|/]+/);
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const text = typeof item === 'string' ? item.trim().replace(/^["'“”]+|["'“”]+$/g, '') : '';
    if (!text || text.length > 40) continue;
    const key = normKey(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= 24) break;
  }
  return out;
}

function aliasKeys(name, aliases, { forMerge = false } = {}) {
  const keys = new Set();
  const nk = normKey(name);
  if (nk && !(forMerge && GENERIC_PRONOUN_ALIASES.has(nk))) keys.add(nk);
  for (const a of parseAliases(aliases)) {
    const k = normKey(a);
    if (!k) continue;
    if (forMerge && GENERIC_PRONOUN_ALIASES.has(k)) continue;
    keys.add(k);
  }
  return keys;
}

function normalizeGenderLabel(value) {
  const g = normKey(value);
  if (!g) return '';
  if (/^(male|man|boy|m|男|男性|男子|男生|少年|青年男性|成年男性)$/.test(g)) return 'male';
  if (/^(female|woman|girl|f|女|女性|女子|女生|少女|青年女性|成年女性)$/.test(g)) return 'female';
  return '';
}

function inferCharacterGender(char) {
  if (!char || typeof char !== 'object') return '';
  const explicit = normalizeGenderLabel(char.gender);
  if (explicit) return explicit;
  const fields = [char.appearance, char.adult_profile, char.description];
  for (const raw of fields) {
    const text = String(raw || '').trim();
    if (!text) continue;
    // 优先看开头明确标注的性别，避免简介里提及异性亲属导致误判
    const head = text.slice(0, 24);
    if (/^\s*(?:女|女性|少女|成年女性|年轻女性|女子|female\b|woman\b)/i.test(head)) return 'female';
    if (/^\s*(?:男|男性|少年|成年男性|年轻男性|男子|male\b|man\b)/i.test(head)) return 'male';
  }
  const appearance = String(char.appearance || '');
  const adultProfile = String(char.adult_profile || '');
  const strongText = `${appearance}\n${adultProfile}`;
  const hasFemale = /(?:成年女性|年轻女性|女性[体身]|乳房|阴蒂|阴道|窈窕|婀娜|female|woman)/i.test(strongText);
  const hasMale = /(?:成年男性|年轻男性|男性[体身]|阴茎|睾丸|龟头|阳具|男根|male|man)/i.test(strongText);
  if (hasFemale && !hasMale) return 'female';
  if (hasMale && !hasFemale) return 'male';
  const desc = String(char.description || '');
  const descMale = /(?:长子|唯一男孩|男主角|男主|男性)/.test(desc);
  const descFemale = /(?:长女|唯一女孩|女主角|女主|女性)/.test(desc);
  if (descMale && !descFemale) return 'male';
  if (descFemale && !descMale) return 'female';
  return '';
}

function shouldMergeNames(nameA, aliasesA, nameB, aliasesB, charA = null, charB = null) {
  const a = normKey(nameA);
  const b = normKey(nameB);
  if (!a || !b) return false;
  // 性别互斥锁：双方都有明确性别且相反时，绝对禁止合并（即使别名中出现对方名字）
  const gA = charA ? inferCharacterGender(charA) : '';
  const gB = charB ? inferCharacterGender(charB) : '';
  if (gA && gB && gA !== gB) return false;
  if (a === b) return true;
  if (GENERIC_PRONOUN_ALIASES.has(a) || GENERIC_PRONOUN_ALIASES.has(b)) return false;
  // 只在某一方的主名出现在另一方的非泛称别名里时合并；共享泛称别名不得跨人物误并
  return aliasKeys(nameB, aliasesB, { forMerge: true }).has(a) || aliasKeys(nameA, aliasesA, { forMerge: true }).has(b);
}

function roleRank(role) {
  const r = String(role || '').trim().toLowerCase();
  if (r === 'main' || r === '主角' || r === '主要') return 3;
  if (r === 'supporting' || r === '配角' || r === '次要') return 2;
  if (r === 'minor' || r === '龙套' || r === '次要角色') return 1;
  return 0;
}

function normalizeRole(role) {
  const r = String(role || '').trim().toLowerCase();
  if (r === 'main' || r === '主角' || r === '主要') return 'main';
  if (r === 'supporting' || r === '配角' || r === '次要') return 'supporting';
  if (r === 'minor' || r === '龙套' || r === '次要角色') return 'minor';
  return role ? String(role).trim() : null;
}

function nsfwRank(level) {
  const v = parseNsfwLevel(level) || 'none';
  return v === 'explicit' ? 3 : v === 'suggestive' ? 2 : 1;
}

function longestText(a, b) {
  const sa = typeof a === 'string' ? a.trim() : '';
  const sb = typeof b === 'string' ? b.trim() : '';
  return sb.length > sa.length ? b : a;
}

function mergeExtractedCharacters(rawList, adultMode) {
  const entries = [];
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name || '').trim();
    if (!name) continue;
    const aliases = parseAliases(raw.aliases).filter((a) => normKey(a) !== normKey(name));
    const nsfw = normalizeCharacterNsfw(raw, adultMode);
    entries.push({
      name,
      gender: inferCharacterGender(raw),
      aliases,
      role: normalizeRole(raw.role),
      description: raw.description ?? null,
      personality: raw.personality ?? null,
      appearance: raw.appearance ?? null,
      voice_style: raw.voice_style ?? null,
      nsfw_level: nsfw.nsfw_level,
      adult_profile: nsfw.adult_profile,
    });
  }

  // 固定点合并：同名，或某一方主名出现在另一方非泛称别名中且性别不冲突，视为同一角色
  const merged = [];
  for (const entry of entries) {
    const target = merged.find((m) => shouldMergeNames(entry.name, entry.aliases, m.name, m.aliases, entry, m));
    if (!target) {
      merged.push({ ...entry, aliases: [...entry.aliases] });
      continue;
    }
    if (!target.gender && entry.gender) target.gender = entry.gender;
    if (roleRank(entry.role) > roleRank(target.role)) target.role = entry.role;
    target.description = longestText(target.description, entry.description);
    target.personality = longestText(target.personality, entry.personality);
    target.appearance = longestText(target.appearance, entry.appearance);
    target.voice_style = longestText(target.voice_style, entry.voice_style);
    if (adultMode) {
      const er = nsfwRank(entry.nsfw_level);
      const tr = nsfwRank(target.nsfw_level);
      if (er > tr || (er === tr && (entry.adult_profile || '').length > (target.adult_profile || '').length)) {
        target.nsfw_level = entry.nsfw_level;
        target.adult_profile = entry.adult_profile;
      }
    }
    const names = aliasKeys(target.name, target.aliases);
    for (const alias of [entry.name, ...entry.aliases]) {
      const key = normKey(alias);
      if (!key || key === normKey(target.name) || names.has(key)) continue;
      target.aliases.push(alias);
      names.add(key);
    }
    // 合并目标可能把原先不相连的两个组连起来，再做一次收敛
    let changed = true;
    while (changed) {
      changed = false;
      let tKeys = aliasKeys(target.name, target.aliases);
      for (let i = merged.length - 1; i >= 0; i--) {
        const other = merged[i];
        if (other === target) continue;
        if (!shouldMergeNames(other.name, other.aliases, target.name, target.aliases, other, target)) continue;
        if (!target.gender && other.gender) target.gender = other.gender;
        if (roleRank(other.role) > roleRank(target.role)) target.role = other.role;
        target.description = longestText(target.description, other.description);
        target.personality = longestText(target.personality, other.personality);
        target.appearance = longestText(target.appearance, other.appearance);
        target.voice_style = longestText(target.voice_style, other.voice_style);
        if (adultMode) {
          const er = nsfwRank(other.nsfw_level);
          const tr = nsfwRank(target.nsfw_level);
          if (er > tr || (er === tr && (other.adult_profile || '').length > (target.adult_profile || '').length)) {
            target.nsfw_level = other.nsfw_level;
            target.adult_profile = other.adult_profile;
          }
        }
        for (const alias of [other.name, ...other.aliases]) {
          const key = normKey(alias);
          if (!key || key === normKey(target.name) || tKeys.has(key)) continue;
          target.aliases.push(alias);
          tKeys.add(key);
        }
        merged.splice(i, 1);
        tKeys = aliasKeys(target.name, target.aliases);
        changed = true;
      }
    }
  }

  return merged.map((m) => {
    const nsfw = normalizeCharacterNsfw(m, adultMode);
    return {
      name: m.name,
      gender: m.gender || inferCharacterGender(m),
      aliases: m.aliases.filter((a) => normKey(a) !== normKey(m.name)),
      role: m.role,
      description: m.description,
      personality: m.personality,
      appearance: m.appearance,
      voice_style: m.voice_style,
      nsfw_level: nsfw.nsfw_level,
      adult_profile: nsfw.adult_profile,
    };
  });
}

function buildWholeNovelText(db, dramaRow, req) {
  const episodes = db.prepare(
    'SELECT id, episode_number, title, script_content, description, source_title, source_content FROM episodes WHERE drama_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC'
  ).all(dramaRow.id);
  const parts = [];
  for (const ep of episodes) {
    const body = resolveEpisodeSourceText(ep);
    if (!body) continue;
    const heading = String(ep.source_title || ep.title || '').trim();
    const startsWithHeading = heading && body.slice(0, heading.length + 12).includes(heading);
    parts.push(heading && !startsWithHeading ? `【第${ep.episode_number}集 ${heading}】\n${body}` : body);
  }
  const fullText = parts.join('\n\n').trim()
    || String(req.outline || '').trim()
    || promptI18n.formatUserPrompt(
      req._cfg || {},
      'drama_info_template',
      dramaRow.title || '',
      dramaRow.description || '',
      dramaRow.genre || ''
    );
  return { fullText, episodeCount: episodes.length };
}

function shouldUseTwoPassWholeNovel(db, req, fullText) {
  const mode = String(req.extract_mode || '').trim().toLowerCase();
  if (mode === 'two_pass') return true;
  if (mode === 'chunks') return false;
  const len = String(fullText || '').length;
  if (len < TWO_PASS_MIN_CHARS || len > TWO_PASS_MAX_CHARS) return false;
  const activeCfg = aiClient.getDefaultConfig(db, 'text');
  if (!activeCfg || !activeCfg.base_url) return false;
  return aiClient.isLocalEndpointUrl(activeCfg.base_url);
}

function parseSingleCharacterObject(text, log) {
  try {
    const parsed = safeParseAIJSON(text, null, log);
    if (Array.isArray(parsed) && parsed[0] && typeof parsed[0] === 'object' && parsed[0].name) {
      return parsed[0];
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.name) {
      return parsed;
    }
  } catch (_) {}
  const list = parseCharacterExtractionList(text, log);
  if (list.items.length > 0) return list.items[0];
  throw new Error('AI 未返回有效的单角色 JSON 对象');
}

function genderLabelZh(gender) {
  if (gender === 'male') return '男';
  if (gender === 'female') return '女';
  return '未知';
}

/**
 * 两阶段全剧角色提取（适合本地 200K Strata）：
 * - 阶段 1：一次性通读全文输出去重花名册（明确性别、别名、定位、关系定位）
 * - 阶段 2：复用字节级完全相同的 systemPrompt + 原文前缀（命中 Prefix Cache），逐个角色总结完整档案
 */
async function runWholeNovelTwoPass({ db, log, taskID, dramaRow, effectiveCfg, req, adultMode, fullText, chapterCount }) {
  const style = effectiveCfg?.style?.default_style || '写实电影感';
  const imageRatio = effectiveCfg?.style?.default_image_ratio || '9:16';
  const twoPassSystemPrompt = `你是专业影视角色统筹与选角分析师，正在执行「两阶段全剧角色库提取」任务。
【全局规则】
1. 所有文字字段必须使用中文（role 仅限 main/supporting/minor，gender 仅限 male/female/unknown，nsfw_level 仅限 none/suggestive/explicit）。
2. 必须严格依据【全剧原文】中出现的事实作答，禁止张冠李戴、禁止把甲的别名或外貌写给乙、禁止编造未提及事件。
3. 只输出纯 JSON（不要 markdown 代码块、不要解释文字）。字符串值内不要出现未转义 ASCII 双引号（如需引用请用中文引号「」）。
4. 画面风格：${style}；默认画幅：${imageRatio}。`;
  // 阶段 1 与阶段 2 必须保持字节级一致的原文前缀，确保本地 Strata 命中 Prefix Cache
  const sharedNovelPrefix = `【全剧原文开始】\n${fullText}\n【全剧原文结束】\n\n`;
  let parseRetries = 0;
  let rescuedChunks = 0;

  const pass1Instruction = `【阶段 1 任务：通读全文列出全剧角色花名册】
请通读上方【全剧原文】，整理出全剧中所有有名字的重要与配角人物清单。
要求：
1. 严格去重：同一人物跨章节、改称呼、或用小名/职位出现时只列一条。
2. 第一人称「我」必须归入叙述者本人的真实姓名，禁止单独输出「我」「叙述者」「主角」等代词条目。
3. 禁止把不同人物（尤其是亲属、姐弟、情侣、同名近似词）混进同一条 aliases。aliases 中不要放「我/你/他/她/姐姐/二姐/大姐/妈妈/爸爸/老师」等泛称。
4. 准确核对每个角色的 gender（male/female/unknown），绝不能写反。
5. 只输出纯 JSON 数组，每个元素包含：
   - name: 角色标准全名（若原文无全名则用最常用称呼）
   - gender: male / female / unknown
   - aliases: 该角色确切的别名/小名/昵称数组（不含其他角色名字，不含泛称代词）
   - role: main / supporting / minor
   - brief: 一句话身份与关键关系（如：男主，高二学生，陈雅玲与陈雅雯的弟弟）`;

  taskService.updateTaskStatus(db, taskID, 'processing', 5, '阶段 1/2：正在通读全文整理角色花名册...');
  log.info('[两阶段角色提取] 开始阶段 1 通读全文整理花名册', {
    task_id: taskID,
    drama_id: dramaRow.id,
    text_chars: fullText.length,
    adult_mode: adultMode,
  });

  let rosterRaw = null;
  let lastPass1Err = null;
  let lastPass1Text = '';
  for (let attempt = 0; attempt <= ROLE_EXTRACTION_MAX_RETRIES; attempt++) {
    const retryNote = attempt > 0
      ? '\n\n【格式纠正】上一次输出无法解析为有效 JSON 数组。请只输出严格 JSON 数组，以 [ 开头、以 ] 结尾，不要解释文字或代码块。'
      : '';
    try {
      const text = await aiClient.generateText(db, log, 'text', sharedNovelPrefix + pass1Instruction + retryNote, twoPassSystemPrompt, {
        scene_key: 'role_extraction',
        model: req.model || undefined,
        dramaId: dramaRow.id,
        contentMode: req.content_mode ?? req.contentMode ?? undefined,
        temperature: 0.2,
        // 提高预算以兼容 high 思考模式，避免长剧花名册末尾角色被截断
        max_tokens: 8192,
        silence_timeout_ms: 300000,
      });
      lastPass1Text = String(text || '');
      const parsed = parseCharacterExtractionList(lastPass1Text, log);
      if (!parsed.items.length) throw new Error('阶段 1 返回的花名册为空');
      if (parsed.salvaged) rescuedChunks++;
      rosterRaw = parsed.items;
      break;
    } catch (err) {
      lastPass1Err = err;
      parseRetries += attempt > 0 ? 1 : 0;
      log.warn('[两阶段角色提取] 阶段 1 失败，准备重试', { task_id: taskID, attempt: attempt + 1, error: err.message });
      if (attempt < ROLE_EXTRACTION_MAX_RETRIES) {
        taskService.updateTaskStatus(db, taskID, 'processing', 8, `阶段 1 花名册异常，正在重试（第 ${attempt + 1} 次）...`);
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
  }

  if (!rosterRaw) {
    const diagPath = writeExtractionDiagnostic(taskID, 0, lastPass1Text || String(lastPass1Err?.message || ''), '-pass1');
    const fatalError = `两阶段角色提取阶段 1 失败（已尝试 ${ROLE_EXTRACTION_MAX_RETRIES + 1} 次）：${lastPass1Err ? lastPass1Err.message : '未知错误'}${diagPath ? '；原始响应：' + diagPath : ''}`;
    log.error('[两阶段角色提取] 阶段 1 永久失败', { task_id: taskID, error: fatalError, diagnostic: diagPath });
    taskService.updateTaskStatus(db, taskID, 'failed', 0, fatalError);
    taskService.updateTaskError(db, taskID, fatalError);
    return { failed: true, fatalError };
  }

  const dedupedRoster = mergeExtractedCharacters(
    rosterRaw
      .filter((item) => item && typeof item === 'object' && String(item.name || '').trim())
      .filter((item) => !PURE_PRONOUN_NAMES.has(normKey(item.name)))
      .map((item) => ({
        ...item,
        description: item.brief || item.description || '',
      })),
    false
  );

  if (!dedupedRoster.length) {
    const fatalError = '两阶段角色提取阶段 1 去重后未得到有效角色';
    taskService.updateTaskStatus(db, taskID, 'failed', 0, fatalError);
    taskService.updateTaskError(db, taskID, fatalError);
    return { failed: true, fatalError };
  }

  log.info('[两阶段角色提取] 阶段 1 花名册完成', {
    task_id: taskID,
    drama_id: dramaRow.id,
    count: dedupedRoster.length,
    characters: dedupedRoster.map((r) => `${r.name}(${genderLabelZh(r.gender)})`).join('、'),
  });
  taskService.updateTaskStatus(
    db,
    taskID,
    'processing',
    25,
    `阶段 1 完成（共 ${dedupedRoster.length} 个角色），开始逐个总结...`
  );

  const allRaw = [];
  for (let idx = 0; idx < dedupedRoster.length; idx++) {
    const target = dedupedRoster[idx];
    const otherNames = dedupedRoster
      .filter((_, j) => j !== idx)
      .map((r) => `${r.name}(${genderLabelZh(r.gender)})`)
      .join('、');
    const adultFieldsInstruction = adultMode
      ? `
   - nsfw_level: 严格依据该角色本人在【全剧原文】中的全部实际内容取最高等级（none / suggestive / explicit）
   - adult_profile: nsfw_level 为 none 时填空字符串 ""；否则写 150-300 字中文全剧成人档案（成年体型与性征、情欲反应与敏感点、服装或裸露状态、与相关角色的关系与阶段、叙事边界；未提及写「未提及」，严禁编造）`
      : '';
    const pass2Instruction = `【阶段 2 任务：单独总结指定角色 ${idx + 1}/${dedupedRoster.length}】
本次**只输出**下面这一个角色的完整 JSON 对象（不要输出其他角色，不要数组包裹外层解释文字）：
- 目标角色：${target.name}
- 已确认性别：${genderLabelZh(target.gender)}（${target.gender || 'unknown'}）
- 已知别名：${target.aliases.length ? target.aliases.join('、') : '无'}
- 角色定位：${target.role || 'supporting'}
- 身份线索：${target.description || '见原文'}
- 其他已识别角色（严禁混淆或合并外貌/别名）：${otherNames || '无'}

请严格结合上方【全剧原文】中关于「${target.name}」的全部描写，输出单个 JSON 对象，字段如下：
   - name: 固定为 "${target.name}"
   - gender: male / female / unknown（须与原文一致）
   - aliases: 该角色确切的别名/小名数组（排除泛称代词和其他角色姓名）
   - role: main / supporting / minor
   - appearance: 100-200 字中文外貌描述（**必须以「男性，」或「女性，」开头**；包含年龄、体型、五官、发型、日常服装风格；不含场景背景）
   - description: 60-120 字中文人物简介、性格与关键关系
   - voice_style: 音色与说话风格（如原文未体现则合理简述，15-30字）${adultFieldsInstruction}`;

    const pct = 25 + Math.round((idx / dedupedRoster.length) * 50);
    taskService.updateTaskStatus(
      db,
      taskID,
      'processing',
      pct,
      `阶段 2/2：正在总结角色 ${idx + 1}/${dedupedRoster.length}「${target.name}」...`
    );
    log.info(`[两阶段角色提取] 阶段 2 开始总结（${idx + 1}/${dedupedRoster.length}）`, {
      task_id: taskID,
      name: target.name,
      gender: target.gender || 'unknown',
    });

    let charObj = null;
    for (let attempt = 0; attempt <= ROLE_EXTRACTION_MAX_RETRIES; attempt++) {
      const retryNote = attempt > 0
        ? '\n\n【格式纠正】请只输出一个合法 JSON 对象，以 { 开头、以 } 结尾，不要解释文字或代码块。'
        : '';
      try {
        const text = await aiClient.generateText(db, log, 'text', sharedNovelPrefix + pass2Instruction + retryNote, twoPassSystemPrompt, {
          scene_key: 'role_extraction',
          model: req.model || undefined,
          dramaId: dramaRow.id,
          contentMode: req.content_mode ?? req.contentMode ?? undefined,
          temperature: attempt === 0 ? 0.3 : 0.15,
          max_tokens: adultMode ? 4096 : 2500,
          silence_timeout_ms: 180000,
        });
        charObj = parseSingleCharacterObject(String(text || ''), log);
        break;
      } catch (err) {
        if (attempt < ROLE_EXTRACTION_MAX_RETRIES) parseRetries++;
        log.warn('[两阶段角色提取] 单角色总结异常，准备重试', {
          task_id: taskID,
          name: target.name,
          attempt: attempt + 1,
          error: err.message,
        });
        if (attempt < ROLE_EXTRACTION_MAX_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
        }
      }
    }

    if (charObj) {
      // 保底继承阶段 1 的标准名与明确性别，避免局部飘移
      allRaw.push({
        ...charObj,
        name: target.name,
        gender: charObj.gender || target.gender || '',
        aliases: parseAliases([...(target.aliases || []), ...(parseAliases(charObj.aliases) || [])])
          .filter((a) => normKey(a) !== normKey(target.name)),
      });
      log.info(`[两阶段角色提取] 阶段 2 完成（${idx + 1}/${dedupedRoster.length}）`, {
        task_id: taskID,
        name: target.name,
        nsfw_level: charObj.nsfw_level || 'none',
      });
    } else {
      log.warn('[两阶段角色提取] 单角色重试耗尽，回退保留花名册条目', {
        task_id: taskID,
        name: target.name,
      });
      allRaw.push({
        name: target.name,
        gender: target.gender || '',
        aliases: target.aliases || [],
        role: target.role || 'supporting',
        description: target.description || '',
        appearance: '',
        voice_style: '',
        nsfw_level: 'none',
        adult_profile: '',
      });
    }
  }

  return {
    failed: false,
    allRaw,
    chunkCount: 1 + dedupedRoster.length,
    chapterCount,
    parseRetries,
    rescuedChunks,
    extractMode: 'two_pass',
  };
}

function buildEpisodeFallbackChapters(episodes) {
  const chapters = [];
  for (const ep of episodes) {
    const body = resolveEpisodeSourceText(ep);
    if (!body) continue;
    chapters.push({
      chapterNo: Number(ep.episode_number) || chapters.length + 1,
      part: '',
      title: String(ep.title || ep.source_title || '').trim(),
      rawHeading: '',
      key: `${ep.episode_number}|`,
      text: body,
    });
  }
  return chapters;
}

function buildWholeDramaChunks(db, dramaRow, req) {
  const episodes = db.prepare(
    'SELECT id, episode_number, title, script_content, description, source_title, source_content FROM episodes WHERE drama_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC'
  ).all(dramaRow.id);

  let chapters = [];
  if (episodes.length) {
    const parts = [];
    for (const ep of episodes) {
      const body = resolveEpisodeSourceText(ep);
      if (body) parts.push(body);
    }
    chapters = splitNovelIntoChapters(parts.join('\n\n'), { fallbackTitle: dramaRow.title || '全文' });
    // 有原文但没有任何章节标记、或者只有一整块时，退回“按集”分片，至少不会把多集再次混成一个巨型切片。
    if ((!chapters.length || chapters.length === 1) && episodes.length > 1) {
      chapters = buildEpisodeFallbackChapters(episodes);
    }
  }

  if (!chapters.length) {
    const fallback = String(req.outline || '').trim() || promptI18n.formatUserPrompt(
      req._cfg || {},
      'drama_info_template',
      dramaRow.title || '',
      dramaRow.description || '',
      dramaRow.genre || ''
    );
    chapters = splitNovelIntoChapters(fallback, { fallbackTitle: dramaRow.title || '全文' });
  }

  let plans = buildChapterChunks(chapters, WHOLE_CHUNK_CHARS);
  if (plans.length > MAX_WHOLE_CHUNKS) {
    const err = new Error(`全剧分片数 ${plans.length} 超过上限 ${MAX_WHOLE_CHUNKS}，已拒绝截断原文以免漏角色`);
    err.code = 'WHOLE_DRAMA_TOO_MANY_CHUNKS';
    throw err;
  }
  const chunks = plans.map((item) => item.text);
  const chunkMetas = plans.map(({ text, ...meta }) => meta);
  return { chunks, chunkMetas, episodeCount: episodes.length, chapterCount: chapters.length };
}

function linkCharactersToEpisodes(db, dramaId, now) {
  const episodes = db.prepare(
    'SELECT id, episode_number, title, description, script_content, source_title, source_content FROM episodes WHERE drama_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC'
  ).all(dramaId);
  const chars = db.prepare(
    'SELECT id, name, aliases FROM characters WHERE drama_id = ? AND deleted_at IS NULL ORDER BY sort_order ASC, id ASC'
  ).all(dramaId);
  if (!episodes.length || !chars.length) return 0;

  // 只重建自动匹配的关联，保留人工关联（source='manual'）
  db.prepare(
    "DELETE FROM episode_characters WHERE episode_id IN (SELECT id FROM episodes WHERE drama_id = ?) AND COALESCE(source, 'matched') != 'manual'"
  ).run(dramaId);
  const ins = db.prepare(
    "INSERT OR IGNORE INTO episode_characters (episode_id, character_id, source, created_at) VALUES (?, ?, 'matched', ?)"
  );

  const charTerms = chars.map((c) => ({
    id: c.id,
    terms: [...aliasKeys(c.name, c.aliases)].filter((t) => t.length >= 2),
  }));
  let added = 0;
  for (const ep of episodes) {
    const text = normKey(resolveEpisodeSourceText(ep));
    if (!text) continue;
    for (const c of charTerms) {
      if (!c.terms.some((term) => text.includes(term))) continue;
      const info = ins.run(ep.id, c.id, now);
      if (info.changes > 0) added += 1;
    }
  }
  return added;
}

/**
 * 从角色外貌描述中提炼 6层视觉锚点，写入 characters.identity_anchors
 * 异步后台执行，不阻塞角色生成主流程
 */
async function enrichIdentityAnchors(db, log, characterId, appearance) {
  if (!appearance || !String(appearance).trim()) return;
  try {
    const charContext = db.prepare('SELECT drama_id FROM characters WHERE id = ?').get(Number(characterId));
    const systemPrompt = promptI18n.getIdentityAnchorsPrompt();
    const userPrompt = `Character appearance description:\n${appearance}`;
    const raw = await aiClient.generateText(db, log, 'text', userPrompt, systemPrompt, {
      scene_key: 'identity_anchors',
      dramaId: charContext?.drama_id || undefined,
      max_tokens: 800,
      temperature: 0.1,
    });
    const anchors = safeParseAIJSON(raw, log);
    if (!anchors || typeof anchors !== 'object') return;
    const colorPalette = anchors.color_anchors ? JSON.stringify(Object.values(anchors.color_anchors)) : null;
    db.prepare(
      'UPDATE characters SET identity_anchors = ?, color_palette = ?, updated_at = ? WHERE id = ?'
    ).run(JSON.stringify(anchors), colorPalette, new Date().toISOString(), characterId);
    log.info('[锚点] identity_anchors 提炼完成', { character_id: characterId });
  } catch (err) {
    log.warn('[锚点] identity_anchors 提炼失败', { character_id: characterId, error: err.message });
  }
}

async function processCharacterGeneration(db, cfg, log, taskID, req) {
  taskService.updateTaskStatus(db, taskID, 'processing', 0, '正在提取角色...');

  let effectiveCfg = cfg;
  const dramaRow = db.prepare('SELECT id, title, description, genre, style, metadata FROM dramas WHERE id = ? AND deleted_at IS NULL').get(Number(req.drama_id));
  if (!dramaRow) {
    taskService.updateTaskStatus(db, taskID, 'failed', 0, '剧本信息不存在');
    return;
  }
  const adultMode = contentModeService.resolveEffectiveMode(db, {
    dramaId: dramaRow.id,
    contentMode: req.content_mode ?? req.contentMode ?? undefined,
  }) === 'adult';

  const rawScope = String(req.scope || '').trim().toLowerCase();
  const wholeScope = rawScope === 'drama' || rawScope === 'whole' || rawScope === 'whole_drama' || (!rawScope && !req.episode_id);
  const scope = wholeScope ? 'drama' : 'episode';

  try {
    let next = { ...cfg, style: { ...(cfg?.style || {}) } };
    if (dramaRow.metadata) {
      const meta = typeof dramaRow.metadata === 'string' ? JSON.parse(dramaRow.metadata) : dramaRow.metadata;
      if (meta && meta.aspect_ratio) {
        next.style.default_image_ratio = meta.aspect_ratio;
      }
    }
    effectiveCfg = mergeCfgStyleWithDrama(next, dramaRow);
  } catch (_) {}

  let chunkInputs;
  let chunkMetas = [];
  let wholeChapterCount = 0;
  let extractMode = 'chunks';
  let allRaw = null;
  let parseRetries = 0;
  let rescuedChunks = 0;
  let totalChunksUsed = 1;

  if (wholeScope) {
    const { fullText } = buildWholeNovelText(db, dramaRow, { ...req, _cfg: effectiveCfg });
    const built = buildWholeDramaChunks(db, dramaRow, { ...req, _cfg: effectiveCfg });
    wholeChapterCount = built.chapterCount || 0;
    if (shouldUseTwoPassWholeNovel(db, req, fullText)) {
      const twoPassRes = await runWholeNovelTwoPass({
        db,
        log,
        taskID,
        dramaRow,
        effectiveCfg,
        req,
        adultMode,
        fullText,
        chapterCount: wholeChapterCount,
      });
      if (twoPassRes.failed) return;
      allRaw = twoPassRes.allRaw;
      totalChunksUsed = twoPassRes.chunkCount;
      parseRetries = twoPassRes.parseRetries;
      rescuedChunks = twoPassRes.rescuedChunks;
      extractMode = twoPassRes.extractMode;
    } else {
      chunkInputs = built.chunks;
      chunkMetas = built.chunkMetas || [];
      if (!chunkInputs.length) chunkInputs = ['（没有可用的剧本内容）'];
    }
  } else {
    let outlineText = req.outline || '';
    if (!outlineText) {
      outlineText = promptI18n.formatUserPrompt(
        effectiveCfg,
        'drama_info_template',
        dramaRow.title || '',
        dramaRow.description || '',
        dramaRow.genre || ''
      );
    }
    chunkInputs = [outlineText];
  }

  if (!allRaw) {
    totalChunksUsed = chunkInputs.length;
    const systemPrompt = promptI18n.getCharacterExtractionPrompt(effectiveCfg, { adultMode, wholeDrama: wholeScope });
    const temperature = req.temperature != null ? req.temperature : 0.7;
    // 18+ 模式每个角色额外返回成人档案，抬高预算；repairTruncatedJsonArray 兜底截断
    const maxTokensForChars = adultMode ? 9000 : 6000;
    const chunkResults = new Array(chunkInputs.length);
    const seenRoster = [];
    const concurrency = wholeScope ? Math.min(WHOLE_EXTRACTION_CONCURRENCY, chunkInputs.length) : 1;
    let nextChunk = 0;
    let completedChunks = 0;
    let fatalError = '';
    const formatRetryNote = '\n\n【格式纠正】上一次输出无法解析为 JSON。请重新完整输出严格 JSON 数组：只输出数组本身，不要代码块或解释文字；每个字符串值内不得出现未转义的 ASCII 双引号（请改用中文引号「」），不要有未转义换行，不要截断；保留所有已识别的角色字段。';

    async function runChunk(i) {
      const chunk = chunkInputs[i];
      const metaLabel = wholeScope ? chapterLabel(chunkMetas[i]) : '';
      const chunkTag = metaLabel ? `第 ${i + 1}/${chunkInputs.length} 片 · ${metaLabel}` : `第 ${i + 1}/${chunkInputs.length} 片`;
      const rosterHint = (chunkInputs.length > 1 && i > 0 && seenRoster.length > 0)
        ? `\n\n【前文已确认角色表（仅用于保持姓名/性别/别名一致，切勿重复改名或把不同人物混并）】\n${seenRoster.slice(0, 40).map((r) => `- ${r.name}（${genderLabelZh(r.gender)}${r.aliases.length ? '，别名：' + r.aliases.slice(0, 4).join('/') : ''}）`).join('\n')}`
        : '';
      const chunkNote = chunkInputs.length > 1
        ? `\n\n【全剧分片 ${i + 1}/${chunkInputs.length}${metaLabel ? ' · ' + metaLabel : ''}】以上是全剧的一部分；请提取本片段中所有有名字的角色，同名/别名跨片段最终由系统合并，nsfw_level 则按全剧最终最高等级理解。${rosterHint}`
        : '';
      let lastError = null;
      let lastFailureKind = '';
      let parsedResult = null;
      let lastText = '';
      for (let attempt = 0; attempt <= ROLE_EXTRACTION_MAX_RETRIES; attempt++) {
        if (fatalError) return;
        const retrySuffix = attempt > 0 ? formatRetryNote : '';
        const userPrompt = promptI18n.formatUserPrompt(
          effectiveCfg,
          wholeScope ? 'character_request_whole' : 'character_request',
          chunk + chunkNote + retrySuffix
        );
        let text;
        try {
          text = await aiClient.generateText(db, log, 'text', userPrompt, systemPrompt, {
            scene_key: 'role_extraction',
            model: req.model || undefined,
            dramaId: dramaRow.id,
            contentMode: req.content_mode ?? req.contentMode ?? undefined,
            temperature: attempt === 0 ? temperature : Math.min(temperature, 0.2),
            max_tokens: maxTokensForChars,
          });
        } catch (err) {
          lastError = err;
          lastFailureKind = 'call';
          log.warn('Character generation AI call failed', { error: err.message, task_id: taskID, chunk: i + 1, attempt: attempt + 1 });
          if (attempt < ROLE_EXTRACTION_MAX_RETRIES) {
            taskService.updateTaskStatus(db, taskID, 'processing', Math.min(70, Math.round((completedChunks / chunkInputs.length) * 70)), `${chunkTag}调用异常，正在重试（第 ${attempt + 1} 次）...`);
            await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
            continue;
          }
          break;
        }
        if (fatalError) return;
        lastText = String(text || '');
        log.info('[角色生成] AI 响应已接收', {
          task_id: taskID,
          chunk: i + 1,
          attempt: attempt + 1,
          response_len: lastText.length,
        });
        try {
          const parsed = parseCharacterExtractionList(lastText, log);
          if (!parsed.items.length) throw new Error('AI返回的角色数组为空');
          parsedResult = parsed;
          break;
        } catch (err) {
          lastError = err;
          lastFailureKind = 'parse';
          log.warn('Character generation parse failed', { error: err.message, task_id: taskID, chunk: i + 1, attempt: attempt + 1 });
          if (attempt < ROLE_EXTRACTION_MAX_RETRIES) {
            parseRetries++;
            taskService.updateTaskStatus(db, taskID, 'processing', Math.min(70, Math.round((completedChunks / chunkInputs.length) * 70)), `${chunkTag}格式异常，正在重试（第 ${attempt + 1} 次）...`);
            await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
          }
        }
      }
      if (fatalError) return;
      if (!parsedResult) {
        const diagText = lastText || `[AI 调用失败，无响应文本] ${lastError ? lastError.message : ''}`;
        const diagPath = writeExtractionDiagnostic(taskID, i + 1, diagText);
        const reason = lastFailureKind === 'call' ? 'AI 调用失败（重试后仍无有效响应）' : '解析AI返回结果失败';
        fatalError = `${reason}（${chunkTag}，已尝试 ${ROLE_EXTRACTION_MAX_RETRIES + 1} 次）${lastError ? '：' + lastError.message : ''}${diagPath ? '；原始响应：' + diagPath : ''}`;
        log.error('Character generation parse failed permanently', { error: fatalError, task_id: taskID, chunk: i + 1, diagnostic: diagPath });
        taskService.updateTaskStatus(db, taskID, 'failed', 0, fatalError);
        taskService.updateTaskError(db, taskID, fatalError);
        return;
      }
      if (parsedResult.salvaged) {
        rescuedChunks++;
        writeExtractionDiagnostic(taskID, i + 1, lastText, '-salvaged');
      }
      chunkResults[i] = parsedResult.items;
      // 串行更新前文已确认角色表，帮助后续分片稳定命名和性别
      for (const item of parsedResult.items) {
        const nm = String(item?.name || '').trim();
        if (!nm) continue;
        const g = inferCharacterGender(item);
        const al = parseAliases(item.aliases);
        if (!seenRoster.some((r) => shouldMergeNames(r.name, r.aliases, nm, al, r, item))) {
          seenRoster.push({ name: nm, gender: g, aliases: al });
        }
      }
      completedChunks++;
      taskService.updateTaskStatus(
        db,
        taskID,
        'processing',
        Math.min(70, Math.round((completedChunks / chunkInputs.length) * 70)),
        `正在提取角色（${completedChunks}/${chunkInputs.length} 片${metaLabel ? ' · ' + metaLabel.split('·')[0] : ''}）...`
      );
    }

    const workers = Array.from({ length: concurrency }, async () => {
      while (!fatalError) {
        const current = nextChunk++;
        if (current >= chunkInputs.length) return;
        await runChunk(current);
      }
    });
    await Promise.all(workers);
    if (fatalError) return;
    allRaw = chunkResults.flat().filter(Boolean);
  }

  const merged = mergeExtractedCharacters(allRaw, adultMode);
  const dramaId = Number(req.drama_id);
  const now = new Date().toISOString();

  // 旧接口的“按单集提取”语义才做本集角色清理；全剧角色库只增改合并不软删人工角色
  if (!wholeScope && req.episode_id) {
    const episodeId = Number(req.episode_id);
    const linkedRows = db.prepare('SELECT character_id FROM episode_characters WHERE episode_id = ?').all(episodeId);
    for (const row of linkedRows) {
      const cid = Number(row.character_id);
      const other = db
        .prepare('SELECT COUNT(*) AS n FROM episode_characters WHERE character_id = ? AND episode_id != ?')
        .get(cid, episodeId);
      if (other && other.n === 0) {
        db.prepare('UPDATE characters SET deleted_at = ? WHERE id = ? AND drama_id = ? AND deleted_at IS NULL').run(now, cid, dramaId);
      }
    }
    db.prepare('DELETE FROM episode_characters WHERE episode_id = ?').run(episodeId);
  }

  const existingRows = db.prepare(
    'SELECT id, name, role, description, personality, appearance, voice_style, nsfw_level, adult_profile, aliases FROM characters WHERE drama_id = ? AND deleted_at IS NULL'
  ).all(dramaId);
  const characters = [];
  const newCharIds = [];
  const pendingPostEnrich = [];

  const overwriteExisting = req.overwrite_existing === true;
  for (const char of merged) {
    const eKeys = aliasKeys(char.name, char.aliases);
    const existing = existingRows.find((row) => shouldMergeNames(row.name, row.aliases, char.name, char.aliases, row, char));
    if (existing) {
      const oldNsfw = {
        nsfw_level: existing.nsfw_level || 'none',
        adult_profile: existing.adult_profile ?? null,
      };
      let nsfw = oldNsfw;
      const hasAdultInput = adultMode && (char.nsfw_level !== undefined || char.adult_profile !== undefined);
      // 默认保留已有 NSFW 档案；显式覆盖时也仅在成人模式下更新，防止标准模式重跑清空成人设定
      if (overwriteExisting && adultMode) {
        if (wholeScope || hasAdultInput) {
          nsfw = normalizeCharacterNsfw(char, true);
        }
      }
      const mergedAliases = Array.from(new Set([
        ...eKeys,
        ...parseAliases(existing.aliases).map(normKey),
      ])).map((key) => {
        if (key === normKey(existing.name)) return existing.name;
        if (key === normKey(char.name)) return char.name;
        const fromChar = [...char.aliases, char.name].find((a) => normKey(a) === key);
        if (fromChar) return fromChar;
        return [...parseAliases(existing.aliases), existing.name].find((a) => normKey(a) === key) || key;
      }).filter((a) => normKey(a) !== normKey(existing.name));
      const pickField = (oldVal, newVal) => {
        const hasOld = oldVal != null && String(oldVal).trim() !== '';
        const hasNew = newVal != null && String(newVal).trim() !== '';
        if (overwriteExisting) return hasNew ? newVal : (oldVal ?? null);
        return hasOld ? oldVal : (hasNew ? newVal : (oldVal ?? null));
      };
      const nextRole = pickField(existing.role, char.role);
      const nextDesc = pickField(existing.description, char.description);
      const nextPersonality = pickField(existing.personality, char.personality);
      const nextAppearance = pickField(existing.appearance, char.appearance);
      const nextVoice = pickField(existing.voice_style, char.voice_style);
      db.prepare(
        `UPDATE characters SET role = ?, description = ?, personality = ?, appearance = ?, voice_style = ?, nsfw_level = ?, adult_profile = ?, aliases = ?, updated_at = ? WHERE id = ?`
      ).run(
        nextRole,
        nextDesc,
        nextPersonality,
        nextAppearance,
        nextVoice,
        nsfw.nsfw_level,
        nsfw.adult_profile,
        JSON.stringify(mergedAliases),
        now,
        existing.id
      );
      existing.aliases = JSON.stringify(mergedAliases);
      characters.push({
        id: existing.id,
        drama_id: dramaId,
        name: existing.name,
        role: nextRole,
        description: nextDesc,
        personality: nextPersonality,
        appearance: nextAppearance,
        voice_style: nextVoice,
        aliases: mergedAliases,
        nsfw_level: nsfw.nsfw_level,
        adult_profile: nsfw.adult_profile,
      });
      continue;
    }

    const nsfw = normalizeCharacterNsfw(char, adultMode);
    const info = db.prepare(
      `INSERT INTO characters (drama_id, name, role, description, personality, appearance, voice_style, aliases, nsfw_level, adult_profile, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).run(
      dramaId,
      char.name,
      char.role ?? null,
      char.description ?? null,
      char.personality ?? null,
      char.appearance ?? null,
      char.voice_style ?? null,
      JSON.stringify(char.aliases || []),
      nsfw.nsfw_level,
      nsfw.adult_profile,
      now,
      now
    );
    const newCharId = Number(info.lastInsertRowid);
    newCharIds.push(newCharId);
    if (char.appearance) {
      pendingPostEnrich.push({
        id: newCharId,
        name: char.name,
        appearance: char.appearance,
        nsfw_level: nsfw.nsfw_level,
      });
    }
    characters.push({
      id: newCharId,
      drama_id: dramaId,
      name: char.name,
      role: char.role ?? null,
      description: char.description ?? null,
      personality: char.personality ?? null,
      appearance: char.appearance ?? null,
      voice_style: char.voice_style ?? null,
      aliases: char.aliases || [],
      nsfw_level: nsfw.nsfw_level,
      adult_profile: nsfw.adult_profile,
    });
  }

  // 入库后统一串行补齐视觉锚点与四视图提示词，避免多角色并发打爆本地单槽模型
  if (pendingPostEnrich.length > 0) {
    setImmediate(async () => {
      log.info('[提取角色] 开始后台串行补齐视觉锚点与四视图提示词', { drama_id: dramaId, total: pendingPostEnrich.length });
      for (let idx = 0; idx < pendingPostEnrich.length; idx++) {
        const item = pendingPostEnrich[idx];
        log.info(`[提取角色] 补齐锚点/四视图提示词（${idx + 1}/${pendingPostEnrich.length}）`, { character_id: item.id, name: item.name, nsfw_level: item.nsfw_level });
        await enrichIdentityAnchors(db, log, item.id, item.appearance).catch(() => {});
        const sfwRes = await characterLibraryService.generateCharacterPromptOnly(db, log, effectiveCfg, item.id, undefined, undefined).catch((err) => {
          log.warn('[提取角色] 预生成SFW polished_prompt失败', { character_id: item.id, error: err.message });
          return null;
        });
        // 仅当 SFW 提示词已真实生成且角色具备 NSFW 等级时，紧接着串行派生绑定 NSFW 提示词
        if (sfwRes?.ok && sfwRes?.polished_prompt && characterLibraryService.isCharacterNsfwEligible(item)) {
          log.info(`[提取角色] 紧接着生成绑定 NSFW 提示词（${idx + 1}/${pendingPostEnrich.length}）`, { character_id: item.id, name: item.name, nsfw_level: item.nsfw_level });
          await characterLibraryService.generateCharacterNsfwPromptOnly(db, log, effectiveCfg, item.id, undefined, undefined).catch((err) => {
            log.warn('[提取角色] 预生成NSFW polished_prompt_nsfw失败', { character_id: item.id, error: err.message });
          });
        }
      }
      log.info('[提取角色] 后台补齐视觉锚点与四视图提示词完成', { drama_id: dramaId, total: pendingPostEnrich.length });
    });
  }

  let linkedCount = 0;
  if (!wholeScope && req.episode_id && characters.length > 0) {
    const episodeId = Number(req.episode_id);
    for (const c of characters) {
      try {
        db.prepare("INSERT OR IGNORE INTO episode_characters (episode_id, character_id, source, created_at) VALUES (?, ?, 'matched', ?)").run(episodeId, c.id, now);
      } catch (_) {}
    }
  } else if (wholeScope && characters.length > 0) {
    linkedCount = linkCharactersToEpisodes(db, dramaId, now);
  }

  taskService.updateTaskResult(db, taskID, {
    characters,
    count: characters.length,
    scope,
    extract_mode: extractMode,
    chunks: totalChunksUsed,
    chapter_count: wholeChapterCount,
    linked_episode_characters: linkedCount,
    parse_retries: parseRetries,
    rescued_chunks: rescuedChunks,
  });
  log.info('Character generation completed', {
    task_id: taskID,
    drama_id: req.drama_id,
    scope,
    extract_mode: extractMode,
    chunks: totalChunksUsed,
    chapter_count: wholeChapterCount,
    character_count: characters.length,
    linked: linkedCount,
  });
}

function generateCharacters(db, cfg, log, req) {
  const dramaId = String(req.drama_id || '');
  if (!dramaId) throw new Error('drama_id 必填');
  const task = taskService.createTask(db, log, 'character_generation', dramaId);
  setImmediate(() => {
    processCharacterGeneration(db, cfg, log, task.id, {
      drama_id: req.drama_id,
      episode_id: req.episode_id,
      outline: req.outline,
      scope: req.scope,
      extract_mode: req.extract_mode,
      overwrite_existing: req.overwrite_existing === true,
      temperature: req.temperature,
      model: req.model,
      content_mode: req.content_mode,
      contentMode: req.contentMode,
    }).catch((err) => {
      log.error('processCharacterGeneration fatal', { error: err.message, task_id: task.id });
      try {
        taskService.updateTaskStatus(db, task.id, 'failed', 0, err.message || '角色提取失败');
        taskService.updateTaskError(db, task.id, err.message || '角色提取失败');
      } catch (_) {}
    });
  });
  return task.id;
}

module.exports = {
  generateCharacters,
  enrichIdentityAnchors,
  // exported for unit tests
  mergeExtractedCharacters,
  inferCharacterGender,
  shouldMergeNames,
  parseAliases,
  buildWholeDramaChunks,
  linkCharactersToEpisodes,
  parseCharacterExtractionList,
  writeExtractionDiagnostic,
};
