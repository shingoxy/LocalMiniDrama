/**
 * 读取剧集在界面上展示/编辑的正文。
 *
 * 与后端生成链路保持一致：description 优先，为空时回退到旧的 script_content。
 */
export function resolveEpisodeScriptText(episode) {
  if (!episode) return ''
  const description = String(episode.description ?? '').trim()
  if (description) return description
  return String(episode.script_content ?? '').trim()
}
