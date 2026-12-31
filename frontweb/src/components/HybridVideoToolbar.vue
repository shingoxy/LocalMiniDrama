<template>
  <div class="hybrid-toolbar">
    <div class="toolbar-row">
      <el-tag>Hybrid Local + Cloud</el-tag>
      <el-button size="small" :disabled="busy" @click="assignEpisode('local:tela-minimax-h3')">全部使用 Tela H3</el-button>
      <el-select :model-value="null" placeholder="全部使用云端模型" style="width:260px" size="small" :disabled="busy" @change="assignEpisode">
        <el-option v-for="m in cloudModels" :key="m.key" :label="m.label" :value="m.key" />
      </el-select>
      <el-button size="small" :disabled="busy" @click="assignEpisode('auto')">恢复默认</el-button>
      <el-button size="small" @click="openSettings">ComfyUI / Tela / Cost Settings</el-button>
      <el-button size="small" :loading="checking" @click="connection">Test ComfyUI</el-button>
      <el-button size="small" :loading="checkingTela" @click="testTela">Test Tela</el-button>
      <el-tag v-if="connectionText" :type="connectionText==='ComfyUI Offline' ? 'danger' : 'info'">{{ connectionText }}</el-tag>
      <el-tag v-if="telaStatusText" :type="telaStatusOk ? 'success' : 'danger'">{{ telaStatusText }}</el-tag>
    </div>
    <div class="toolbar-row">
      <span>Project Default Video Model</span>
      <el-select v-model="projectDefault" style="width:260px" size="small" :disabled="busy" @change="assignProject">
        <el-option label="Auto / 默认本地 Tela H3" value="auto" />
        <el-option v-for="m in models" :key="m.key" :label="m.label" :value="m.key" />
      </el-select>
      <span>本集：{{ episodeLabel }}</span>
    </div>
    <div class="toolbar-row">
      <el-checkbox :model-value="selected.length===shots.length && shots.length>0" @change="toggleAll">全选</el-checkbox>
      <el-select :model-value="null" placeholder="将选中 Shot 设置为" style="width:260px" size="small" :disabled="!selected.length || busy" @change="assignSelected">
        <el-option label="Auto / Default" value="auto" />
        <el-option v-for="m in models" :key="m.key" :label="m.label" :value="m.key" />
      </el-select>
      <el-button size="small" :disabled="!selected.length || busy" @click="$emit('generate',{ids:selected})">Generate Selected</el-button>
      <el-button size="small" :disabled="!selected.length || busy" @click="$emit('generate',{ids:selected,local_draft:true})">Local Draft / 本地预演</el-button>
      <el-button size="small" :disabled="busy" @click="$emit('generate',{ids:shots.map(s=>s.id)})">Generate All（按 Shot 路由）</el-button>
      <el-button size="small" @click="showForecast">单集 / 整季成本</el-button>
      <el-button size="small" @click="showHistory">Generation History</el-button>
    </div>
    <el-checkbox-group v-model="selected" class="shot-checks">
      <el-checkbox v-for="(s,i) in shots" :key="s.id" :value="s.id">Shot {{ String(i+1).padStart(2,'0') }}</el-checkbox>
    </el-checkbox-group>
    <details v-if="report">
      <summary>当前 Episode 成本预测：{{ budgetText }}{{ report.incomplete ? '（部分费用未知）' : '' }}</summary>
      <pre class="forecast-text">{{ costReportText(report) }}</pre>
    </details>
    <el-dialog v-model="settingsOpen" title="ComfyUI / Tela / Cost Settings" width="min(1100px,95vw)" append-to-body>
      <el-form label-width="230px" size="small">
        <el-divider content-position="left">Tela H3 默认设置与 LoRA（独立进程，不依赖 ComfyUI）</el-divider>
        <el-form-item label="Tela 可执行路径">
          <div class="tela-inline">
            <el-input v-model="settings.tela.bin" placeholder="tela" style="flex:1;min-width:180px" />
            <el-button size="small" :loading="loadingTelaDoctor" @click="loadTelaDoctor">刷新本地模型 / LoRA</el-button>
          </div>
          <span v-if="telaDoctorText" class="hint">{{ telaDoctorText }}</span>
        </el-form-item>
        <el-form-item label="Checkpoint">
          <el-select v-model="settings.tela.checkpoint" allow-create filterable style="width:100%" placeholder="选择或输入底模文件名">
            <el-option v-for="c in availableTelaCheckpoints" :key="c" :label="c" :value="c" />
          </el-select>
        </el-form-item>
        <el-form-item label="快捷预设">
          <el-button size="small" @click="applyTelaPreset('fast4')">快速 4 步 (LightX2V)</el-button>
          <el-button size="small" @click="applyTelaPreset('quality20')">20 步无蒸馏 (无 LoRA)</el-button>
        </el-form-item>
        <el-form-item label="采样参数">
          <div class="tela-inline">
            <span>Steps</span><el-input-number v-model="settings.tela.steps" :min="1" :max="100" style="width:105px" />
            <span>Sampler</span><el-input v-model="settings.tela.sampler" style="width:110px" />
            <span>Shift</span><el-input v-model="settings.tela.shift" style="width:90px" />
            <span>VRAM</span>
            <el-select v-model="settings.tela.vram_budget" style="width:100px">
              <el-option v-for="b in ['auto','6gb','8gb','12gb','16gb','24gb']" :key="b" :label="b" :value="b" />
            </el-select>
            <span>Spark</span><el-switch v-model="settings.tela.spark" />
            <span>Audio</span>
            <el-select v-model="settings.tela.audio" style="width:110px">
              <el-option v-for="a in ['generate','none','forced']" :key="a" :label="a" :value="a" />
            </el-select>
          </div>
        </el-form-item>
        <el-form-item label="默认加载 LoRA 列表">
          <div class="lora-list">
            <div v-for="(lora,i) in settings.tela.loras" :key="i" class="plan-row">
              <el-switch v-model="lora.enabled" />
              <el-select v-model="lora.name" allow-create filterable placeholder="选择或输入 LoRA" style="flex:1;min-width:260px" size="small">
                <el-option v-for="item in availableTelaLoras" :key="item" :label="item" :value="item" />
              </el-select>
              <el-input-number v-model="lora.strength" :min="-10" :max="10" :step="0.05" :precision="2" style="width:120px" size="small" />
              <el-select v-model="lora.mode" style="width:100px" size="small">
                <el-option v-for="mode in ['branch','fold','auto','ref']" :key="mode" :label="mode" :value="mode" />
              </el-select>
              <el-button link @click="settings.tela.loras.splice(i,1)">移除</el-button>
            </div>
            <el-button size="small" @click="addTelaLora">添加 LoRA</el-button>
            <span class="hint">无启用 LoRA 时将显式传 --lora none，不会回退默认 preset</span>
          </div>
        </el-form-item>
        <el-divider content-position="left">ComfyUI / 成本设置</el-divider>
        <el-form-item label="ComfyUI URL"><el-input v-model="settings.comfy_url" /></el-form-item>
        <el-form-item label="Local Timeout (min)"><el-input-number v-model="settings.local_timeout_minutes" :min="1" :max="1440" /></el-form-item>
        <el-form-item label="Retry Budget Multiplier"><el-select v-model="settings.retry_multiplier"><el-option v-for="n in [1,1.2,1.5,2]" :key="n" :value="n" :label="n+'x'" /></el-select><span class="hint">只调整预算，不自动重试</span></el-form-item>
        <el-form-item label="Expected Episodes Per Month"><el-input-number v-model="settings.expected_episodes_per_month" :min="1" /></el-form-item>
        <el-form-item label="Enable Electricity Estimate"><el-switch v-model="settings.electricity.enabled" /></el-form-item>
        <el-form-item v-if="settings.electricity.enabled" label="Average System Power W"><el-input-number v-model="settings.electricity.power_w" :min="0" /></el-form-item>
        <el-form-item v-if="settings.electricity.enabled" label="Electricity Price CNY/kWh"><el-input-number v-model="settings.electricity.price_per_kwh" :min="0" :precision="3" /></el-form-item>
      </el-form>
      <p>模型价格：请按实际账户填写；空价格表示未知。币种分别汇总，API 费用与月费分摊分别显示。</p>
      <el-table :data="prices" size="small" max-height="320">
        <el-table-column label="Provider / Model" min-width="240"><template #default="{row}"><el-select :model-value="priceModelKey(row)" size="small" @change="key=>setPriceModel(row,key)"><el-option v-for="m in models" :key="m.key" :label="m.label" :value="m.key" /></el-select><br>{{ row.provider }}</template></el-table-column>
        <el-table-column label="Billing Type" width="170"><template #default="{row}"><el-select v-model="row.billing_type" size="small"><el-option v-for="t in billingTypes" :key="t" :label="t" :value="t" /></el-select></template></el-table-column>
        <el-table-column label="Price" width="135"><template #default="{row}"><el-input-number v-model="row.price" :min="0" :precision="4" :controls="false" style="width:110px" size="small" /></template></el-table-column>
        <el-table-column label="Currency" width="85"><template #default="{row}"><el-input v-model="row.currency" size="small" /></template></el-table-column>
        <el-table-column label="Resolution" width="100"><template #default="{row}"><el-input v-model="row.resolution" size="small" /></template></el-table-column>
        <el-table-column label="Effective Date" width="145"><template #default="{row}"><el-input v-model="row.effective_date" type="date" size="small" /></template></el-table-column>
        <el-table-column label="" width="65"><template #default="{row,$index}"><el-button link @click="prices.splice($index,1)">移除</el-button></template></el-table-column>
      </el-table>
      <el-button size="small" @click="addPrice">新增价格 / 分辨率档</el-button>
      <p>Subscription Plan：¥500/月、每月 20 集 = ¥25 fixed allocation/episode。额度未知时留空，不代表无限。</p>
      <div v-for="(plan,i) in settings.subscriptions" :key="i" class="plan-row">
        <el-switch v-model="plan.enabled" />
        <el-input v-model="plan.name" placeholder="Name" style="width:130px" size="small" />
        <el-input-number v-model="plan.monthly_fee" :min="0" :precision="2" style="width:140px" size="small" /><span>/month</span>
        <el-input v-model="plan.currency" style="width:75px" size="small" />
        <el-input v-model="plan.provider" placeholder="Provider（空=全部订阅模型）" style="width:190px" size="small" />
        <el-input-number v-model="plan.included_quota" :min="0" :controls="false" placeholder="Included Quota（未知留空）" style="width:150px" size="small" />
        <el-select v-model="plan.quota_unit" style="width:100px" size="small"><el-option v-for="u in ['requests','seconds','images']" :key="u" :label="u" :value="u" /></el-select>
        <el-input-number v-model="plan.overage_price" :min="0" :precision="4" :controls="false" placeholder="Overage Price" style="width:125px" size="small" />
        <el-button link @click="settings.subscriptions.splice(i,1)">移除</el-button>
      </div>
      <el-button size="small" @click="addPlan">添加 Subscription Plan</el-button>
      <p class="hint">当前 H3 Mode: {{ mapping?.mode }} · {{ mapping?.native_fps }} FPS · 外部音频/尾帧以 Mapping 为准。</p>
      <template #footer><el-button @click="settingsOpen=false">关闭</el-button><el-button type="primary" @click="saveSettings">保存设置和价格</el-button></template>
    </el-dialog>
    <el-dialog v-model="forecastOpen" title="单集 / 整季成本预测" width="min(950px,95vw)" append-to-body>
      <el-select v-model="seasonEpisodes" size="small" @change="updateSeason"><el-option v-for="n in [1,10,30,100]" :key="n" :label="n+' Episodes'" :value="n" /></el-select>
      <p>以当前 Episode 的 Provider 分配与时长按比例推算。</p>
      <pre class="forecast-text">{{ seasonReport ? costReportText(seasonReport) : '加载中…' }}</pre>
    </el-dialog>
    <el-dialog v-model="historyOpen" title="Generation History · Actual 未返回时为未知" width="min(1150px,95vw)" append-to-body>
      <el-button size="small" @click="showHistory">刷新 / Queue / Progress</el-button>
      <el-table :data="history" size="small" max-height="500">
        <el-table-column prop="storyboard_id" label="Shot" width="65" />
        <el-table-column prop="provider" label="Provider" width="120" />
        <el-table-column prop="model" label="Model" min-width="170" />
        <el-table-column prop="duration" label="Sec" width="60" />
        <el-table-column prop="resolution" label="Resolution" width="100" />
        <el-table-column prop="status" label="Status" width="95" />
        <el-table-column prop="error_msg" label="Error" min-width="160" show-overflow-tooltip />
        <el-table-column prop="elapsed_seconds" label="Elapsed sec" width="100" />
        <el-table-column label="Estimated / Calculated / Actual" width="210"><template #default="{row}">{{ recordMoney(row,'estimated_cost') }} / {{ recordMoney(row,'calculated_cost') }} / {{ recordMoney(row,'actual_cost') }}</template></el-table-column>
        <el-table-column prop="retry_count" label="Retry" width="65" />
        <el-table-column label="Action" width="105"><template #default="{row}"><el-button v-if="['local_tela','local_comfyui'].includes(row.provider) && row.status==='processing'" size="small" @click="cancel(row)">Cancel</el-button></template></el-table-column>
      </el-table>
      <p v-if="queueText">{{ queueText }}</p>
    </el-dialog>
  </div>
