// 本地生图模型感知提示词兼容层：SFW 5 档差异化选角词、Krea 2 / Qwen-Image 2.1 提示词与负向提示词适配

const CHARACTER_CASTING_PRESETS = Object.freeze({
  female: Object.freeze([
    Object.freeze({
      index: 0,
      key: 'cool_cinema',
      label: '清冷电影脸',
      directive: 'Distinct casting face: refined cool-toned Hong Kong / Taiwanese cinema actress bone structure, slender oval face, clean arched brows, expressive narrow-double-eyelid almond eyes, high straight delicate nose bridge, poised serene gaze, subtle cinematic beauty lighting, natural luminous skin.',
    }),
    Object.freeze({
      index: 1,
      key: 'gentle_first_love',
      label: '温婉初恋脸',
      directive: 'Distinct casting face: gentle East Asian film lead beauty, slightly softer heart-shaped face, bright round clear eyes with subtle aegyo-sal, soft natural brow curve, petite rounded nose tip, softly contoured lips, clean translucent complexion, fresh natural daylight charm.',
    }),
    Object.freeze({
      index: 2,
      key: 'glamorous_editorial',
      label: '明艳大气脸',
      directive: 'Distinct casting face: striking photogenic East Asian actress face, well-defined cheekbones and crisp jawline, larger deep-set bright eyes with crisp eyelashes, sculpted straight nose, balanced full lips, confident luminous editorial skin finish, dramatic clean beauty balance.',
    }),
    Object.freeze({
      index: 3,
      key: 'sweet_soft',
      label: '清甜柔美脸',
      directive: 'Distinct casting face: youthful delicate soft-featured East Asian face, softly rounded cheeks, gently downturned warm bright eyes, slim dainty nose bridge, rosy natural petal lips, bright even fair skin tone, airy natural movie portrait appeal.',
    }),
    Object.freeze({
      index: 4,
      key: 'refined_allure',
      label: '知性魅惑脸',
      directive: 'Distinct casting face: mature refined charismatic East Asian actress face, narrow sculpted melon-seed oval jawline, elongated phoenix-hinted eyes with subtle lift, elegant nose contour, refined defined cupid bow lips, smooth natural satin skin texture, understated captivating poise.',
    }),
  ]),
  male: Object.freeze([
    Object.freeze({
      index: 0,
      key: 'clean_cinema_boy',
      label: '清俊电影脸',
      directive: 'Distinct casting face: handsome clean-cut East Asian cinema actor bone structure, slender oval jawline, crisp straight brows, clear dark bright eyes, tall straight nose bridge, balanced natural lips, clean matte natural complexion, fresh leading-man poise.',
    }),
    Object.freeze({
      index: 1,
      key: 'sharp_angular',
      label: '棱角硬朗脸',
      directive: 'Distinct casting face: sharp masculine East Asian actor face, sculpted strong jawline and distinct cheekbones, slightly deeper-set focused eyes, straight defined brow bone, prominent nose ridge, crisp masculine profile, realistic clean healthy skin.',
    }),
    Object.freeze({
      index: 2,
      key: 'gentle_scholar',
      label: '温润儒雅脸',
      directive: 'Distinct casting face: refined approachable East Asian actor face, smooth harmonious oval contour, softer straight eyebrows, gentle clear single/inner-double eyelids, clean symmetrical nose, natural calm lip shape, soft even film lighting.',
    }),
    Object.freeze({
      index: 3,
      key: 'intense_star',
      label: '浓颜星相脸',
      directive: 'Distinct casting face: striking high-contrast handsome East Asian movie star face, thick well-groomed eyebrows, deep expressive bright eyes, strong sculpted nose bridge and chin, clean defined lower face, cinematic leading-actor presence.',
    }),
    Object.freeze({
      index: 4,
      key: 'fresh_urban',
      label: '清爽都市脸',
      directive: 'Distinct casting face: fresh modern urban East Asian actor face, lean balanced tapered jaw, clean bright eyes with natural warmth, straight modest nose, tidy crisp cheekbones, healthy clear complexion, understated natural charm.',
    }),
  ]),
});

const NEUTRAL_CASTING_PRESETS = Object.freeze([
  Object.freeze({ index: 0, key: 'cinema_1', label: '清冷骨相', directive: 'Distinct casting face: refined slim oval cinema bone structure, balanced serene features, luminous natural complexion.' }),
  Object.freeze({ index: 1, key: 'cinema_2', label: '温婉骨相', directive: 'Distinct casting face: softer approachable film-lead proportions, bright clear eyes, fresh translucent skin.' }),
  Object.freeze({ index: 2, key: 'cinema_3', label: '明艳骨相', directive: 'Distinct casting face: striking sculpted editorial proportions, crisp cheekbones, vivid clean eyes.' }),
  Object.freeze({ index: 3, key: 'cinema_4', label: '清甜骨相', directive: 'Distinct casting face: youthful delicate soft facial contours, warm clear gaze, bright even complexion.' }),
  Object.freeze({ index: 4, key: 'cinema_5', label: '知性骨相', directive: 'Distinct casting face: mature poised sculpted jawline, elongated refined eyes, understated cinematic appeal.' }),
]);

const QWEN21_DEFAULT_NEGATIVES = Object.freeze({
  prop: 'person, human, woman, man, body, torso, chest, waist, mannequin, hands, fingers, skin, wearing, model, cluttered room, blurry, lowres, watermark',
  character: 'plastic skin, waxy face, oily skin, uncanny valley, deformed hands, extra fingers, distorted eyes, asymmetrical face, cross-eyed, garbled text, blurry face, oversaturated, lowres, bad anatomy, watermark',
  scene: 'people, person, human silhouette, distorted architecture, warped perspective, garbled text, blurry, lowres, oversaturated, watermark',
});

