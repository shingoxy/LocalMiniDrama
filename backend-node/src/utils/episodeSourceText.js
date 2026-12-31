/**
 * 统一解析下游生成使用的剧集正文。
 *
 * - description 非空时作为唯一输入，不与 script_content/source_content 拼接。
 * - description 为空时回退到 script_content，兼容尚未填写 description 的旧剧集。
 * - 两者均为空时兜底回退到 source_content。
 */
function resolveEpisodeSourceText(episode) {
  if (!episode) return '';
  const description = String(episode.description ?? '').trim();
  if (description) return description;
  const scriptContent = String(episode.script_content ?? '').trim();
  if (scriptContent) return scriptContent;
  return String(episode.source_content ?? '').trim();
}

module.exports = { resolveEpisodeSourceText };