</template>
<script setup>
import { ref, computed, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { hybridVideoAPI } from '@/api/hybridVideo'
import { money, costReportText } from '@/utils/videoCostReport'
const props=defineProps({dramaId:Number,episodeId:Number,shots:{type:Array,default:()=>[]},resolution:String,busy:Boolean})
const emit=defineEmits(['state','generate','changed'])
const DEFAULT_LIGHTX2V_LORA='minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy_resized_avg_rank_21_bf16.safetensors'
const emptyTela=()=>({bin:'tela',checkpoint:'minimax_h3_fl2va_pruned_int8_convrot.safetensors',text_encoder:'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',vram_budget:'8gb',cuda_graph:'off',spark:true,sampler:'euler',steps:4,cfg:1,shift:'12/3',audio:'generate',quant_dit:'int8',quant_text:'nvfp4a8',quant_vae_video_dec:'int8:bf16',quant_attn_dense:'f16',loras:[{name:DEFAULT_LIGHTX2V_LORA,strength:1,mode:'branch',enabled:true}]})
const models=ref([]),selected=ref([]),report=ref(null),settingsOpen=ref(false),settings=ref({electricity:{},subscriptions:[],tela:emptyTela()}),prices=ref([]),mapping=ref(null)
const projectDefault=ref('auto'),episodeSelection=ref('auto'),connectionText=ref(''),checking=ref(false)
const checkingTela=ref(false),telaStatusText=ref(''),telaStatusOk=ref(false),loadingTelaDoctor=ref(false),telaDoctorText=ref('')
const availableTelaCheckpoints=ref([]),availableTelaLoras=ref([])
const forecastOpen=ref(false),seasonEpisodes=ref(1),seasonReport=ref(null),historyOpen=ref(false),history=ref([]),queueText=ref('')
const cloudModels=computed(()=>models.value.filter(m=>!m.local))
const budgetText=computed(()=>Object.entries(report.value?.totals || {}).map(([currency,total])=>money(total.base_total,currency)).join(' + '))
const episodeLabel=computed(()=>models.value.find(m=>m.key===episodeSelection.value)?.label || 'Auto / Project Default')
const billingTypes=['per_second','per_request','per_image','monthly_subscription','local_compute']
const today=()=>new Date().toISOString().slice(0,10)
let refreshVersion=0
async function refresh() {
  if (!props.episodeId) return
  const version=++refreshVersion,episodeId=props.episodeId
  const [ms,config,state]=await Promise.all([hybridVideoAPI.models(),hybridVideoAPI.settings(),hybridVideoAPI.state(episodeId)])
  if (version!==refreshVersion || episodeId!==props.episodeId) return
  models.value=ms;mapping.value=config.mapping;projectDefault.value=state.project_default || 'auto';episodeSelection.value=state.episode_selection || 'auto'
  if (!settingsOpen.value) {
    settings.value={...config.settings,tela:{...emptyTela(),...(config.settings.tela || {}),loras:Array.isArray(config.settings.tela?.loras) ? config.settings.tela.loras.map(l=>({...l})) : emptyTela().loras}}
    prices.value=[...config.prices]
    for (const m of ms) if (!prices.value.some(p=>p.provider===m.provider && p.model===m.model)) prices.value.push({provider:m.provider,model:m.model,billing_type:m.local ? 'local_compute' : 'per_second',price:m.local ? 0 : null,currency:'CNY',resolution:'*',effective_date:today()})
  }
  selected.value=selected.value.filter(id=>props.shots.some(s=>s.id===id))
  const forecast=props.shots.length ? await hybridVideoAPI.forecast({episode_id:episodeId,resolution:props.resolution}) : null
  if (version!==refreshVersion || episodeId!==props.episodeId) return
  report.value=forecast
  emit('state',{models:ms,report:report.value})
}
watch(()=>[props.episodeId,props.shots.map(s=>`${s.id}:${s.duration}:${s.video_prompt}:${s.image_url}`).join('|'),props.resolution],()=>refresh().catch(()=>{report.value=null;emit('state',{models:models.value,report:null})}),{immediate:true})
async function assignEpisode(key) { await hybridVideoAPI.selection({scope:'episode',episode_id:props.episodeId,key});emit('changed');await refresh() }
async function assignProject(key) { await hybridVideoAPI.selection({scope:'project',drama_id:props.dramaId,key});await refresh() }
async function assignSelected(key) { await hybridVideoAPI.selection({scope:'shots',shot_ids:selected.value,key});emit('changed');await refresh() }
function toggleAll(value) { selected.value=value ? props.shots.map(s=>s.id) : [] }
async function connection() {
  checking.value=true
  try { const r=await hybridVideoAPI.connection();connectionText.value=`ComfyUI Online · ${r.address} · ${r.mapping.mode}` }
  catch(e) { connectionText.value=e.message==='ComfyUI Offline' ? 'ComfyUI Offline' : e.message }
  finally { checking.value=false }
}
async function testTela() {
  checkingTela.value=true
  try {
    const r=await hybridVideoAPI.telaConnection()
    telaStatusOk.value=true
    telaStatusText.value=`Tela ${r.version || 'OK'} · ${r.gpu?.name || 'GPU OK'}`
  } catch(e) {
    telaStatusOk.value=false
    telaStatusText.value=e.message || 'Tela 不可用'
  } finally { checkingTela.value=false }
}
async function loadTelaDoctor() {
  loadingTelaDoctor.value=true
  try {
    const r=await hybridVideoAPI.telaDoctor()
    availableTelaCheckpoints.value=r.checkpoints || []
    availableTelaLoras.value=r.loras || []
    telaDoctorText.value=`Tela ${r.version || ''} · 发现 ${availableTelaCheckpoints.value.length} 个 H3 底模 / ${availableTelaLoras.value.length} 个 LoRA`
  } catch(e) {
    telaDoctorText.value=e.message || '无法读取 Tela 模型列表'
  } finally { loadingTelaDoctor.value=false }
}
function openSettings() {
  if (!settings.value.tela) settings.value.tela=emptyTela()
  if (!Array.isArray(settings.value.tela.loras)) settings.value.tela.loras=[]
  settingsOpen.value=true
  loadTelaDoctor()
}
function applyTelaPreset(preset) {
  if (!settings.value.tela) settings.value.tela=emptyTela()
  if (preset==='fast4') {
    Object.assign(settings.value.tela,{steps:4,sampler:'euler',cfg:1,shift:'12/3',spark:true,loras:[{name:DEFAULT_LIGHTX2V_LORA,strength:1,mode:'branch',enabled:true}]})
  } else if (preset==='quality20') {
    Object.assign(settings.value.tela,{steps:20,sampler:'euler',cfg:1,shift:'12/3',spark:true,loras:[]})
  }
}
function addTelaLora() {
  if (!settings.value.tela) settings.value.tela=emptyTela()
  settings.value.tela.loras.push({name:'',strength:1,mode:'branch',enabled:true})
}
function addPlan() { settings.value.subscriptions.push({name:'Agent Plan',monthly_fee:500,included_quota:null,quota_unit:'requests',overage_price:null,enabled:false,currency:'CNY',provider:''}) }
function addPrice() { const m=models.value[0];if(m) prices.value.push({provider:m.provider,model:m.model,billing_type:'per_second',price:null,currency:'CNY',resolution:'720p',effective_date:today()}) }
function priceModelKey(row) { return models.value.find(m=>m.provider===row.provider && m.model===row.model)?.key }
function setPriceModel(row,key) { const m=models.value.find(m=>m.key===key);if(m) {row.provider=m.provider;row.model=m.model} }
async function saveSettings() { await hybridVideoAPI.saveSettings({settings:settings.value,prices:prices.value});settingsOpen.value=false;await refresh();ElMessage.success('ComfyUI / Cost 设置已保存') }
async function updateSeason() { seasonReport.value=await hybridVideoAPI.forecast({episode_id:props.episodeId,resolution:props.resolution,episodes:seasonEpisodes.value}) }
async function showForecast() { forecastOpen.value=true;await updateSeason() }
function recordMoney(row,field) { let currency='CNY';try {currency=JSON.parse(row.cost_metadata || '{}').currency || currency}catch{}return money(row[field],currency) }
async function showHistory() { history.value=await hybridVideoAPI.history(props.episodeId);historyOpen.value=true;try {const q=await fetch('/api/v1/hybrid-video/queue').then(r=>r.json());queueText.value=q.data ? `ComfyUI: Running ${q.data.queue_running.length} / Pending ${q.data.queue_pending.length}` : q.error?.message}catch{queueText.value='ComfyUI Offline'} }
async function cancel(row) { await hybridVideoAPI.cancel(row.id);await showHistory();ElMessage.success('本地任务已取消') }
defineExpose({refresh})
</script>
<style scoped>
.hybrid-toolbar{padding:12px;margin:12px 0;border:1px solid var(--el-border-color);border-radius:8px;background:var(--el-bg-color)}
.toolbar-row,.plan-row,.tela-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:8px 0}.lora-list{width:100%}.shot-checks{max-height:100px;overflow:auto}.hint{color:var(--el-text-color-secondary);font-size:12px;margin-left:8px}.forecast-text{white-space:pre-wrap;font:inherit;line-height:1.7}
</style>
