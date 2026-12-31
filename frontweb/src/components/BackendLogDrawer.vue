<template>
  <div class="backend-log-widget">
    <!-- 右下角悬浮入口（展开后自动隐藏，避免遮挡面板按钮） -->
    <button
      v-show="!open"
      type="button"
      class="log-fab"
      :class="{ 'has-active': activeTasks.length > 0 }"
      @click="open = true"
      title="查看后台实时日志与任务进度"
    >
      <span class="log-fab-dot" :class="{ active: activeTasks.length > 0, offline: disconnected }" />
      <span>后台日志</span>
      <span v-if="activeTasks.length > 0" class="log-fab-badge">{{ activeTasks.length }}</span>
    </button>

    <!-- 底部无遮罩停靠面板（不锁死 body 滚动，不影响主页面点击与弹窗操作） -->
    <div
      v-show="open"
      class="log-dock"
      :style="{ height: `${dockHeight}px` }"
    >
      <!-- 顶部拖拽调高条 -->
      <div
        class="log-dock-resizer"
        title="按住上下拖动调整日志面板高度"
        @mousedown="startResize"
      />

      <!-- 面板标题栏 -->
      <div class="log-dock-header">
        <div class="log-dock-title-group">
          <span class="log-fab-dot" :class="{ active: activeTasks.length > 0, offline: disconnected }" />
          <span class="log-dock-title">后台实时日志与任务进度</span>
          <span v-if="activeTasks.length > 0" class="log-dock-status active">
            进行中 {{ activeTasks.length }} 项
          </span>
          <span v-else-if="disconnected" class="log-dock-status offline">后端暂不可达，自动重连中…</span>
          <span v-else-if="paused" class="log-dock-status paused">已暂停刷新</span>
          <span v-else class="log-dock-status online">实时连接（{{ latestId }}）</span>
        </div>
        <el-button size="small" text @click="open = false">收起</el-button>
      </div>

      <div class="log-panel">
        <!-- 活跃任务进度条 -->
        <div v-if="activeTasks.length > 0" class="active-tasks-bar">
          <div class="task-list">
            <div v-for="task in activeTasks" :key="task.id" class="task-item">
              <div class="task-meta">
                <span class="task-type">{{ task.type }}</span>
                <span class="task-res" v-if="task.resource_id">#{{ task.resource_id }}</span>
                <span class="task-msg">{{ task.message || task.status }}</span>
                <span class="task-pct">{{ Number(task.progress || 0) }}%</span>
              </div>
              <el-progress
                :percentage="Math.min(100, Math.max(0, Number(task.progress || 0)))"
                :show-text="false"
                :stroke-width="6"
                :status="task.status === 'processing' ? undefined : 'warning'"
              />
            </div>
          </div>
        </div>

        <!-- 工具栏 -->
        <div class="log-toolbar">
          <el-radio-group v-model="levelFilter" size="small">
            <el-radio-button value="ALL">ALL</el-radio-button>
            <el-radio-button value="INFO">INFO</el-radio-button>
            <el-radio-button value="WARN">WARN</el-radio-button>
            <el-radio-button value="ERROR">ERROR</el-radio-button>
          </el-radio-group>

          <el-input
            v-model="keyword"
            size="small"
            clearable
            placeholder="过滤关键词（如 两阶段 / AI / 角色）"
            class="log-search"
          />

          <el-checkbox v-model="hidePolling" size="small">隐藏轮询</el-checkbox>
          <el-checkbox v-model="autoScroll" size="small">自动滚动</el-checkbox>

          <div class="toolbar-actions">
            <el-button size="small" @click="paused = !paused">
              {{ paused ? '继续' : '暂停' }}
            </el-button>
            <el-button size="small" @click="copyLogs">复制</el-button>
            <el-button size="small" type="danger" plain @click="clearRemoteLogs">清空</el-button>
          </div>
        </div>

        <!-- 黑色等宽日志区 -->
        <div ref="consoleRef" class="log-console">
          <div v-if="filteredLogs.length === 0" class="log-empty">
            暂无符合条件的日志
          </div>
          <div
            v-for="entry in filteredLogs"
            :key="entry.id"
            class="log-line"
            :class="`level-${String(entry.level || 'INFO').toLowerCase()}`"
          >
            {{ entry.line }}
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { ElMessage } from 'element-plus'

