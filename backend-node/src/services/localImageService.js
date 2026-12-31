const fs = require('fs');
const path = require('path');
const { randomUUID, createHash } = require('crypto');
const sharp = require('sharp');
const models = require('./imageModelSelection');
const provider = require('./comfyImageProvider');
const comfy = require('./comfyClient');
const tasks = require('./taskService');
const settings = require('./settingsService');
const layout = require('./storageLayout');
const ImageRequestError = require('./imageRequestError');
const active = new Set();
const json = value => layout.parseMetadata(value);
const FIELDS = ['engine', 'model_key', 'workflow_key', 'workflow_version', 'seed', 'provider_task_id', 'generation_elapsed_seconds', 'generation_metadata', 'width', 'height'];
// 高清默认分辨率（均为 32 倍数，兼顾首尾帧清晰度与 12GB 显存安全）
const LOCAL_ASPECT_SIZES = {
  '9:16': '1024x1792',
  '16:9': '1792x1024',
  '3:4': '1152x1536',
  '4:3': '1536x1152',
  '1:1': '1280x1280',
  '21:9': '1792x768',
};
function isCharacterReferenceSheetPrompt(promptText) {
  return /Industrial character reference sheet|FACE HERO CLOSE-UP|all 4 panels|四格统一/i.test(String(promptText || ''));
}
function localSizeForAspectRatio(aspectRatio) {
  const key = String(aspectRatio || '').trim();
  return LOCAL_ASPECT_SIZES[key] || '1280x1280';
}
function resolveDefaultLocalSize(db, body, use) {
  const saved = String(config(db).default_size || '').trim();
  if (saved && saved.toLowerCase() !== 'auto') return saved;
  // 多栏角色设定表固定宽画幅 1792x1024，避免子栏被挤入方图导致面部糊
  if (use === 'character' && isCharacterReferenceSheetPrompt(body?.prompt)) return '1792x1024';
  let ratio = String(body?.aspect_ratio || '').trim();
  if (!ratio) {
    try {
      const dramaId = models.projectId(db, body);
      if (dramaId) {
        const drama = db.prepare('SELECT metadata FROM dramas WHERE id = ? AND deleted_at IS NULL').get(dramaId);
        ratio = String(json(drama?.metadata).aspect_ratio || '').trim();
      }
    } catch (_) {}
  }
  return localSizeForAspectRatio(ratio);
}
async function cropCharacterHeroPortrait(filePath) {
  const meta = await sharp(filePath, { limitInputPixels: 4096 * 4096 }).metadata();
  const { width, height } = meta || {};
  if (!width || !height || width < 256 || height < 256) return null;
  // 依据工业三栏角色设定表版式，裁出左侧单人面部特写，避开顶部标题栏、小字标签、边框与右侧三视图
  const left = Math.max(0, Math.round(width * 0.025));
  const top = Math.max(0, Math.round(height * 0.076));
  const cropW = Math.min(width - left, Math.round(width * 0.305));
  const cropH = Math.min(height - top, Math.round(height * 0.895));
  if (cropW < 32 || cropH < 32) return null;
  return sharp(filePath, { limitInputPixels: 4096 * 4096 })
    .extract({ left, top, width: cropW, height: cropH })
    .png()
    .toBuffer();
}
// 识别分镜文本是否明确涉及成人/裸露/亲密造型，用于在 adult 模式下自动切换绑定 NSFW 角色参考图
const STORYBOARD_NSFW_RE = /(?:全裸|赤裸|赤身|裸体|裸露|脱光|褪衣|露乳|乳房|乳头|阴茎|阴道|私处|性交|做爱|交合|口交|自慰|高潮|潮吹|内衣|胸罩|蕾丝内裤|情趣|香艳|缠绵|\bnude\b|\bnaked\b|\btopless\b|\blingerie\b|\bnsfw\b|\bexplicit\b|\berotic\b|\bbreasts?\b|\bnipples?\b|\bgenitals?\b|\bpenis\b|\bpussy\b|\bintercourse\b|\borgasm\b)/i;
function isNsfwTarget(body) {
  return body?.variant === 'nsfw' || body?.target === 'nsfw';
}
function isStoryboardNsfw(db, shot, row, input = {}) {
  const dramaId = row?.drama_id ?? shot?.drama_id;
  if (!dramaId) return false;
  const contentModeService = require('./contentModeService');
  if (contentModeService.resolveEffectiveMode(db, { dramaId }) !== 'adult') return false;
  if (input?.use_nsfw_character_refs === true) return true;
  if (input?.use_nsfw_character_refs === false) return false;
  const text = [
    shot?.polished_prompt,
    shot?.image_prompt,
    shot?.action,
    shot?.result,
    shot?.atmosphere,
    row?.prompt,
  ].filter(Boolean).join('\n');
  return STORYBOARD_NSFW_RE.test(text);
}
function requestOptions(body = {}) {
  return Object.fromEntries(['image_model_key', 'generation_mode', 'seed', 'workflow_key', 'local_size', 'lora', 'reference_images', 'skip_ai_polish', 'variant', 'target', 'casting_preset_index'].filter(k => body[k] !== undefined).map(k => [k, body[k]]));
}
function metadataFields(row) { return Object.fromEntries(FIELDS.map(key => [key, key === 'generation_metadata' ? json(row[key]) : row[key]])); }
function config(db) {
  return { default_size: '', timeout_minutes: 120, queue_timeout_minutes: 120, ...settings.getGlobalSetting(db, 'local_image_settings', {}) };
}
function saveConfig(db, input) {
  const next = { ...config(db) };
  if (input.default_size != null) {
    const raw = String(input.default_size).trim();
    if (!raw || raw.toLowerCase() === 'auto') next.default_size = '';
    else {
      provider.dimensions(raw, 32);
      next.default_size = raw;
    }
  }
  for (const key of ['timeout_minutes', 'queue_timeout_minutes']) if (input[key] != null) {
    if (!Number.isInteger(input[key]) || input[key] < 1 || input[key] > 1440) throw new Error('图片超时须为 1–1440 分钟');
    next[key] = input[key];
  }
  settings.setGlobalSetting(db, 'local_image_settings', next);
  return next;
}
function prepare(db, body) {
  const selection = models.resolve(db, body);
  if (!selection?.local) return { selection };
  const use = models.purpose(body);
  const requestedMode = body.generation_mode || 'auto';
  if (!['auto', 't2i', 'edit'].includes(requestedMode)) throw new ImageRequestError('本地图片生成模式无效');
  const explicitRefs = body.reference_images || body.reference_image_urls || [];
  if (!Array.isArray(explicitRefs)) throw new ImageRequestError('参考图必须为数组');
  if (explicitRefs.length > selection.references) throw new ImageRequestError('参考图超限，最多支持 6 张');
  if (requestedMode === 't2i' && explicitRefs.length) throw new ImageRequestError('文生图模式不能丢弃已提供的参考图，请选择编辑模式');
  const targetSlot = isNsfwTarget(body) ? 'nsfw' : 'sfw';
  // 绑定 NSFW 角色图且已存在 SFW 主图时，自动走 edit 模式用 SFW 正脸特写锁脸
  let hasSfwFaceRef = false;
  if (targetSlot === 'nsfw' && body.character_id && !body.storyboard_id) {
    const sfwChar = db.prepare('SELECT ref_image, local_path, image_url FROM characters WHERE id = ? AND deleted_at IS NULL').get(Number(body.character_id));
    hasSfwFaceRef = !!(sfwChar && (sfwChar.ref_image || sfwChar.local_path || sfwChar.image_url));
  }
  const mode = requestedMode === 'auto' ? selection.references && (explicitRefs.length || body.storyboard_id || use === 'last' || hasSfwFaceRef) ? 'edit' : 't2i' : requestedMode;
  const key = body.workflow_key || `${selection.workflow_prefix}_${mode}`;
  const { mapping } = provider.loadTemplate(key);
  if (mapping.model_key !== selection.key || mapping.mode !== mode) throw new ImageRequestError('工作流与所选模型/模式不一致');
  const seed = body.seed == null ? Math.floor(Math.random() * Number.MAX_SAFE_INTEGER) : Number(body.seed);
  if (!Number.isSafeInteger(seed) || seed < 0) throw new ImageRequestError('Seed 必须为非负安全整数');
  // Legacy asset sizes were cloud presets. Only an explicit local_size/size in /images opts in to those pixels.
  const size = body.local_size || (body.local_size_explicit ? body.size : null) || resolveDefaultLocalSize(db, body, use);
  provider.dimensions(size, mapping.size_multiple);
  if (body.lora?.name) {
    const charId = Number(body.lora.character_id || body.character_id);
    if (!charId) throw new ImageRequestError('请选择该 LoRA 对应的人物');
    models.projectId(db, { drama_id: models.projectId(db, body), character_id: charId });
    if (body.character_id && Number(body.character_id) !== charId) throw new ImageRequestError('LoRA 关联人物与生成目标不同');
    if (!Number.isFinite(body.lora.strength) || Math.abs(body.lora.strength) > 2) throw new ImageRequestError('LoRA 强度须在 -2–2');
  }
  const skipAiPolish = body.skip_ai_polish === true || body.skip_ai_polish === 1 || body.skip_ai_polish === 'true';
  let castingPresetIndex = null;
  if (body.casting_preset_index !== undefined && body.casting_preset_index !== null && body.casting_preset_index !== '') {
    const parsedIdx = Number(body.casting_preset_index);
    if (!Number.isInteger(parsedIdx) || parsedIdx < 0) throw new ImageRequestError('casting_preset_index 须为非负整数');
    // 仅 SFW 角色参考表允许应用差异化选角微调词，NSFW 槽位严格锁脸
    if (use === 'character' && targetSlot !== 'nsfw') castingPresetIndex = parsedIdx;
  }
  return { selection, size, seed, key, mode, metadata: { purpose: use, target_slot: targetSlot, result_usage: 'candidate', input: { generation_mode: requestedMode, reference_images: explicitRefs, lora: body.lora || null, size, size_explicit: !!body.local_size || !!(body.local_size_explicit && body.size), ...(skipAiPolish ? { skip_ai_polish: true } : {}), ...(targetSlot === 'nsfw' ? { variant: 'nsfw', target: 'nsfw' } : {}), ...(castingPresetIndex != null ? { casting_preset_index: castingPresetIndex } : {}) }, cancel_requested: false } };
}
function record(db, id, prepared) {
  if (!prepared.selection) return;
  if (!prepared.selection.local) {
    db.prepare('UPDATE image_generations SET engine = ?, model_key = ?, model = ? WHERE id = ?').run('cloud', prepared.selection.key, prepared.selection.model, id);
    return;
  }
  db.prepare('UPDATE image_generations SET provider = ?, model = ?, engine = ?, model_key = ?, workflow_key = ?, workflow_version = ?, seed = ?, size = ?, generation_mode = ?, generation_metadata = ? WHERE id = ?')
    .run('local_comfyui', prepared.selection.model, 'comfyui', prepared.selection.key, prepared.key, 1, prepared.seed, prepared.size, prepared.mode, JSON.stringify(prepared.metadata), id);
}
function rootPath() {
  const cfg = require('../config').loadConfig();
  return path.resolve(cfg.storage?.local_path || './data/storage');
}
function references(db, row, input) {
  const result = [];
  const push = (source, role, extra = {}) => { if (source && !result.some(r => r.source === source)) result.push({ source, role, ...extra }); };
  const shot = row.storyboard_id ? db.prepare('SELECT * FROM storyboards WHERE id = ? AND deleted_at IS NULL').get(row.storyboard_id) : null;
  if (models.purpose(row) === 'last') {
    // A frame-pair request may use the just-generated candidate without adopting it as the main image.
    let first, requestedFirstSource;
    for (const ref of input.reference_images || []) {
      const id = typeof ref === 'number' ? ref : ref?.image_generation_id;
      const candidate = id
        ? db.prepare('SELECT * FROM image_generations WHERE id = ? AND deleted_at IS NULL AND status = ?').get(Number(id), 'completed')
        : typeof ref === 'string' ? db.prepare('SELECT * FROM image_generations WHERE (local_path = ? OR image_url = ?) AND deleted_at IS NULL AND status = ? ORDER BY id DESC LIMIT 1').get(ref, ref, 'completed') : null;
      if (candidate && Number(candidate.drama_id) === Number(row.drama_id) && Number(candidate.storyboard_id) === Number(row.storyboard_id) && /^(first|storyboard_first|first_frame)$/.test(candidate.frame_type || '')) {
        first = candidate;
        requestedFirstSource = typeof ref === 'string' ? ref : null;
        break;
      }
    }
    if (!first && shot?.first_frame_image_id) first = db.prepare('SELECT local_path,image_url FROM image_generations WHERE id = ? AND deleted_at IS NULL').get(shot.first_frame_image_id);
    const source = requestedFirstSource || first?.local_path || first?.image_url || shot?.local_path || shot?.image_url;
    if (!source) throw new Error('本地尾帧编辑需要先选定该分镜首帧');
    push(source, 'first frame: preserve identity, clothing, composition and spatial positions; edit only the end action');
  }
  for (const ref of input.reference_images || []) {
    if (typeof ref === 'number' || (typeof ref === 'object' && ref.image_generation_id)) {
      const image = db.prepare('SELECT * FROM image_generations WHERE id = ? AND deleted_at IS NULL AND status = ?').get(Number(typeof ref === 'number' ? ref : ref.image_generation_id), 'completed');
      if (!image || Number(image.drama_id || 0) !== Number(row.drama_id || 0)) throw new Error('参考图片不存在或不属于该项目');
      push(image.local_path || image.image_url, ref.role || 'user reference');
    } else if (typeof ref === 'string') push(ref, 'user reference');
    else throw new Error('参考图格式无效');
  }
  let ids = [];
  try { ids = JSON.parse(shot?.characters || '[]'); } catch { throw new Error('分镜人物关联数据损坏'); }
  if (!Array.isArray(ids)) throw new Error('分镜人物关联数据无效');
  if (row.character_id) ids = [row.character_id];
  const meta = json(row.generation_metadata);
  const isNsfwCharJob = !!(row.character_id && !row.storyboard_id && meta.target_slot === 'nsfw');
  const useNsfwStoryboardRef = !!(row.storyboard_id && isStoryboardNsfw(db, shot, row, input));
  for (const item of ids) {
    const id = Number(typeof item === 'object' ? item.id : item);
    const char = db.prepare('SELECT * FROM characters WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!char || Number(char.drama_id) !== Number(row.drama_id)) throw new Error('人物参考不属于该项目');
    if (isNsfwCharJob) {
      // 生成绑定 NSFW 角色图时，仅从 SFW 主图裁取正脸特写作为身份锁定参考
      const sfwSource = char.ref_image || char.local_path || char.image_url;
      let cropSheet = false;
      if (!char.ref_image && sfwSource) {
        const latestCharIg = char.local_path
          ? db.prepare('SELECT prompt FROM image_generations WHERE character_id = ? AND local_path = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1').get(char.id, char.local_path)
          : null;
        cropSheet = isCharacterReferenceSheetPrompt(latestCharIg?.prompt || char.polished_prompt_sfw || char.polished_prompt);
      }
      push(sfwSource, 'fixed facial identity reference (keep exact face, eyes, hairstyle, skin tone and age from SFW portrait; render ONLY the NSFW outfit/undressed body state described in prompt): ' + char.name, cropSheet ? { crop_character_sheet: true } : {});
      continue;
    }
    if (useNsfwStoryboardRef && (char.nsfw_local_path || char.nsfw_image_url)) {
      push(char.nsfw_local_path || char.nsfw_image_url, 'adult character identity and body state reference: ' + char.name);
      continue;
    }
    const source = char.ref_image || char.local_path || char.image_url;
    let cropSheet = false;
    if (row.storyboard_id && !char.ref_image && source) {
      const latestCharIg = char.local_path
        ? db.prepare('SELECT prompt FROM image_generations WHERE character_id = ? AND local_path = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1').get(char.id, char.local_path)
        : null;
      cropSheet = isCharacterReferenceSheetPrompt(latestCharIg?.prompt || char.polished_prompt);
    }
    push(source, 'fixed identity reference: ' + char.name, cropSheet ? { crop_character_sheet: true } : {});
  }
  const sceneId = shot?.scene_id || row.scene_id;
  if (sceneId) {
    const scene = db.prepare('SELECT * FROM scenes WHERE id = ?').get(sceneId);
    if (scene && Number(scene.drama_id) !== Number(row.drama_id)) throw new Error('场景参考不属于该项目');
    // Re-extraction can leave an old storyboard pointing to a removed optional scene.
    if (scene && !scene.deleted_at) push(scene.ref_image || scene.local_path || scene.image_url, 'scene and environment reference: ' + scene.location);
  }
  if (row.prop_id) {
    const prop = db.prepare('SELECT * FROM props WHERE id = ? AND deleted_at IS NULL').get(row.prop_id);
    if (!prop || Number(prop.drama_id) !== Number(row.drama_id)) throw new Error('道具参考不属于该项目');
    push(prop.ref_image || prop.local_path || prop.image_url, 'prop reference: ' + prop.name);
  }
  return result;
}
async function localReference(source, root, projectPrefix) {
  const file = comfy.localImage(source, root);
  const real = fs.realpathSync(file), realRoot = fs.realpathSync(root);
  const relative = path.relative(realRoot, real);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('参考图不在素材目录中');
  const slash = relative.replace(/\\/g, '/');
  if (slash.startsWith('projects/') && (!projectPrefix || !slash.startsWith(projectPrefix + '/'))) throw new Error('参考图不属于该项目');
  const meta = await sharp(real, { limitInputPixels: 4096 * 4096 }).metadata();
  if (!['png', 'jpeg', 'webp'].includes(meta.format)) throw new Error('本地参考图仅支持 PNG/JPEG/WebP');
  return real;
}
function updateMetadata(db, id, patch) {
  const row = db.prepare('SELECT generation_metadata FROM image_generations WHERE id = ?').get(id);
  const meta = { ...json(row?.generation_metadata), ...patch };
  db.prepare('UPDATE image_generations SET generation_metadata = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(meta), new Date().toISOString(), id);
  return meta;
}
function cancelled(db, id) {
  const row = db.prepare('SELECT status,generation_metadata,deleted_at FROM image_generations WHERE id = ?').get(id);
  return !row || !!row.deleted_at || row.status === 'cancelled' || json(row.generation_metadata).cancel_requested === true;
}
/** 目标主图或首尾帧槽位为空时自动选用本次本地成图；已有图片时仅保留候选避免误覆盖 */
function autoAdoptIfTargetEmpty(db, id, row) {
  if (['quad_grid', 'nine_grid'].includes(row.frame_type)) return false;
  if (row.storyboard_id) {
    const shot = db.prepare(
      'SELECT image_url, local_path, first_frame_image_id, last_frame_image_id, last_frame_image_url, last_frame_local_path FROM storyboards WHERE id = ? AND deleted_at IS NULL'
    ).get(row.storyboard_id);
    if (!shot) return false;
    const ft = String(row.frame_type || '').toLowerCase();
    const isLast = ['last', 'storyboard_last', 'tail', 'last_frame'].includes(ft);
    if (isLast) {
      if (shot.last_frame_image_id || shot.last_frame_image_url || shot.last_frame_local_path) return false;
      adopt(db, id, { frame_type: row.frame_type || 'storyboard_last' });
      return true;
    }
    if (shot.first_frame_image_id || shot.image_url || shot.local_path) return false;
    adopt(db, id, { frame_type: row.frame_type || 'storyboard_first' });
    return true;
  }
  if (row.character_id || row.scene_id || row.prop_id) {
    const targetSlot = json(row.generation_metadata)?.target_slot;
    if (row.character_id && targetSlot === 'nsfw') {
      const charEntity = db.prepare('SELECT nsfw_image_url, nsfw_local_path FROM characters WHERE id = ? AND deleted_at IS NULL').get(row.character_id);
      if (!charEntity || charEntity.nsfw_image_url || charEntity.nsfw_local_path) return false;
      adopt(db, id, { target: 'nsfw' });
      return true;
    }
    const table = row.character_id ? 'characters' : row.scene_id ? 'scenes' : 'props';
    const target = row.character_id || row.scene_id || row.prop_id;
    const entity = db.prepare(`SELECT image_url, local_path FROM ${table} WHERE id = ? AND deleted_at IS NULL`).get(target);
    if (!entity || entity.image_url || entity.local_path) return false;
    adopt(db, id);
    return true;
  }
  return false;
}

async function run(db, log, id, resume = false) {
  if (active.has(id)) return;
  const row = db.prepare('SELECT * FROM image_generations WHERE id = ? AND deleted_at IS NULL').get(id);
  if (!row || row.engine !== 'comfyui' || row.status === 'completed' || cancelled(db, id)) return;
  active.add(id);
  let promptId = resume ? row.provider_task_id : null;
  try {
    await require('./localGpuLock').withLock(async () => {
    if (cancelled(db, id)) return;
    const meta = json(row.generation_metadata), input = meta.input || {}, root = rootPath();
    const base = meta.comfy_url || require('./costEngine').settings(db).comfy_url;
    db.prepare("UPDATE image_generations SET status = 'processing', error_msg = NULL WHERE id = ?").run(id);
    tasks.updateTaskStatus(db, row.task_id, 'processing', 0, resume ? '继续查询本地图片' : '准备本地图片');
    const { mapping } = provider.loadTemplate(row.workflow_key);
    if (!promptId) {
      if (!input.skip_ai_polish && row.storyboard_id && ['quad_grid', 'nine_grid'].includes(row.frame_type)) {
        const grid = require('./imageService');
        try {
          const builder = row.frame_type === 'quad_grid' ? grid.buildQuadGridPrompt : grid.buildNineGridPrompt;
          row.prompt = await builder(db, log, require('../config').loadConfig(), row.storyboard_id) || row.prompt;
          db.prepare('UPDATE image_generations SET prompt = ? WHERE id = ?').run(row.prompt, id);
        } catch (err) { log.warn('Local grid prompt uses original description', { error: err.message }); }
      }
      let refs = row.generation_mode === 'edit' ? references(db, row, input) : [];
      if (refs.length > mapping.max_references) throw new Error(`参考图共 ${refs.length} 张，超过 ${mapping.max_references} 张上限；请减少参考图`);
      if (row.generation_mode === 'edit' && !refs.length && input.generation_mode === 'auto' && models.purpose(row) !== 'last') {
        const t2iKey = row.workflow_key.replace(/_edit$/, '_t2i');
        db.prepare('UPDATE image_generations SET workflow_key = ?, generation_mode = ? WHERE id = ?').run(t2iKey, 't2i', id);
        row.workflow_key = t2iKey; row.generation_mode = 't2i';
      }
      const projectPrefix = layout.getProjectStorageSubdir(db, row.drama_id);
      const uploaded = [], recorded = [];
      for (const ref of refs) {
        const file = await localReference(ref.source, root, projectPrefix);
        if (models.purpose(row) === 'last' && uploaded.length === 0) {
          const firstSize = await sharp(file).metadata();
          const size = `${firstSize.width}x${firstSize.height}`;
          provider.dimensions(size, mapping.size_multiple);
          if (input.size_explicit && row.size !== size) throw new Error('尾帧尺寸须与已选首帧一致：' + size);
          row.size = size;
          db.prepare('UPDATE image_generations SET size = ? WHERE id = ?').run(size, id);
          updateMetadata(db, id, { input: { ...input, size } });
        }
        let uploadSource = file;
        let croppedHeroPortrait = false;
        if (ref.crop_character_sheet) {
          const croppedBuf = await cropCharacterHeroPortrait(file);
          if (croppedBuf) {
            uploadSource = { buffer: croppedBuf, filename: 'char_hero.png' };
            croppedHeroPortrait = true;
          }
        }
        uploaded.push(await comfy.upload(base, uploadSource));
        recorded.push({
          role: ref.role,
          sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
          ...(croppedHeroPortrait ? { cropped_hero_portrait: true } : {}),
        });
      }
      const isStoryboardSingle = row.storyboard_id && !['quad_grid', 'nine_grid'].includes(row.frame_type);
      const isLastFrame = models.purpose(row) === 'last';
      const isPropStillLife = !!(row.prop_id && !row.storyboard_id && refs.length === 0);
      const layoutInstruction = isStoryboardSingle
        ? 'Generate ONE single continuous cinematic full-bleed film frame filling the entire canvas. No split screen, no multi-panel grid, no borders, no white margins, no text labels, no character sheet layout. Place the referenced characters naturally inside the scene.'
        : isPropStillLife
          ? 'Generate ONE isolated studio product still-life photograph of the standalone physical object(s) only on a clean seamless solid matte studio backdrop. For clothing or undergarments, show empty unworn garments laid flat in an overhead flat-lay view. Strictly standalone object only — no person, no body, no torso, no mannequin, no hands, no skin.'
          : 'Follow the requested layout, including explicitly requested reference sheets or storyboard grids. Use references for identity and environment.';
      // 首帧由角色+场景参考合成新镜头或 NSFW 角色锁脸换装时，不再追加“保留原服装/构图”指令
      const isNsfwCharEdit = !!(meta.target_slot === 'nsfw' && row.character_id && !row.storyboard_id);
      const editInstruction = isNsfwCharEdit
        ? 'Preserve exact facial identity, hairstyle, eye color, skin tone and age from the reference portrait. Generate the full industrial NSFW character reference sheet layout and clothing/undressed state exactly as specified in the prompt; do NOT keep the SFW clothed outfit.'
        : row.generation_mode === 'edit' && (!isStoryboardSingle || isLastFrame || (input.reference_images || []).length > 0)
          ? 'Apply only explicitly requested changes. Preserve identity, framing, spatial layout and all unmentioned objects, clothing layers and colors. Do not transfer a color change to other garments or objects.'
          : '';
      const rawPrompt = [refs.map((r, i) => `Image ${i + 1}: ${r.role}.`).join('\n'), layoutInstruction, editInstruction, row.prompt].filter(Boolean).join('\n\n');
      const { adaptLocalImagePromptForModel } = require('../utils/localImagePromptCompat');
      const adapted = adaptLocalImagePromptForModel({
        modelKey: row.model_key,
        purpose: meta.purpose,
        targetSlot: meta.target_slot,
        prompt: rawPrompt,
        negativePrompt: row.negative_prompt,
        castingPresetIndex: input.casting_preset_index,
      });
      const prompt = adapted.prompt;
      const effectiveNegative = adapted.negativePrompt;
      const bound = provider.bindWorkflow({ workflow_key: row.workflow_key, references: uploaded, reference_roles: refs.map(r => r.role), prompt, negative_prompt: effectiveNegative, size: row.size, seed: row.seed, lora: input.lora, purpose: meta.purpose });
      await provider.validate(base, bound.workflow);
      if (cancelled(db, id)) return;
      const response = await comfy.request(base, '/prompt', { prompt: bound.workflow, client_id: randomUUID() }, {}, 30000);
      if (!response.prompt_id || Object.keys(response.node_errors || {}).length) throw new Error('ComfyUI 未接受图片任务: ' + JSON.stringify(response.node_errors || response.error || {}));
      promptId = response.prompt_id;
      db.prepare('UPDATE image_generations SET provider_task_id = ? WHERE id = ?').run(promptId, id);
      updateMetadata(db, id, {
        comfy_url: base,
        references: recorded,
        compiled_prompt: prompt,
        ...(effectiveNegative ? { compiled_negative_prompt: effectiveNegative } : {}),
        ...(adapted.castingPreset ? { casting_preset_index: adapted.castingPreset.index, casting_preset_label: adapted.castingPreset.label } : {}),
        submitted_at: new Date().toISOString(),
        workflow_snapshot: bound.workflow,
      });
      if (cancelled(db, id)) { await comfy.cancel(base, promptId); return; }
    }
    const result = await provider.waitForOutput(base, promptId, provider.loadTemplate(row.workflow_key).mapping, {
      ...config(db), isCancelled: () => cancelled(db, id), onProgress: progress => {
        if (cancelled(db, id)) return;
        updateMetadata(db, id, { progress });
        tasks.updateTaskStatus(db, row.task_id, 'processing', 0, progress.status === 'queued' ? '本地图片排队：第 ' + progress.queue_position + ' 项' : '本地图片生成中');
      },
    });
    const project = layout.getProjectStorageSubdir(db, row.drama_id);
    const relative = [project || 'library', row.character_id ? 'characters' : row.scene_id ? 'scenes' : row.prop_id ? 'props' : 'images', 'ig_' + id + '_' + randomUUID() + path.extname(result.output.filename).toLowerCase()].join('/');
    const dims = await provider.download(base, result.output, path.join(root, relative), provider.dimensions(row.size, mapping.size_multiple));
    if (cancelled(db, id)) return;
    if (['quad_grid', 'nine_grid'].includes(row.frame_type)) {
      const grid = require('./imageService');
      const split = row.frame_type === 'quad_grid' ? grid.splitQuadGridToImages : grid.splitNineGridToImages;
      await split(db, log, row, path.join(root, relative), root, '/static/' + relative);
      const base = relative.slice(0, -path.extname(relative).length);
      const children = db.prepare('SELECT * FROM image_generations WHERE local_path LIKE ? AND deleted_at IS NULL').all(base + '_panel%');
      const count = row.frame_type === 'quad_grid' ? 4 : 9;
      if (children.length !== count) throw new Error('本地宫格拆分未完整完成，请检查图片历史');
      for (const child of children) {
        const size = await sharp(path.join(root, child.local_path)).metadata();
        db.prepare('UPDATE image_generations SET engine = ?, model_key = ?, workflow_key = ?, workflow_version = ?, seed = ?, generation_mode = ?, generation_metadata = ?, width = ?, height = ? WHERE id = ?')
          .run('comfyui', row.model_key, row.workflow_key, row.workflow_version, row.seed, 'crop', JSON.stringify({ result_usage: 'candidate', parent_image_generation_id: row.id }), size.width, size.height, child.id);
      }
    }
    const messages = result.history.status?.messages || [];
    const started = messages.find(m => m[0] === 'execution_start')?.[1]?.timestamp;
    const finished = [...messages].reverse().find(m => m[0] === 'execution_success')?.[1]?.timestamp;
    const seconds = Number.isFinite(started) && Number.isFinite(finished) ? (finished - started) / 1000 : null;
    const now = new Date().toISOString();
    const submittedAt = Date.parse(json(db.prepare('SELECT generation_metadata FROM image_generations WHERE id = ?').get(id).generation_metadata).submitted_at || '');
    const queueSeconds = Number.isFinite(submittedAt) && Number.isFinite(started) && started >= submittedAt ? (started - submittedAt) / 1000 : null;
    updateMetadata(db, id, { progress: { status: 'completed' }, resumable: false, queue_elapsed_seconds: queueSeconds, execution_elapsed_seconds: seconds });
    db.prepare("UPDATE image_generations SET status = 'completed', local_path = ?, image_url = ?, width = ?, height = ?, generation_elapsed_seconds = ?, completed_at = ?, updated_at = ? WHERE id = ? AND status <> 'cancelled'")
      .run(relative, '/static/' + relative, dims.width, dims.height, seconds, now, now, id);
    const autoAdopted = autoAdoptIfTargetEmpty(db, id, row);
    tasks.updateTaskResult(db, row.task_id, { image_generation_id: id, image_url: '/static/' + relative, local_path: relative, status: 'completed', result_usage: autoAdopted ? 'selected' : 'candidate' });
    log.info(autoAdopted ? 'Local image completed and auto-selected for empty slot' : 'Local image completed; awaiting selection', { image_gen_id: id, model_key: row.model_key });
    });
  } catch (err) {
    const current = db.prepare('SELECT status FROM image_generations WHERE id = ?').get(id);
    if (!cancelled(db, id) && current?.status !== 'completed') {
      updateMetadata(db, id, { resumable: !!err.resumable });
      db.prepare("UPDATE image_generations SET status = 'failed', error_msg = ?, updated_at = ? WHERE id = ?").run(String(err.message).slice(0, 1000), new Date().toISOString(), id);
      tasks.updateTaskError(db, row.task_id, err.message);
    }
    log.error('Local image failed', { image_gen_id: id, error: err.message });
  } finally { active.delete(id); }
}
async function cancel(db, id) {
  const row = db.prepare('SELECT * FROM image_generations WHERE id = ? AND deleted_at IS NULL').get(Number(id));
  if (!row || row.engine !== 'comfyui') throw new Error('本地图片记录不存在');
  if (row.status === 'completed' || row.status === 'cancelled') return;
  if (row.provider_task_id) await comfy.cancel(json(row.generation_metadata).comfy_url || require('./costEngine').settings(db).comfy_url, row.provider_task_id);
  updateMetadata(db, row.id, { cancel_requested: true, resumable: false });
  db.prepare("UPDATE image_generations SET status = 'cancelled', error_msg = '用户已取消' WHERE id = ?").run(row.id);
  tasks.updateTaskError(db, row.task_id, '用户已取消');
}
function resume(db, log, id) {
  const row = db.prepare('SELECT * FROM image_generations WHERE id = ? AND deleted_at IS NULL').get(Number(id));
  if (!row || row.engine !== 'comfyui' || !row.provider_task_id || cancelled(db, row.id)) throw new Error('该图片没有可继续查询的本地任务');
  setImmediate(() => run(db, log, row.id, true));
  return { id: row.id, task_id: row.task_id };
}
function recover(db, log) {
  const unsubmitted = db.prepare("SELECT id,task_id FROM image_generations WHERE engine = 'comfyui' AND provider_task_id IS NULL AND status IN ('pending','processing') AND deleted_at IS NULL").all();
  for (const row of unsubmitted) {
    db.prepare("UPDATE image_generations SET status = 'failed', error_msg = '服务重启前图片任务尚未提交，请重新生成' WHERE id = ?").run(row.id);
    tasks.updateTaskError(db, row.task_id, '服务重启前图片任务尚未提交，请重新生成');
  }
  const rows = db.prepare("SELECT id,task_id FROM image_generations WHERE engine = 'comfyui' AND provider_task_id IS NOT NULL AND status = 'processing' AND deleted_at IS NULL").all();
  for (const row of rows) setImmediate(() => run(db, log, row.id, true));
  return rows.map(r => r.task_id);
}
function adopt(db, id, body = {}) {
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM image_generations WHERE id = ? AND deleted_at IS NULL AND status = 'completed'").get(Number(id));
    if (!row || !row.local_path) throw new Error('请选择已完成且已保存的图片');
    models.projectId(db, row);
    const now = new Date().toISOString();
    if (row.storyboard_id) {
      const type = body.frame_type || row.frame_type || 'first';
      if (!['first', 'storyboard_first', 'first_frame', 'last', 'storyboard_last', 'tail', 'last_frame'].includes(type)) throw new Error('该候选不是可选用的首尾帧');
      require('./storyboardFrameBinding').bindStoryboardFrameImage(db, row.storyboard_id, type, row.id, row.image_url, row.local_path);
    } else if (row.character_id || row.scene_id || row.prop_id) {
      const table = row.character_id ? 'characters' : row.scene_id ? 'scenes' : 'props', target = row.character_id || row.scene_id || row.prop_id;
      const old = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND deleted_at IS NULL`).get(target);
      const effectiveTarget = body.target || (row.character_id && json(row.generation_metadata)?.target_slot === 'nsfw' ? 'nsfw' : 'sfw');
      if (row.character_id && effectiveTarget === 'nsfw') {
        if (!['suggestive', 'explicit'].includes(String(old?.nsfw_level || '').toLowerCase())) {
          throw new Error('该角色未标记为成人向（suggestive/explicit），不能采纳到 NSFW 槽位');
        }
        db.prepare(`UPDATE characters SET nsfw_image_url = ?, nsfw_local_path = ?, updated_at = ? WHERE id = ?`).run(row.image_url, row.local_path, now, target);
        updateMetadata(db, row.id, { result_usage: 'selected', selected_at: now, selected_target: 'nsfw' });
        return { selected: true, target: 'nsfw', image_generation_id: row.id };
      }
      let extras = []; try { extras = JSON.parse(old.extra_images || '[]'); } catch {}
      if (!Array.isArray(extras)) extras = [];
      const previous = old.local_path || old.image_url;
      if (previous && !extras.includes(previous)) extras.push(previous);
      if (row.character_id) require('../utils/seedance2AssetGuards').markStaleOnCharacterMainImageDrift(db, { warn() {}, info() {} }, old, row);
      db.prepare(`UPDATE ${table} SET image_url = ?, local_path = ?, extra_images = ?, updated_at = ? WHERE id = ?`).run(row.image_url, row.local_path, JSON.stringify(extras), now, target);
    } else throw new Error('该图片没有关联人物、场景、道具或分镜');
    updateMetadata(db, row.id, { result_usage: 'selected', selected_at: now });
    return { selected: true, image_generation_id: row.id };
  })();
}
module.exports = { FIELDS, metadataFields, requestOptions, config, saveConfig, localSizeForAspectRatio, isCharacterReferenceSheetPrompt, isStoryboardNsfw, cropCharacterHeroPortrait, prepare, record, references, run, cancel, resume, recover, adopt };
