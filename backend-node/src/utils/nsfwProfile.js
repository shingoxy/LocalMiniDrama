// 角色成人档案字段的规范化工具（仅文本档案，不触发生图）
const NSFW_LEVELS = Object.freeze(['none', 'suggestive', 'explicit']);

function parseNsfwLevel(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return NSFW_LEVELS.includes(normalized) ? normalized : null;
}

function normalizeNsfwLevel(value) {
  return parseNsfwLevel(value) || 'none';
}

function normalizeAdultProfile(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    const text = value.trim();
    return text || null;
  }
  if (typeof value === 'object') {
    try {
      const text = JSON.stringify(value, null, 2);
      return text && text !== '{}' ? text : null;
    } catch (_) {
      return null;
    }
  }
  const text = String(value).trim();
  return text || null;
}

/**
 * 规范化 AI 提取或新增角色的成人档案。
 * 标准模式下强制保持 none/null；18+ 模式下 nsfw_level 非法时回退 none。
 */
function normalizeCharacterNsfw(input = {}, adultMode = true) {
  if (!adultMode) return { nsfw_level: 'none', adult_profile: null };
  const level = normalizeNsfwLevel(input.nsfw_level ?? input.nsfwLevel);
  const profile = level === 'none'
    ? null
    : normalizeAdultProfile(input.adult_profile ?? input.adultProfile);
  return { nsfw_level: level, adult_profile: profile };
}

/**
 * 手工编辑场景：仅在 patch 显式携带字段时才改变；level=none 时清空档案。
 * 返回 { changed, nsfw_level, adult_profile } 或 { error }。
 */
function resolveNsfwPatch(existing, patch = {}) {
  const hasLevel = patch && Object.prototype.hasOwnProperty.call(patch, 'nsfw_level') && patch.nsfw_level !== undefined;
  const hasProfile = patch && Object.prototype.hasOwnProperty.call(patch, 'adult_profile') && patch.adult_profile !== undefined;
  let level = parseNsfwLevel(existing?.nsfw_level) || 'none';
  let profile = existing?.adult_profile ?? null;
  if (!hasLevel && !hasProfile) return { changed: false, nsfw_level: level, adult_profile: profile };
  if (hasLevel) {
    const parsed = parseNsfwLevel(patch.nsfw_level);
    if (!parsed) return { error: 'nsfw_level 仅支持 none / suggestive / explicit' };
    level = parsed;
  }
  if (hasProfile) profile = normalizeAdultProfile(patch.adult_profile);
  if (level === 'none') profile = null;
  return { changed: true, nsfw_level: level, adult_profile: profile };
}

module.exports = {
  NSFW_LEVELS,
  parseNsfwLevel,
  normalizeNsfwLevel,
  normalizeAdultProfile,
  normalizeCharacterNsfw,
  resolveNsfwPatch,
};