interface LogEntry {
  id: number
  time: string
  level: string
  msg: string
  line: string
}

interface ActiveTask {
  id: string
  type: string
  resource_id?: string
  status: string
  progress?: number
  message?: string
  updated_at?: string
}

const MAX_LOCAL_LOGS = 500
const MIN_DOCK_HEIGHT = 180
const open = ref(false)
const dockHeight = ref(320)
const logs = ref<LogEntry[]>([])
const activeTasks = ref<ActiveTask[]>([])
const latestId = ref(0)
const levelFilter = ref<'ALL' | 'INFO' | 'WARN' | 'ERROR'>('ALL')
const keyword = ref('')
const hidePolling = ref(true)
const autoScroll = ref(true)
const paused = ref(false)
const disconnected = ref(false)
const consoleRef = ref<HTMLElement | null>(null)

let timer: ReturnType<typeof setTimeout> | null = null
let inFlight = false
let unmounted = false
let resizeCleanup: (() => void) | null = null

// 鼠标按住顶部细条上下拖动调整停靠面板高度
function startResize(event: MouseEvent) {
  event.preventDefault()
  const startY = event.clientY
  const startHeight = dockHeight.value
  const onMove = (e: MouseEvent) => {
    const maxHeight = Math.max(MIN_DOCK_HEIGHT, Math.round(window.innerHeight * 0.75))
    const nextHeight = startHeight + (startY - e.clientY)
    dockHeight.value = Math.min(maxHeight, Math.max(MIN_DOCK_HEIGHT, nextHeight))
  }
  const onUp = () => {
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    resizeCleanup = null
  }
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
  resizeCleanup = onUp
}

// 常见状态轮询请求过滤正则
const POLLING_RE = /\bGET\s+\/api\/v1\/(?:tasks(?:\/|\b)|logs\b)|\bGET\s+\/health\b/

const filteredLogs = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return logs.value.filter((entry) => {
    if (levelFilter.value !== 'ALL' && String(entry.level || '').toUpperCase() !== levelFilter.value) {
      return false
    }
    if (hidePolling.value && POLLING_RE.test(entry.line || '')) {
      return false
    }
    if (kw && !String(entry.line || '').toLowerCase().includes(kw)) {
      return false
    }
    return true
  })
})

async function scrollToBottom() {
  if (!autoScroll.value || !open.value) return
  await nextTick()
  if (consoleRef.value) {
    consoleRef.value.scrollTop = consoleRef.value.scrollHeight
  }
}

