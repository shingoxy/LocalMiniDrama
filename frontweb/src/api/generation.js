import request from '@/utils/request'

export const generationAPI = {
  /**
   * @param {string|number} dramaId
   * @param {{ episode_id?: string|number, outline?: string, count?: number, model?: string, scope?: 'drama'|'episode', overwrite_existing?: boolean }} [options] - scope='drama' 按全剧提取；episode_id/outline 仅旧单集模式使用
   */
  generateCharacters(dramaId, options = {}) {
    const body = { drama_id: dramaId }
    if (options.episode_id != null) body.episode_id = options.episode_id
    if (options.outline != null && String(options.outline).trim()) body.outline = options.outline
    if (options.count != null) body.count = options.count
    if (options.model != null) body.model = options.model
    if (options.scope != null) body.scope = options.scope
    if (options.overwrite_existing !== undefined) body.overwrite_existing = options.overwrite_existing === true
    return request.post('/generation/characters', body)
  },
  /** 根据故事梗概 + 风格/类型/集数 生成剧本；传 drama_id 时异步生成并入库，返回 { task_id, status } */
  generateStory(body) {
    return request.post('/generation/story', body)
  }
}