/** 识别角色提示词中的性别（优先读取尾部 GENDER: 标记） */
function detectPromptGender(text) {
  const s = String(text || '');
  if (/GENDER:\s*female\b/i.test(s)) return 'female';
  if (/GENDER:\s*male\b/i.test(s)) return 'male';
  if (/女性|女演员|少女|熟女|妇人|女孩/.test(s) && !/男性|男演员|少年|男子|男孩/.test(s)) return 'female';
  if (/男性|男演员|少年|男子|男孩/.test(s) && !/女性|女演员|少女|熟女|妇人|女孩/.test(s)) return 'male';
  return 'neutral';
}

/** 仅在选角抽卡的瞬时提示词中柔化易显老/路人化的措辞，绝不改写数据库原提示词 */
function softenPassportPhotoPhrasing(text) {
  return String(text || '')
    .replace(/证件照式平静/g, '自然平静的电影选角神态')
    .replace(/无妆感或极薄裸妆/g, '清透自然电影妆效')
    .replace(/面部无妆感|无妆感/g, '清透自然电影妆效')
    .replace(/极薄裸妆/g, '清透自然淡妆')
    .replace(/毛孔粗大/g, '自然细腻真实肤质');
}

/** 清理会干扰 Qwen-Image 2.1 / Krea 2 文本渲染的 Markdown 装饰符 */
function cleanMarkdownNoise(text) {
  return String(text || '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\r?\n){3,}/g, '\n\n')
    .trim();
}

/** 合并负向提示词并按大小写不敏感去重 */
function mergeNegativePrompt(userNeg, defaultNeg) {
  const out = [];
  const seen = new Set();
  for (const raw of [userNeg, defaultNeg]) {
    if (!raw) continue;
    for (const part of String(raw).split(/[,，]/)) {
      const token = part.trim();
      if (!token) continue;
      const key = token.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(token);
      }
    }
  }
  return out.join(', ');
}

function getCastingPreset(text, presetIndex) {
  const gender = detectPromptGender(text);
  const pool = gender === 'female'
    ? CHARACTER_CASTING_PRESETS.female
    : gender === 'male'
      ? CHARACTER_CASTING_PRESETS.male
      : NEUTRAL_CASTING_PRESETS;
  const idx = ((Number(presetIndex) % pool.length) + pool.length) % pool.length;
  return pool[idx];
}

/**
 * 按本地生图底模（Krea 2 / Qwen-Image 2.1）与用途/槽位适配提示词与负向提示词：
 * - SFW 角色抽卡传 castingPresetIndex 时注入 5 档差异化高颜值骨相微调词（NSFW 严格锁脸不注入）；
 * - Qwen-Image 2.1 清理过度锐化堆词、补充光学自然肤质锚点并合并默认负向提示词；
 * - Krea 2 清理 Markdown 噪声，不强加负向提示词（尊重 8 步 CFG=1 / ConditioningZeroOut 架构）。
 */
function adaptLocalImagePromptForModel({ modelKey, purpose, targetSlot, prompt, negativePrompt, castingPresetIndex } = {}) {
  let nextPrompt = cleanMarkdownNoise(prompt);
  let nextNegative = negativePrompt == null ? '' : String(negativePrompt).trim();
  let castingPreset = null;

  const isSfwCharacterCasting =
    purpose === 'character'
    && targetSlot !== 'nsfw'
    && Number.isInteger(castingPresetIndex)
    && castingPresetIndex >= 0;

  if (isSfwCharacterCasting) {
    castingPreset = getCastingPreset(nextPrompt, castingPresetIndex);
    nextPrompt = softenPassportPhotoPhrasing(nextPrompt);
    const castingLine = `[CASTING VARIANT ${castingPreset.index + 1}/5 — ${castingPreset.label}] Strictly preserve the specified age, gender, hairstyle, outfit, and body build; differentiate ONLY facial bone structure and camera-ready film appeal. ${castingPreset.directive}`;
    nextPrompt = `${castingLine}\n\n${nextPrompt}`;
  }

  const key = String(modelKey || '').toLowerCase();
  if (key === 'local:qwen-image-2.1') {
    // 25 步 Qwen-Image 2.1 下去除多余的 hyperrealism 堆词，避免蜡像/塑料感
    nextPrompt = nextPrompt
      .replace(/,\s*hyperrealism\b/gi, '')
      .replace(/\bhyperrealism\s*,\s*/gi, '')
      .trim();

    if (purpose === 'character') {
      nextPrompt = `${nextPrompt}\n\nnatural optical film portrait lighting, balanced facial proportions, realistic translucent skin tone (avoid waxy or plastic sheen).`;
    }

    const defaultNeg = purpose === 'prop'
      ? QWEN21_DEFAULT_NEGATIVES.prop
      : purpose === 'scene'
        ? QWEN21_DEFAULT_NEGATIVES.scene
        : QWEN21_DEFAULT_NEGATIVES.character;
    nextNegative = mergeNegativePrompt(nextNegative, defaultNeg);
  }

  return {
    prompt: nextPrompt,
    negativePrompt: nextNegative,
    castingPreset,
  };
}

module.exports = {
  CHARACTER_CASTING_PRESETS,
  QWEN21_DEFAULT_NEGATIVES,
  detectPromptGender,
  softenPassportPhotoPhrasing,
  cleanMarkdownNoise,
  adaptLocalImagePromptForModel,
};
