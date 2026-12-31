import { ref, reactive, watch, computed } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { characterAPI } from '@/api/characters'
import { characterLibraryAPI } from '@/api/characterLibrary'
import { dramaAPI } from '@/api/drama'
import { generationAPI } from '@/api/generation'
import { uploadAPI } from '@/api/upload'
import { useGenerationTaskStore, GEN_RESOURCE } from '@/stores/generationTaskStore'
import { buildExtractTaskMeta, isEpisodeExtractRunning, isDramaExtractRunning } from '@/composables/useGenerationTaskSync'

/**
 * 角色管理 Composable
 * @param {object} deps - 共享依赖
 * @param {object} deps.store - Pinia store
 * @param {import('vue').ComputedRef} deps.dramaId
 * @param {import('vue').ComputedRef} deps.currentEpisodeId
 * @param {Function} deps.getSelectedStyle - 获取当前生成风格
 * @param {Function} deps.loadDrama - 重新加载剧集数据
 * @param {Function} deps.pollTask - 轮询异步任务
 * @param {Function} deps.pollUntilResourceHasImage - 等待资源有图片
 * @param {Function} deps.hasAssetImage - 判断资源是否有图片
 */
export function useCharacters(deps) {
  const { store, dramaId, currentEpisodeId, getSelectedStyle, getSkipAiOnImageGen = () => false, loadDrama, pollTask, pollUntilResourceHasImage, hasAssetImage } = deps
  const genStore = useGenerationTaskStore()

  function buildCharImageMeta(char) {
    const dramaTitle = store.drama?.title || ''
    const epNum = store.currentEpisode?.episode_number
    const epLabel = dramaTitle ? `${dramaTitle} · 第${epNum ?? ''}集` : `第${epNum ?? ''}集`
    return {
      dramaId: dramaId.value,
      episodeId: currentEpisodeId.value,
      dramaTitle,
      episodeNumber: epNum,
      resourceType: GEN_RESOURCE.CHAR_IMAGE,
      resourceId: char.id,
      label: `${epLabel} 角色图: ${char.name || char.id}`,
    }
  }

  function dataUrlToFile(dataUrl, filename) {
    const arr = dataUrl.split(',')
    const mime = (arr[0].match(/:(.*?);/) || [])[1] || 'image/png'
    const bstr = atob(arr[1])
    let n = bstr.length
    const u8arr = new Uint8Array(n)
    while (n--) u8arr[n] = bstr.charCodeAt(n)
    return new File([u8arr], filename || 'reference.png', { type: mime })
  }

  // ── 角色弹窗状态 ─────────────────────────────────────
  const showEditCharacter = ref(false)
  const editCharacterForm = ref(null)
  const editCharacterSaving = ref(false)
  const editCharacterPromptGenerating = ref(false)
  const editCharacterNsfwPromptGenerating = ref(false)
  const extractingCharAppearance = ref(false)
  const extractingAnchors = ref(false)
  const addCharRefImage = ref(null)   // { dataUrl, filename }
  const addCharRefFileInput = ref(null)
  let editCharacterPollTimer = null

  // ── 角色生成状态 ──────────────────────────────────────
  /** 全剧角色提取任务（切集不丢失 loading） */
  const charactersWholeGenerating = computed(() =>
    isDramaExtractRunning(genStore, dramaId.value, GEN_RESOURCE.EXTRACT_CHARACTERS)
  )
  /** 兼容旧单集提取任务的 loading 展示 */
  const charactersGenerating = computed(() =>
    charactersWholeGenerating.value
    || isEpisodeExtractRunning(genStore, dramaId.value, currentEpisodeId.value, GEN_RESOURCE.EXTRACT_CHARACTERS)
  )
  const generatingCharIds = reactive(new Set())
  const generatingCharNsfwIds = reactive(new Set())
  const MULTI_SEED_COUNT = 5
  const multiSeedSavingIds = reactive(new Set())
  const charDrawProgress = reactive({})
  const charDrawStopping = reactive(new Set())
  const charNsfwDrawProgress = reactive({})
  const charNsfwDrawStopping = reactive(new Set())
  const batchCharPromptRunning = ref(false)
  const batchCharPromptStopping = ref(false)
  const batchCharPromptProgress = ref({ current: 0, total: 0, failed: 0 })
  const batchCharImageRunning = ref(false)
  const batchCharImageStopping = ref(false)
  const batchCharImageMode = ref('')
  const batchCharImageProgress = ref({ current: 0, total: 0, failed: 0, label: '' })
  // 每张 NSFW 角色图独立记录是否已解除毛玻璃遮罩（默认全部隐藏）
  const revealedNsfwIds = reactive(new Set())
  const sd2CertifyingId = ref(null)
  const showCharSd2Cert = ref(false)
  const charSd2CertPayload = ref(null)
  const sd2VoiceUploadingId = ref(null)

  // ── 角色库状态 ────────────────────────────────────────
  const showCharLibrary = ref(false)
  const charLibraryList = ref([])
  const charLibraryLoading = ref(false)
  const charLibraryPage = ref(1)
  const charLibraryPageSize = ref(20)
  const charLibraryTotal = ref(0)
  const charLibraryKeyword = ref('')
  const showEditCharLibrary = ref(false)
  const editCharLibraryForm = ref(null)
  const editCharLibrarySaving = ref(false)
  const addingCharToLibraryId = ref(null)
  const addingCharToMaterialId = ref(null)
  const addingCharFromLibraryId = ref(null)
  let charLibraryKeywordTimer = null

  /** 角色库弹窗 Tab：library | drama | team */
  const charLibraryTab = ref('library')
  const dramaAllCharList = ref([])
  const dramaAllCharLoading = ref(false)
  const dramaAllCharPage = ref(1)
  const dramaAllCharPageSize = ref(20)
  const dramaAllCharTotal = ref(0)
  const dramaAllCharKeyword = ref('')
  let dramaAllCharKeywordTimer = null


  // ── 常量 ──────────────────────────────────────────────
  const CHAR_ROLE_LABEL = { main: '主角', supporting: '配角', minor: '次要角色' }
  function charRoleLabel(role) { return CHAR_ROLE_LABEL[role] || role || '' }
  const NSFW_LEVEL_LABEL = { none: '普通', suggestive: '暗示', explicit: '露骨' }
  function charNsfwLabel(level) { return NSFW_LEVEL_LABEL[level] || NSFW_LEVEL_LABEL.none }

  // ── 核心函数 ──────────────────────────────────────────
  async function onGenerateCharacters() {
    if (!store.dramaId) return
    let overwriteExisting = false
    const existingCount = (store.drama?.characters || []).length
    if (existingCount > 0) {
      try {
        await ElMessageBox.confirm(
          `当前已有 ${existingCount} 个角色。重新提取时，请选择保留已有设定（仅新增与补空）或覆盖更新已有角色字段。`,
          '重新提取全剧角色',
          {
            type: 'warning',
            distinguishCancelAndClose: true,
            confirmButtonText: '保留已有设定（仅新增与补空）',
            cancelButtonText: '覆盖更新已有角色字段',
          }
        )
        overwriteExisting = false
      } catch (action) {
        if (action === 'cancel') overwriteExisting = true
        else return false
      }
    }
    // 全剧角色库：读取整部小说/所有分集原文，一次提取、跨段合并去重并回链到各集，不再只看当前一集
    const meta = buildExtractTaskMeta(store, dramaId.value, null, GEN_RESOURCE.EXTRACT_CHARACTERS, '提取角色')
    genStore.markRunning(meta)
    let taskStateHandled = false
    let failed = false
    try {
      const res = await generationAPI.generateCharacters(store.dramaId, {
        scope: 'drama',
        overwrite_existing: overwriteExisting,
      })
      const taskId = res?.task_id
      if (taskId) {
        // 全剧提取按分片串行/并发调用模型，耗时可能超过默认 15 分钟轮询窗口，延长到 2 小时。
        const pollRes = await pollTask(taskId, () => loadDrama(), meta, { maxAttempts: 3600 })
        taskStateHandled = true
        if (pollRes?.status === 'failed' || pollRes?.status === 'cancelled') {
          failed = true
          return false
        }
        if (pollRes?.status === 'timeout') {
          failed = true
          ElMessage.warning('全剧角色提取仍在处理中，请稍后刷新页面查看结果')
          return false
        }
        ElMessage.success('角色生成完成')
        return true
      } else {
        await loadDrama()
        return true
      }
    } catch (e) {
      ElMessage.error(e.message || '生成失败')
      failed = true
      return false
    } finally {
      if (!taskStateHandled) {
        if (failed) genStore.markFailed(meta, '角色提取失败')
        else genStore.markDone(meta)
      }
    }
  }

  function formatAliasesText(aliases) {
    if (Array.isArray(aliases)) return aliases.map((a) => String(a || '').trim()).filter(Boolean).join('、')
    if (typeof aliases === 'string') {
      const trimmed = aliases.trim()
      if (!trimmed) return ''
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed)
          if (Array.isArray(parsed)) return parsed.map((a) => String(a || '').trim()).filter(Boolean).join('、')
        } catch (_) {}
      }
      return trimmed
    }
    return ''
  }

  function parseAliasesText(text) {
    return String(text || '')
      .split(/[,，、;；|/\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
  }

  function isNsfwEligible(char) {
    const lv = String(char?.nsfw_level || '').trim().toLowerCase()
    return lv === 'suggestive' || lv === 'explicit'
  }
  function hasNsfwImage(char) {
    return !!(char?.nsfw_image_url || char?.nsfw_local_path)
  }
  function resolveLocalOrRemoteUrl(localPath, remoteUrl) {
    const lp = localPath && String(localPath).trim()
    if (lp) return '/static/' + lp.replace(/^\//, '')
    const u = remoteUrl && String(remoteUrl).trim()
    return u || ''
  }
  function nsfwPreviewUrl(char) {
    if (!char) return ''
    return resolveLocalOrRemoteUrl(char.nsfw_local_path, char.nsfw_image_url)
      || resolveLocalOrRemoteUrl(char.nsfw_image_candidate?.local_path, char.nsfw_image_candidate?.image_url)
  }
  function isNsfwRevealed(key) {
    return revealedNsfwIds.has(String(key))
  }
  function toggleNsfwReveal(key) {
    const k = String(key)
    if (revealedNsfwIds.has(k)) revealedNsfwIds.delete(k)
    else revealedNsfwIds.add(k)
  }

  /** 主角默认开启 5 张不同 Seed 抽卡，其他角色按 multi_seed 持久化开关决定 */
  function isMultiSeedEnabled(char) {
    if (char && char.multi_seed !== null && char.multi_seed !== undefined) {
      return Boolean(Number(char.multi_seed))
    }
    return String(char?.role || '').toLowerCase() === 'main'
  }

  /** 生成 count 个互不相同的正整数随机 Seed */
  function generateDistinctSeeds(count) {
    const target = Math.max(1, Number(count) || 1)
    const out = []
    const seen = new Set()
    const max = 2147483647
    while (out.length < target) {
      let n = 0
      if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        const buf = new Uint32Array(1)
        crypto.getRandomValues(buf)
        n = (buf[0] % max) + 1
      } else {
        n = Math.floor(Math.random() * max) + 1
      }
      if (!seen.has(n)) {
        seen.add(n)
        out.push(n)
      }
    }
    return out
  }

  function applyLocalMultiSeedValue(charId, value) {
    for (const list of [store.drama?.characters, store.currentEpisode?.characters]) {
      if (!Array.isArray(list)) continue
      const hit = list.find((c) => Number(c.id) === Number(charId))
      if (hit) hit.multi_seed = value
    }
    if (editCharacterForm.value && Number(editCharacterForm.value.id) === Number(charId)) {
      editCharacterForm.value.multi_seed = value
    }
  }

  async function onToggleCharMultiSeed(char, checked) {
    if (!char?.id || multiSeedSavingIds.has(char.id)) return
    const prev = char.multi_seed == null ? null : Number(char.multi_seed)
    const next = checked ? 1 : 0
    applyLocalMultiSeedValue(char.id, next)
    multiSeedSavingIds.add(char.id)
    try {
      await characterAPI.update(char.id, { multi_seed: next })
    } catch (e) {
      applyLocalMultiSeedValue(char.id, prev)
      ElMessage.error(e.message || '保存多Seed抽卡设置失败')
    } finally {
      multiSeedSavingIds.delete(char.id)
    }
  }

  function stopCharDraw(charId, kind = 'sfw') {
    if (kind === 'nsfw') charNsfwDrawStopping.add(charId)
    else charDrawStopping.add(charId)
  }

  function openAddCharacter() {
    editCharacterForm.value = {
      name: '',
      aliasesText: '',
      role: '',
      multi_seed: null,
      appearance: '',
      personality: '',
      description: '',
      polished_prompt: '',
      polished_prompt_nsfw: '',
      image_candidates: [],
      nsfw_image_url: '',
      nsfw_local_path: '',
      nsfw_image_candidate: null,
      nsfw_image_candidates: [],
      nsfw_level: 'none',
      adult_profile: ''
    }
    showEditCharacter.value = true
  }

  function stopCharacterPromptPoll() {
    if (editCharacterPollTimer) {
      clearInterval(editCharacterPollTimer)
      editCharacterPollTimer = null
    }
  }

  function editCharacter(char) {
    stopCharacterPromptPoll()
    editCharacterForm.value = {
      id: char.id,
      name: char.name || '',
      aliasesText: formatAliasesText(char.aliases),
      role: char.role || '',
      multi_seed: char.multi_seed == null ? null : Number(char.multi_seed),
      appearance: char.appearance || '',
      personality: char.personality || '',
      description: char.description || '',
      polished_prompt: char.polished_prompt || '',
      polished_prompt_nsfw: char.polished_prompt_nsfw || '',
      image_url: char.image_url || '',
      local_path: char.local_path || '',
      image_candidate: char.image_candidate || null,
      image_candidates: char.image_candidates || [],
      nsfw_image_url: char.nsfw_image_url || '',
      nsfw_local_path: char.nsfw_local_path || '',
      nsfw_image_candidate: char.nsfw_image_candidate || null,
      nsfw_image_candidates: char.nsfw_image_candidates || [],
      ref_image: char.ref_image || '',
      identity_anchors: char.identity_anchors || '',
      stages: char.stages ? (typeof char.stages === 'string' ? char.stages : JSON.stringify(char.stages, null, 2)) : '',
      nsfw_level: char.nsfw_level || 'none',
      adult_profile: char.adult_profile || '',
    }
    showEditCharacter.value = true
    if (!char.polished_prompt && char.id && (char.appearance || char.description)) {
      editCharacterPromptGenerating.value = true
      let elapsed = 0
      editCharacterPollTimer = setInterval(async () => {
        elapsed += 3
        try {
          const res = await characterAPI.get(char.id)
          const prompt = res?.character?.polished_prompt
          if (prompt) {
            if (editCharacterForm.value?.id === char.id) {
              editCharacterForm.value.polished_prompt = prompt
            }
            stopCharacterPromptPoll()
            editCharacterPromptGenerating.value = false
          } else if (elapsed >= 60) {
            stopCharacterPromptPoll()
            editCharacterPromptGenerating.value = false
          }
        } catch (_) {
          stopCharacterPromptPoll()
          editCharacterPromptGenerating.value = false
        }
      }, 3000)
    }
  }

  async function saveCharRefImageIfAny(characterId) {
    const refImg = addCharRefImage.value
    if (!refImg || !characterId) return
    try {
      const file = dataUrlToFile(refImg.dataUrl, refImg.filename || 'reference.png')
      const uploadRes = await uploadAPI.uploadImage(file, { dramaId: dramaId.value })
      const refPath = uploadRes.local_path || uploadRes.url || ''
      await characterAPI.putRefImage(characterId, refPath)
    } catch (e) {
      console.warn('[saveCharRefImage] 保存参考图失败:', e.message)
    }
  }

  async function submitEditCharacter() {
    const form = editCharacterForm.value
    if (!form?.name?.trim() || !store.dramaId) return
    editCharacterSaving.value = true
    try {
      if (form.id) {
        await characterAPI.update(form.id, {
          name: form.name.trim(),
          aliases: parseAliasesText(form.aliasesText),
          role: form.role || undefined,
          ...(form.multi_seed !== undefined ? { multi_seed: form.multi_seed } : {}),
          appearance: form.appearance || undefined,
          personality: form.personality || undefined,
          description: form.description || undefined,
          polished_prompt: form.polished_prompt || undefined,
          polished_prompt_nsfw: (form.nsfw_level || 'none') === 'none' ? '' : (form.polished_prompt_nsfw || ''),
          stages: form.stages ? form.stages.trim() || undefined : undefined,
          nsfw_level: form.nsfw_level || 'none',
          adult_profile: (form.nsfw_level || 'none') === 'none' ? '' : (form.adult_profile || '')
        })
        await saveCharRefImageIfAny(form.id)
        ElMessage.success('角色已保存')
      } else {
        const existing = (store.drama?.characters || []).map((c) => ({
          id: c.id,
          name: c.name || '',
          role: c.role || undefined,
          description: c.description || undefined,
          personality: c.personality || undefined,
          appearance: c.appearance || undefined,
          image_url: c.image_url || undefined,
          local_path: c.local_path || undefined
        }))
        await dramaAPI.saveCharacters(store.dramaId, {
          characters: [...existing, {
            name: form.name.trim(),
            aliases: parseAliasesText(form.aliasesText),
            role: form.role || undefined,
            appearance: form.appearance || undefined,
            personality: form.personality || undefined,
            description: form.description || undefined,
            nsfw_level: form.nsfw_level || 'none',
            adult_profile: (form.nsfw_level || 'none') === 'none' ? '' : (form.adult_profile || '')
          }],
          episode_id: currentEpisodeId.value ?? undefined
        })
        await loadDrama()
        if (addCharRefImage.value) {
          const newChar = (store.drama?.characters || []).find(c => c.name === form.name.trim())
          if (newChar?.id) await saveCharRefImageIfAny(newChar.id)
        }
        ElMessage.success('角色已添加')
      }
      await loadDrama()
      showEditCharacter.value = false
    } catch (e) {
      ElMessage.error(e.message || (form.id ? '保存失败' : '添加失败'))
    } finally {
      editCharacterSaving.value = false
    }
  }

  async function doGenerateCharacterPrompt(variant = 'sfw') {
    const form = editCharacterForm.value
    if (!form?.id) return
    editCharacterPromptGenerating.value = true
    try {
      const res = await characterAPI.generatePrompt(form.id, undefined, getSelectedStyle(), { variant })
      if (res?.polished_prompt) {
        form.polished_prompt = res.polished_prompt
      }
      if (res?.polished_prompt_nsfw) {
        form.polished_prompt_nsfw = res.polished_prompt_nsfw
      }
      if (res?.polished_prompt || res?.polished_prompt_nsfw) {
        ElMessage.success('提示词已生成')
        await loadDrama()
      }
    } catch (e) {
      ElMessage.error(e.message || '生成提示词失败')
    } finally {
      editCharacterPromptGenerating.value = false
    }
  }

  async function doGenerateCharacterNsfwPrompt() {
    const form = editCharacterForm.value
    if (!form?.id) return
    editCharacterNsfwPromptGenerating.value = true
    try {
      const res = await characterAPI.generatePrompt(form.id, undefined, getSelectedStyle(), { variant: 'nsfw' })
      if (res?.polished_prompt) form.polished_prompt = res.polished_prompt
      if (res?.polished_prompt_nsfw) {
        form.polished_prompt_nsfw = res.polished_prompt_nsfw
        ElMessage.success('NSFW 提示词已生成')
        await loadDrama()
      }
    } catch (e) {
      ElMessage.error(e.message || '生成 NSFW 提示词失败')
    } finally {
      editCharacterNsfwPromptGenerating.value = false
    }
  }

  async function doExtractCharFromImage() {
    const form = editCharacterForm.value
    if (!form?.id) return
    extractingCharAppearance.value = true
    try {
      const res = await characterAPI.extractFromImage(form.id)
      if (res?.appearance) {
        form.appearance = res.appearance
        ElMessage.success('已从图片提取外貌描述')
      }
    } catch (e) {
      ElMessage.error(e.message || '提取失败，请检查角色是否已上传参考图片')
    } finally {
      extractingCharAppearance.value = false
    }
  }

  async function clearCharRefImage() {
    const form = editCharacterForm.value
    if (!form?.id) return
    try {
      await characterAPI.putRefImage(form.id, null)
      form.ref_image = ''
      ElMessage.success('参考图已移除')
    } catch (e) {
      ElMessage.error('移除失败')
    }
  }

  function onCloseCharDialog() {
    showEditCharacter.value = false
    stopCharacterPromptPoll()
    editCharacterPromptGenerating.value = false
    editCharacterNsfwPromptGenerating.value = false
    addCharRefImage.value = null
  }

  async function onDeleteCharacter(char) {
    try {
      await ElMessageBox.confirm(
        `确定要删除角色「${(char.name || '未命名').slice(0, 20)}」吗？此操作不可恢复。`,
        '删除确认',
        { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
      )
      await characterAPI.delete(char.id)
      await loadDrama()
      ElMessage.success('角色已删除')
    } catch (e) {
      if (e === 'cancel') return
      ElMessage.error(e.message || '删除失败')
    }
  }

  async function onBatchGenerateCharacterPrompts({ forceAll = false, silent = false } = {}) {
    if (batchCharPromptRunning.value) return { ok: false, skipped: true }
    // 统一面向全剧全部角色，无需逐集切换生成提示词
    const list = (store.drama?.characters?.length ? store.drama.characters : store.currentEpisode?.characters) ?? []
    if (!list.length) {
      if (!silent) ElMessage.info('暂无角色')
      return { ok: true, total: 0, failed: 0 }
    }
    const needsSfw = (c) => forceAll || !String(c.polished_prompt || '').trim()
    const needsNsfw = (c) => isNsfwEligible(c) && (forceAll || !String(c.polished_prompt_nsfw || '').trim())
    let todo = list.filter((c) => needsSfw(c) || needsNsfw(c))
    if (!todo.length && !silent) {
      try {
        await ElMessageBox.confirm(
          `全剧 ${list.length} 个角色的 SFW / NSFW 提示词均已就绪，是否全部重新生成？`,
          '批量生成角色提示词',
          { confirmButtonText: '重新生成', cancelButtonText: '取消', type: 'info' }
        )
        forceAll = true
        todo = [...list]
      } catch {
        return { ok: true, cancelled: true, total: 0, failed: 0 }
      }
    }
    if (!todo.length) return { ok: true, total: 0, failed: 0 }

    batchCharPromptRunning.value = true
    batchCharPromptStopping.value = false
    batchCharPromptProgress.value = { current: 0, total: todo.length, failed: 0 }
    let failed = 0
    let current = 0
    try {
      for (const c of todo) {
        if (batchCharPromptStopping.value) break
        // 严格顺序：缺 SFW 时先 SFW 再按需接 NSFW（both）；仅缺 NSFW 时单独生成 nsfw
        const variant = needsSfw(c) ? (isNsfwEligible(c) ? 'both' : 'sfw') : 'nsfw'
        try {
          await characterAPI.generatePrompt(c.id, undefined, getSelectedStyle(), { variant })
        } catch (e) {
          failed++
          if (!silent) ElMessage.error(`角色「${c.name || c.id}」提示词失败：${e.message || e}`)
        }
        current++
        batchCharPromptProgress.value = { current, total: todo.length, failed }
      }
      await loadDrama()
      if (!silent) {
        if (batchCharPromptStopping.value) ElMessage.info('批量生成角色提示词已停止')
        else if (failed === 0) ElMessage.success(`角色提示词已生成（共 ${current} 个）`)
        else ElMessage.warning(`角色提示词完成 ${current - failed}/${todo.length} 个，失败 ${failed} 个`)
      }
      return { ok: failed === 0, total: todo.length, current, failed, stopped: batchCharPromptStopping.value }
    } finally {
      batchCharPromptRunning.value = false
      batchCharPromptStopping.value = false
    }
  }

  async function onGenerateCharacterNsfwImage(char, { skipConfirm = false, silent = false, seed = undefined, drawCount = undefined } = {}) {
    if (!isNsfwEligible(char)) {
      if (!silent) ElMessage.info('该角色 NSFW 等级为 none，无需生成 NSFW 角色图')
      return { ok: false, skipped: true }
    }
    if (!hasAssetImage(char) && !skipConfirm) {
      try {
        await ElMessageBox.confirm(
          '该角色尚未生成 SFW 主图，建议先生成 SFW 主图以锁定同一张脸。是否仍直接生成 NSFW 角色图？',
          '建议先生成 SFW 主图',
          { confirmButtonText: '继续直接生成', cancelButtonText: '取消', type: 'warning' }
        )
      } catch {
        return { ok: false, cancelled: true }
      }
    }
    const total = drawCount != null ? Math.max(1, Number(drawCount)) : (isMultiSeedEnabled(char) ? MULTI_SEED_COUNT : 1)
    const seeds = seed != null ? [seed] : generateDistinctSeeds(total)
    const meta = {
      ...buildCharImageMeta(char),
      resourceId: `${char.id}:nsfw`,
      label: `${store.drama?.title || ''} 角色NSFW图: ${char.name || char.id}`,
    }
    generatingCharNsfwIds.add(char.id)
    charNsfwDrawStopping.delete(char.id)
    genStore.markRunning(meta)
    let done = 0
    let failed = 0
    let lastError = ''
    let lastResultUsage = null
    try {
      for (let i = 0; i < total; i++) {
        if (charNsfwDrawStopping.has(char.id)) break
        charNsfwDrawProgress[char.id] = { current: i + 1, total }
        try {
          const imageOpts = {
            ...(getSkipAiOnImageGen() ? { skip_ai_polish: true } : {}),
            variant: 'nsfw',
            target: 'nsfw',
            seed: seeds[i],
          }
          const res = await characterAPI.generateImage(char.id, undefined, getSelectedStyle(), imageOpts)
          const taskId = res?.image_generation?.task_id ?? res?.task_id
          if (taskId) {
            const pollRes = await pollTask(taskId, undefined, meta)
            if (pollRes?.status === 'failed') {
              failed++
              lastError = pollRes.error || '生成失败'
              if (!silent && total === 1) ElMessage.error(`NSFW 角色图失败：${lastError}`)
            } else if (pollRes?.status === 'completed') {
              lastResultUsage = pollRes.result?.result_usage || null
              await loadDrama()
            } else {
              failed++
            }
          } else {
            await loadDrama()
          }
        } catch (e) {
          failed++
          lastError = e.message || '提交 NSFW 角色图失败'
          if (!silent && total === 1) ElMessage.error(lastError)
        }
        done++
      }
      if (!silent) {
        if (total > 1) {
          const okCount = done - failed
          if (charNsfwDrawStopping.has(char.id)) ElMessage.info(`NSFW 多Seed抽卡已停止（已完成 ${okCount}/${total} 张，默认毛玻璃隐藏）`)
          else if (failed === 0) ElMessage.success(`已生成 ${okCount}/${total} 张 NSFW 候选图（默认毛玻璃隐藏），请在卡池中对比选用`)
          else ElMessage.warning(`NSFW 候选完成 ${okCount}/${total} 张，失败 ${failed} 张`)
        } else if (failed === 0) {
          ElMessage.success(lastResultUsage === 'candidate' ? 'NSFW 候选已生成（默认毛玻璃隐藏）' : 'NSFW 角色图已生成（默认毛玻璃隐藏）')
        }
      }
      return { ok: failed === 0 && done > 0, done, total, failed, error: lastError }
    } finally {
      generatingCharNsfwIds.delete(char.id)
      delete charNsfwDrawProgress[char.id]
      charNsfwDrawStopping.delete(char.id)
      genStore.markDone(meta)
    }
  }

  /**
   * 阶段一：仅批量生成全剧 SFW 角色图（多 Seed 角色自动展开 5 张 + 5 档差异化选角词）。
   * 完成后如仍有待生成的 NSFW 角色，弹窗引导用户先挑脸再执行阶段二，避免锁错脸浪费算力。
   */
  async function onBatchGenerateAllSfwCharacterImages({ forceAll = false, silent = false } = {}) {
    if (batchCharImageRunning.value) return { ok: false, skipped: true }
    const list = (store.drama?.characters?.length ? store.drama.characters : store.currentEpisode?.characters) ?? []
    if (!list.length) {
      if (!silent) ElMessage.info('暂无角色')
      return { ok: true, total: 0, current: 0, failed: 0 }
    }
    const buildQueue = (force) => {
      const q = []
      for (const c of list) {
        if (!force && hasAssetImage(c)) continue
        const count = isMultiSeedEnabled(c) ? MULTI_SEED_COUNT : 1
        const seeds = generateDistinctSeeds(count)
        for (let i = 0; i < count; i++) {
          q.push({
            char: c,
            kind: 'sfw',
            seed: seeds[i],
            castingPresetIndex: count > 1 ? i : undefined,
            drawIndex: i + 1,
            drawTotal: count,
          })
        }
      }
      return q
    }
    let queue = buildQueue(forceAll)
    if (!queue.length) {
      if (silent) return { ok: true, total: 0, current: 0, failed: 0 }
      try {
        await ElMessageBox.confirm(
          `全剧 ${list.length} 个角色的 SFW 角色图均已存在，是否全部重新生成？`,
          '一键生成全部 SFW 角色图',
          { confirmButtonText: '全部重新生成', cancelButtonText: '取消', type: 'info' }
        )
        queue = buildQueue(true)
      } catch {
        return { ok: true, cancelled: true, total: 0, current: 0, failed: 0 }
      }
    }
    if (!queue.length) return { ok: true, total: 0, current: 0, failed: 0 }

    batchCharImageRunning.value = true
    batchCharImageStopping.value = false
    batchCharImageMode.value = 'sfw'
    batchCharImageProgress.value = { current: 0, total: queue.length, failed: 0, label: '' }
    let failed = 0
    let current = 0
    try {
      for (const job of queue) {
        if (batchCharImageStopping.value) break
        const suffix = job.drawTotal > 1 ? `SFW ${job.drawIndex}/${job.drawTotal}` : 'SFW'
        const label = `${job.char.name || job.char.id} (${suffix})`
        batchCharImageProgress.value = { current, total: queue.length, failed, label }
        const res = await onGenerateCharacterImage(job.char, {
          silent: true,
          seed: job.seed,
          drawCount: 1,
          castingPresetIndex: job.castingPresetIndex,
        })
        if (!res?.ok) failed++
        current++
        batchCharImageProgress.value = { current, total: queue.length, failed, label }
      }
      await loadDrama()
      const stopped = batchCharImageStopping.value
      const refreshedList = (store.drama?.characters?.length ? store.drama.characters : store.currentEpisode?.characters) ?? list
      const pendingNsfwNames = refreshedList
        .filter((c) => isNsfwEligible(c) && !hasNsfwImage(c))
        .map((c) => c.name || `#${c.id}`)
      if (!silent) {
        if (stopped) {
          ElMessage.info('一键生成全部 SFW 角色图已停止')
        } else if (pendingNsfwNames.length > 0) {
          await ElMessageBox.alert(
            `SFW 角色图已全部生成（共 ${current - failed}/${queue.length} 张成功${failed ? `，失败 ${failed} 张` : ''}）。\n\n共有 ${pendingNsfwNames.length} 个角色待生成 NSFW 绑定图：${pendingNsfwNames.join('、')}。\n\n请先在备选卡池中挑选满意的人脸并点击「选用」，确认脸型后再点击「一键生成全部 NSFW 角色图」锁脸生成。`,
            '请先挑选 NSFW 角色对应的人脸',
            { confirmButtonText: '知道了', type: 'info' }
          ).catch(() => {})
        } else if (failed === 0) {
          ElMessage.success(`全部 SFW 角色图生成完成（共 ${current} 张）`)
        } else {
          ElMessage.warning(`SFW 角色图完成 ${current - failed}/${queue.length} 张，失败 ${failed} 张`)
        }
      }
      return { ok: failed === 0, total: queue.length, current, failed, stopped, pendingNsfwCount: pendingNsfwNames.length }
    } finally {
      batchCharImageRunning.value = false
      batchCharImageStopping.value = false
      batchCharImageMode.value = ''
    }
  }

  /**
   * 阶段二：在用户从 SFW 卡池挑完人脸后，仅针对已有 SFW 主图且标记为 NSFW 的角色锁脸生成绑定 NSFW 图。
   * 严格不传选角换脸档位，保证同一角色 NSFW 与选定 SFW 脸部一致。
   */
  async function onBatchGenerateAllNsfwCharacterImages({ forceAll = false, silent = false } = {}) {
    if (batchCharImageRunning.value) return { ok: false, skipped: true }
    const list = (store.drama?.characters?.length ? store.drama.characters : store.currentEpisode?.characters) ?? []
    const eligible = list.filter((c) => isNsfwEligible(c))
    if (!eligible.length) {
      if (!silent) ElMessage.info('当前剧集没有标记为 NSFW 的角色')
      return { ok: true, total: 0, current: 0, failed: 0 }
    }
    const missingSfwNames = eligible.filter((c) => !hasAssetImage(c)).map((c) => c.name || `#${c.id}`)
    const buildQueue = (force) => {
      const q = []
      for (const c of eligible) {
        if (!hasAssetImage(c)) continue
        if (!force && hasNsfwImage(c)) continue
        const count = isMultiSeedEnabled(c) ? MULTI_SEED_COUNT : 1
        const seeds = generateDistinctSeeds(count)
        for (let i = 0; i < count; i++) {
          q.push({ char: c, kind: 'nsfw', seed: seeds[i], drawIndex: i + 1, drawTotal: count })
        }
      }
      return q
    }
    let queue = buildQueue(forceAll)
    if (!queue.length) {
      if (silent) return { ok: true, total: 0, current: 0, failed: 0 }
      if (missingSfwNames.length > 0) {
        ElMessage.warning(`尚有 ${missingSfwNames.length} 个 NSFW 角色未生成 SFW 主图（${missingSfwNames.join('、')}），请先完成 SFW 角色图并挑脸`)
        return { ok: true, total: 0, current: 0, failed: 0 }
      }
      try {
        await ElMessageBox.confirm(
          `全部 ${eligible.length} 个 NSFW 角色的绑定图均已存在，是否按当前选定的 SFW 脸全部重新生成？`,
          '一键生成全部 NSFW 角色图',
          { confirmButtonText: '全部重新生成', cancelButtonText: '取消', type: 'warning' }
        )
        queue = buildQueue(true)
      } catch {
        return { ok: true, cancelled: true, total: 0, current: 0, failed: 0 }
      }
    }
    if (!queue.length) return { ok: true, total: 0, current: 0, failed: 0 }

    batchCharImageRunning.value = true
    batchCharImageStopping.value = false
    batchCharImageMode.value = 'nsfw'
    batchCharImageProgress.value = { current: 0, total: queue.length, failed: 0, label: '' }
    let failed = 0
    let current = 0
    try {
      for (const job of queue) {
        if (batchCharImageStopping.value) break
        const suffix = job.drawTotal > 1 ? `NSFW ${job.drawIndex}/${job.drawTotal}` : 'NSFW'
        const label = `${job.char.name || job.char.id} (${suffix})`
        batchCharImageProgress.value = { current, total: queue.length, failed, label }
        const res = await onGenerateCharacterNsfwImage(job.char, { skipConfirm: true, silent: true, seed: job.seed, drawCount: 1 })
        if (!res?.ok) failed++
        current++
        batchCharImageProgress.value = { current, total: queue.length, failed, label }
      }
      await loadDrama()
      if (!silent) {
        const skipTip = missingSfwNames.length > 0 ? `（已跳过缺 SFW 主图：${missingSfwNames.join('、')}）` : ''
        if (batchCharImageStopping.value) ElMessage.info('一键生成全部 NSFW 角色图已停止')
        else if (failed === 0) ElMessage.success(`全部 NSFW 角色图生成完成（共 ${current} 张，默认毛玻璃隐藏）${skipTip}`)
        else ElMessage.warning(`NSFW 角色图完成 ${current - failed}/${queue.length} 张，失败 ${failed} 张${skipTip}`)
      }
      return { ok: failed === 0, total: queue.length, current, failed, stopped: batchCharImageStopping.value }
    } finally {
      batchCharImageRunning.value = false
      batchCharImageStopping.value = false
      batchCharImageMode.value = ''
    }
  }

  // 兼容旧调用名：默认只跑 SFW 阶段，避免未挑脸前浪费 NSFW 生成
  const onBatchGenerateAllCharacterImages = onBatchGenerateAllSfwCharacterImages

  async function onGenerateCharacterImage(char, { silent = false, seed = undefined, drawCount = undefined, castingPresetIndex = undefined } = {}) {
    char.errorMsg = ''
    char.error_msg = ''
    const total = drawCount != null ? Math.max(1, Number(drawCount)) : (isMultiSeedEnabled(char) ? MULTI_SEED_COUNT : 1)
    const seeds = seed != null ? [seed] : generateDistinctSeeds(total)
    const meta = buildCharImageMeta(char)
    generatingCharIds.add(char.id)
    charDrawStopping.delete(char.id)
    genStore.markRunning(meta)
    let done = 0
    let failed = 0
    let lastError = ''
    let lastResultUsage = null
    try {
      for (let i = 0; i < total; i++) {
        if (charDrawStopping.has(char.id)) break
        charDrawProgress[char.id] = { current: i + 1, total }
        const presetIdx = total > 1 ? i : castingPresetIndex
        try {
          const imageOpts = {
            ...(getSkipAiOnImageGen() ? { skip_ai_polish: true } : {}),
            seed: seeds[i],
            ...(presetIdx != null ? { casting_preset_index: presetIdx } : {}),
          }
          const res = await characterAPI.generateImage(char.id, undefined, getSelectedStyle(), imageOpts)
          const taskId = res?.image_generation?.task_id ?? res?.task_id
          if (taskId) {
            const pollRes = await pollTask(taskId, undefined, meta)
            if (pollRes?.status === 'failed') {
              failed++
              lastError = pollRes.error || '生成失败'
              char.errorMsg = lastError
            } else if (pollRes?.status === 'completed') {
              lastResultUsage = pollRes.result?.result_usage || null
              await loadDrama()
            } else {
              failed++
            }
          } else {
            await loadDrama()
            await pollUntilResourceHasImage(() => {
              const list = store.drama?.characters ?? store.currentEpisode?.characters ?? []
              const c = list.find((x) => Number(x.id) === Number(char.id))
              return !!(c && (c.image_url || c.local_path))
            })
          }
        } catch (e) {
          console.error(e)
          failed++
          lastError = e.message || '生成失败'
          char.errorMsg = lastError
          if (!silent && total === 1) ElMessage.error(lastError)
        }
        done++
      }
      if (!silent) {
        if (total > 1) {
          const okCount = done - failed
          if (charDrawStopping.has(char.id)) ElMessage.info(`多Seed抽卡已停止（已完成 ${okCount}/${total} 张）`)
          else if (failed === 0) ElMessage.success(`已生成 ${okCount}/${total} 张不同选角与 Seed 候选图，请在卡片下方对比选用`)
          else ElMessage.warning(`角色候选完成 ${okCount}/${total} 张，失败 ${failed} 张`)
        } else if (failed === 0) {
          ElMessage.success(lastResultUsage === 'candidate' ? '角色候选已生成，请预览后选用' : '角色图片已生成')
        }
      }
      return { ok: failed === 0 && done > 0, done, total, failed, error: lastError }
    } finally {
      generatingCharIds.delete(char.id)
      delete charDrawProgress[char.id]
      charDrawStopping.delete(char.id)
      genStore.markDone(meta)
    }
  }

  // ── 角色库函数 ────────────────────────────────────────
  async function loadCharLibraryList() {
    charLibraryLoading.value = true
    try {
      const res = await characterLibraryAPI.list({
        drama_id: dramaId.value,
        page: charLibraryPage.value,
        page_size: charLibraryPageSize.value,
        keyword: charLibraryKeyword.value || undefined
      })
      charLibraryList.value = res?.items ?? []
      const pagination = res?.pagination ?? {}
      charLibraryTotal.value = pagination.total ?? 0
      if (pagination.page != null) charLibraryPage.value = pagination.page
      if (pagination.page_size != null) charLibraryPageSize.value = pagination.page_size
    } catch (e) {
      charLibraryList.value = []
    } finally {
      charLibraryLoading.value = false
    }
  }

  function debouncedLoadCharLibrary() {
    if (charLibraryKeywordTimer) clearTimeout(charLibraryKeywordTimer)
    charLibraryKeywordTimer = setTimeout(() => {
      charLibraryPage.value = 1
      loadCharLibraryList()
    }, 300)
  }

  async function loadDramaAllCharList() {
    if (!dramaId.value) {
      dramaAllCharList.value = []
      dramaAllCharTotal.value = 0
      return
    }
    dramaAllCharLoading.value = true
    try {
      const res = await dramaAPI.getCharacters(dramaId.value)
      let list = Array.isArray(res) ? res : (res?.characters ?? res?.items ?? [])
      const kw = (dramaAllCharKeyword.value || '').trim().toLowerCase()
      if (kw) {
        list = list.filter((c) => {
          const name = (c.name || '').toLowerCase()
          const desc = (c.description || '').toLowerCase()
          const app = (c.appearance || '').toLowerCase()
          return name.includes(kw) || desc.includes(kw) || app.includes(kw)
        })
      }
      dramaAllCharTotal.value = list.length
      const start = (dramaAllCharPage.value - 1) * dramaAllCharPageSize.value
      dramaAllCharList.value = list.slice(start, start + dramaAllCharPageSize.value)
    } catch {
      dramaAllCharList.value = []
      dramaAllCharTotal.value = 0
    } finally {
      dramaAllCharLoading.value = false
    }
  }

  function debouncedLoadDramaAllCharList() {
    if (dramaAllCharKeywordTimer) clearTimeout(dramaAllCharKeywordTimer)
    dramaAllCharKeywordTimer = setTimeout(() => {
      dramaAllCharPage.value = 1
      loadDramaAllCharList()
    }, 300)
  }

  function onCharLibraryDialogOpen() {
    if (charLibraryTab.value === 'library') loadCharLibraryList()
    else if (charLibraryTab.value === 'drama') loadDramaAllCharList()
  }

  function onCharLibraryTabChange() {
    if (charLibraryTab.value === 'library') {
      charLibraryPage.value = 1
      loadCharLibraryList()
    } else if (charLibraryTab.value === 'drama') {
      dramaAllCharPage.value = 1
      loadDramaAllCharList()
    }
  }

  function charAddToEpisodeLoadingKey(scope, id) {
    return `${scope}-${id}`
  }

  function isCharAddToEpisodeLoading(scope, id) {
    return addingCharFromLibraryId.value === charAddToEpisodeLoadingKey(scope, id)
  }

  function openEditCharLibrary(item) {
    editCharLibraryForm.value = {
      id: item.id,
      name: item.name ?? '',
      category: item.category ?? '',
      description: item.description ?? '',
      tags: item.tags ?? ''
    }
    showEditCharLibrary.value = true
  }

  async function submitEditCharLibrary() {
    if (!editCharLibraryForm.value?.id) return
    editCharLibrarySaving.value = true
    try {
      await characterLibraryAPI.update(editCharLibraryForm.value.id, {
        name: editCharLibraryForm.value.name,
        category: editCharLibraryForm.value.category || null,
        description: editCharLibraryForm.value.description || null,
        tags: editCharLibraryForm.value.tags || null
      })
      ElMessage.success('已保存')
      showEditCharLibrary.value = false
      loadCharLibraryList()
    } catch (e) {
      ElMessage.error(e.message || '保存失败')
    } finally {
      editCharLibrarySaving.value = false
    }
  }

  async function onDeleteCharLibrary(item) {
    try {
      await ElMessageBox.confirm(
        `确定删除公共角色「${(item.name || '未命名').slice(0, 20)}」吗？`,
        '删除确认',
        { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
      )
      await characterLibraryAPI.delete(item.id)
      ElMessage.success('已删除')
      loadCharLibraryList()
    } catch (e) {
      if (e === 'cancel') return
      ElMessage.error(e.message || '删除失败')
    }
  }

  async function onAddCharacterToLibrary(char) {
    if (!hasAssetImage(char)) { ElMessage.warning('请先为该角色生成或上传图片'); return }
    addingCharToLibraryId.value = char.id
    try {
      await characterAPI.addToLibrary(char.id, {})
      ElMessage.success('已加入本剧角色库')
      if (showCharLibrary.value) loadCharLibraryList()
    } catch (e) {
      ElMessage.error(e.message || '加入失败')
    } finally {
      addingCharToLibraryId.value = null
    }
  }

  async function onAddCharacterToMaterialLibrary(char) {
    if (!hasAssetImage(char)) { ElMessage.warning('请先为该角色生成或上传图片'); return }
    addingCharToMaterialId.value = char.id
    try {
      await characterAPI.addToMaterialLibrary(char.id)
      ElMessage.success('已加入全局素材库')
    } catch (e) {
      ElMessage.error(e.message || '加入失败')
    } finally {
      addingCharToMaterialId.value = null
    }
  }

  async function addCharToEpisode(item, scope) {
    if (!store.dramaId) return
    if (!currentEpisodeId.value) {
      ElMessage.warning('请先选择本集')
      return
    }
    const loadingKey = charAddToEpisodeLoadingKey(scope, item.id)
    addingCharFromLibraryId.value = loadingKey
    try {
      const existing = (store.characters || []).map((c) => ({
        id: c.id,
        name: c.name || '',
        role: c.role || undefined,
        appearance: c.appearance || undefined,
        personality: c.personality || undefined,
        description: c.description || undefined,
        image_url: c.image_url || undefined,
        local_path: c.local_path || undefined,
      }))
      const newCharacters = [...existing]
      const existingChar = newCharacters.find((c) => c.name === (item.name || '未命名'))
      if (existingChar) {
        existingChar.description = item.description || existingChar.description
        existingChar.appearance = item.appearance || existingChar.appearance
        existingChar.image_url = item.image_url || existingChar.image_url
        existingChar.local_path = item.local_path || existingChar.local_path
        if (item.role && !existingChar.role) existingChar.role = item.role
      } else {
        newCharacters.push({
          name: item.name || '未命名',
          role: item.role || undefined,
          description: item.description || undefined,
          appearance: item.appearance || undefined,
          personality: item.personality || undefined,
          image_url: item.image_url || undefined,
          local_path: item.local_path || undefined,
        })
      }
      await dramaAPI.saveCharacters(store.dramaId, {
        characters: newCharacters,
        episode_id: currentEpisodeId.value ?? undefined,
      })
      await loadDrama()
      ElMessage.success(`「${item.name || '角色'}」已加入本集`)
    } catch (e) {
      ElMessage.error(e.message || '加入失败')
    } finally {
      addingCharFromLibraryId.value = null
    }
  }

  function onAddCharFromLibrary(item) {
    return addCharToEpisode(item, 'library')
  }

  function onAddDramaCharToEpisode(item) {
    return addCharToEpisode(item, 'drama')
  }

  async function extractIdentityAnchors() {
    const form = editCharacterForm.value
    if (!form?.id) return
    if (!form.appearance) {
      ElMessage.warning('请先填写角色外貌描述')
      return
    }
    extractingAnchors.value = true
    try {
      await characterAPI.extractAnchors(form.id)
      ElMessage.success('视觉锚点提炼已启动，请稍后查看')
      // 轮询等待锚点写入
      let elapsed = 0
      const timer = setInterval(async () => {
        elapsed += 3
        try {
          const res = await characterAPI.get(form.id)
          const anchors = res?.character?.identity_anchors
          if (anchors && editCharacterForm.value?.id === form.id) {
            editCharacterForm.value.identity_anchors = anchors
            clearInterval(timer)
            extractingAnchors.value = false
          } else if (elapsed >= 60) {
            clearInterval(timer)
            extractingAnchors.value = false
          }
        } catch (_) {
          clearInterval(timer)
          extractingAnchors.value = false
        }
      }, 3000)
    } catch (e) {
      ElMessage.error(e.message || '提炼失败')
      extractingAnchors.value = false
    }
  }

  async function onSd2CertifyCharacter(char) {
    if (!char?.id) return
    if (!hasAssetImage(char)) {
      ElMessage.warning('请先为该角色生成或上传图片')
      return
    }
    sd2CertifyingId.value = char.id
    try {
      await characterAPI.sd2Certify(char.id)
      await loadDrama()
      ElMessage.success('SD2 认证请求已提交')
    } catch (e) {
      const msg = e?.message || ''
      if (/已存在|已认证|already/i.test(msg)) {
        try {
          await characterAPI.sd2CertifyRefresh(char.id)
          await loadDrama()
          ElMessage.success('SD2 认证状态已刷新')
          return
        } catch (_) {
          // fall through
        }
      }
      ElMessage.error(msg || 'SD2 认证失败')
    } finally {
      sd2CertifyingId.value = null
    }
  }

  async function onSd2CertifyRefresh(char) {
    if (!char?.id) return
    sd2CertifyingId.value = char.id
    try {
      await characterAPI.sd2CertifyRefresh(char.id)
      await loadDrama()
      ElMessage.success('SD2 认证状态已刷新')
    } catch (e) {
      ElMessage.error(e?.message || '刷新失败')
    } finally {
      sd2CertifyingId.value = null
    }
  }

  function sd2ActionLabel(char) {
    const status = String(char?.seedance2_asset?.status || '').toLowerCase()
    if (status === 'active') return '查看认证'
    if (status === 'processing') return '刷新认证'
    if (status === 'failed') return '重新认证'
    return 'sd2认证'
  }

  async function onSd2PrimaryAction(char) {
    const status = String(char?.seedance2_asset?.status || '').toLowerCase()
    if (status === 'active') {
      openCharSd2CertDialog(char)
      return
    }
    if (status === 'processing') {
      await onSd2CertifyRefresh(char)
      return
    }
    await onSd2CertifyCharacter(char)
  }

  function openCharSd2CertDialog(char) {
    charSd2CertPayload.value = char?.seedance2_asset ? { ...char.seedance2_asset } : null
    showCharSd2Cert.value = true
  }

  function sd2VoiceActionLabel(char) {
    const status = String(char?.seedance2_voice_asset?.status || '').toLowerCase()
    if (status === 'active') return '音色参考'
    if (status === 'processing') return '刷新音色'
    if (status === 'failed') return '重新上传'
    return '上传音色'
  }

  async function onSd2VoicePrimaryAction(char) {
    const status = String(char?.seedance2_voice_asset?.status || '').toLowerCase()
    if (status === 'active') {
      ElMessage.info('音色参考已设置，将在 Seedance 2.0 模型中使用')
      return
    }
    if (status === 'processing' || status === 'stale') {
      await onSd2VoiceRefresh(char)
      return
    }
    // 触发文件选择上传
    await triggerSd2VoiceUpload(char)
  }

  // 专门用于“更换”：无论当前是否 active，都直接触发文件选择上传（覆盖）
  async function onSd2VoiceReplace(char) {
    await triggerSd2VoiceUpload(char)
  }

  async function onSd2VoiceRefresh(char) {
    if (!char?.id) return
    sd2VoiceUploadingId.value = char.id
    try {
      const res = await characterAPI.sd2VoiceRefresh(char.id)
      await loadDrama()
      ElMessage.success(res?.data?.message || '音色状态已刷新')
    } catch (e) {
      ElMessage.error(e?.message || '刷新失败')
    } finally {
      sd2VoiceUploadingId.value = null
    }
  }

  async function triggerSd2VoiceUpload(char) {
    if (!char?.id) return
    // 创建隐藏的 file input
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'audio/*'
    input.onchange = async () => {
      const file = input.files && input.files[0]
      if (!file) return
      sd2VoiceUploadingId.value = char.id
      try {
        const res = await characterAPI.sd2VoiceUpload(char.id, file)
        ElMessage.success('Seedance 2.0 音色参考已上传')
        // 强制重新加载整个剧本数据，确保 seedance2_voice_asset 被正确解析并更新到 store
        await loadDrama()
      } catch (e) {
        ElMessage.error(e?.message || '音色上传失败')
      } finally {
        sd2VoiceUploadingId.value = null
      }
    }
    input.click()
  }

  // 播放 Seedance 2.0 音色参考（仅 active 状态）
  function playSd2Voice(char) {
    const url = char?.seedance2_voice_asset?.url
    if (!url) {
      ElMessage.warning('该角色暂无音色参考音频')
      return
    }
    try {
      // 统一使用相对 /static/...（与图片 assetImageUrl 一致），由当前页面 origin + Vite/后端代理或静态服务处理
      const audio = new Audio(url)
      audio.onerror = () => {
        // 常见原因：文件不在 static 根目录下（后端写盘路径与 express.static(storageRoot) 不一致）、404、格式不支持
        ElMessage.error('音频播放失败：文件可能不存在或路径不匹配，请尝试重新上传该音色参考')
      }
      audio.play().catch((err) => {
        ElMessage.error('音频播放失败，请检查文件或稍后重试')
      })
    } catch (e) {
      ElMessage.error('无法播放音频')
    }
  }

  return {
    // 弹窗状态
    showEditCharacter,
    editCharacterForm,
    editCharacterSaving,
    editCharacterPromptGenerating,
    extractingCharAppearance,
    extractingAnchors,
    addCharRefImage,
    addCharRefFileInput,
    // 生成状态
    charactersGenerating,
    charactersWholeGenerating,
    generatingCharIds,
    sd2CertifyingId,
    showCharSd2Cert,
    charSd2CertPayload,
    sd2VoiceUploadingId,
    // 库状态
    showCharLibrary,
    charLibraryList,
    charLibraryLoading,
    charLibraryPage,
    charLibraryPageSize,
    charLibraryTotal,
    charLibraryKeyword,
    charLibraryTab,
    dramaAllCharList,
    dramaAllCharLoading,
    dramaAllCharPage,
    dramaAllCharPageSize,
    dramaAllCharTotal,
    dramaAllCharKeyword,







    showEditCharLibrary,
    editCharLibraryForm,
    editCharLibrarySaving,
    addingCharToLibraryId,
    addingCharToMaterialId,

    addingCharFromLibraryId,
    // 函数
    charRoleLabel,
    charNsfwLabel,
    onGenerateCharacters,
    openAddCharacter,
    stopCharacterPromptPoll,
    editCharacter,
    saveCharRefImageIfAny,
    submitEditCharacter,
    doGenerateCharacterPrompt,
    doGenerateCharacterNsfwPrompt,
    editCharacterNsfwPromptGenerating,
    doExtractCharFromImage,
    extractIdentityAnchors,
    clearCharRefImage,
    onCloseCharDialog,
    onDeleteCharacter,
    onGenerateCharacterImage,
    onGenerateCharacterNsfwImage,
    generatingCharNsfwIds,
    batchCharPromptRunning,
    batchCharPromptStopping,
    batchCharPromptProgress,
    onBatchGenerateCharacterPrompts,
    batchCharImageRunning,
    batchCharImageStopping,
    batchCharImageMode,
    batchCharImageProgress,
    onBatchGenerateAllCharacterImages,
    onBatchGenerateAllSfwCharacterImages,
    onBatchGenerateAllNsfwCharacterImages,
    MULTI_SEED_COUNT,
    isMultiSeedEnabled,
    onToggleCharMultiSeed,
    multiSeedSavingIds,
    charDrawProgress,
    charNsfwDrawProgress,
    stopCharDraw,
    isNsfwEligible,
    hasNsfwImage,
    nsfwPreviewUrl,
    isNsfwRevealed,
    toggleNsfwReveal,
    onSd2CertifyCharacter,
    onSd2CertifyRefresh,
    sd2ActionLabel,
    onSd2PrimaryAction,
    openCharSd2CertDialog,
    onSd2VoicePrimaryAction,
    onSd2VoiceReplace,
    sd2VoiceActionLabel,
    playSd2Voice,
    loadCharLibraryList,
    debouncedLoadCharLibrary,
    loadDramaAllCharList,
    debouncedLoadDramaAllCharList,


    onCharLibraryDialogOpen,
    onCharLibraryTabChange,
    isCharAddToEpisodeLoading,
    openEditCharLibrary,
    submitEditCharLibrary,
    onDeleteCharLibrary,
    onAddCharacterToLibrary,
    onAddCharacterToMaterialLibrary,


    onAddCharFromLibrary,
    onAddDramaCharToEpisode,

  }
}