async function fetchLogs() {
  if (inFlight || paused.value || unmounted) return
  inFlight = true
  try {
    const res = await fetch(`/api/v1/logs?since_id=${latestId.value}&limit=200`, {
      method: 'GET',
      cache: 'no-store',
      headers: { 'X-LocalMiniDrama-UI': '1' },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const payload = await res.json()
    const data = payload?.data ?? payload
    disconnected.value = false
    if (Array.isArray(data?.active_tasks)) {
      activeTasks.value = data.active_tasks
    }
    const newLatest = Number(data?.latest_id || 0)
    // 后端重启后 latest_id 会重置变小，主动清空本地缓冲避免ID冲突
    if (newLatest < latestId.value) {
      logs.value = []
      latestId.value = 0
    }
    const incoming: LogEntry[] = Array.isArray(data?.logs) ? data.logs : []
    if (incoming.length > 0) {
      const seen = new Set(logs.value.map((x) => x.id))
      for (const item of incoming) {
        if (!seen.has(item.id)) logs.value.push(item)
      }
      if (logs.value.length > MAX_LOCAL_LOGS) {
        logs.value.splice(0, logs.value.length - MAX_LOCAL_LOGS)
      }
      await scrollToBottom()
    }
    if (newLatest > latestId.value) latestId.value = newLatest
  } catch (_) {
    disconnected.value = true
  } finally {
    inFlight = false
  }
}

function scheduleNext() {
  if (timer) clearTimeout(timer)
  if (unmounted) return
  const delay = open.value ? 1500 : 5000
  timer = setTimeout(async () => {
    await fetchLogs()
    scheduleNext()
  }, delay)
}

watch(open, async (val) => {
  if (val) {
    await fetchLogs()
    await scrollToBottom()
  }
  scheduleNext()
})

watch(paused, async (val) => {
  if (!val) {
    await fetchLogs()
    scheduleNext()
  }
})

async function copyLogs() {
  const text = filteredLogs.value.map((e) => e.line).join('\n')
  if (!text) {
    ElMessage.info('当前没有可复制的日志')
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    ElMessage.success(`已复制 ${filteredLogs.value.length} 条日志`)
  } catch (_) {
    ElMessage.warning('剪贴板写入失败，请手动选中复制')
  }
}

async function clearRemoteLogs() {
  try {
    const res = await fetch('/api/v1/logs/clear', {
      method: 'POST',
      headers: { 'X-LocalMiniDrama-UI': '1' },
    })
    const payload = await res.json().catch(() => ({}))
    const data = payload?.data ?? payload
    logs.value = []
    if (Number(data?.latest_id) >= 0) latestId.value = Number(data.latest_id)
    ElMessage.success('已清空后台日志缓冲')
  } catch (_) {
    ElMessage.error('清空日志失败，请确认后端已启动')
  }
}

onMounted(() => {
  fetchLogs().finally(scheduleNext)
})

onBeforeUnmount(() => {
  unmounted = true
  if (timer) clearTimeout(timer)
  if (resizeCleanup) resizeCleanup()
})
</script>

<style scoped>
.log-fab {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 2500;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 9px 14px;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.35);
  background: rgba(15, 23, 42, 0.92);
  color: #f1f5f9;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.28);
  transition: transform 0.15s ease, background 0.15s ease;
}
.log-fab:hover {
  transform: translateY(-1px);
  background: #1e293b;
}
.log-fab.has-active {
  border-color: rgba(34, 197, 94, 0.65);
}
.log-fab-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #64748b;
}
.log-fab-dot.active {
  background: #22c55e;
  box-shadow: 0 0 0 0 rgba(34, 197, 94, 0.7);
  animation: logPulse 1.6s infinite;
}
.log-fab-dot.offline {
  background: #ef4444;
  animation: none;
}
.log-fab-badge {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: #22c55e;
  color: #052e16;
  font-size: 11px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
@keyframes logPulse {
  0% { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0.65); }
  70% { box-shadow: 0 0 0 7px rgba(34, 197, 94, 0); }
  100% { box-shadow: 0 0 0 0 rgba(34, 197, 94, 0); }
}

.log-dock {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 1800;
  display: flex;
  flex-direction: column;
  background: #ffffff;
  border-top: 1px solid #cbd5e1;
  box-shadow: 0 -8px 28px rgba(15, 23, 42, 0.16);
}
.log-dock-resizer {
  height: 6px;
  cursor: ns-resize;
  background: transparent;
  flex-shrink: 0;
  position: relative;
}
.log-dock-resizer::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 2px;
  transform: translateX(-50%);
  width: 44px;
  height: 3px;
  border-radius: 999px;
  background: #cbd5e1;
}
.log-dock-resizer:hover::after {
  background: #64748b;
}
.log-dock-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 14px 6px;
  flex-shrink: 0;
}
.log-dock-title-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.log-dock-title {
  font-size: 13px;
  font-weight: 600;
  color: #0f172a;
}
.log-dock-status {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
}
.log-dock-status.active,
.log-dock-status.online { background: #dcfce7; color: #166534; }
.log-dock-status.paused { background: #fef3c7; color: #92400e; }
.log-dock-status.offline { background: #fee2e2; color: #991b1b; }

.log-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 0 14px 12px;
  gap: 8px;
}
.active-tasks-bar {
  padding: 8px 12px;
  border-radius: 8px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  flex-shrink: 0;
}
.task-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 92px;
  overflow-y: auto;
}
.task-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.task-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: #1e293b;
}
.task-type {
  font-weight: 600;
  color: #0f766e;
}
.task-res {
  color: #64748b;
}
.task-msg {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.task-pct {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: #334155;
}
.log-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.log-search {
  width: 240px;
}
.toolbar-actions {
  margin-left: auto;
  display: flex;
  gap: 6px;
}
.log-console {
  flex: 1;
  min-height: 120px;
  overflow: auto;
  padding: 10px 12px;
  border-radius: 8px;
  background: #0f172a;
  color: #e2e8f0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-all;
}
.log-empty {
  color: #64748b;
  padding: 12px 0;
  text-align: center;
}
.log-line.level-info { color: #cbd5e1; }
.log-line.level-warn { color: #fbbf24; }
.log-line.level-error { color: #f87171; }
</style>
