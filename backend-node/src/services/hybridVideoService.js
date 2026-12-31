const { randomUUID, createHash } = require('crypto');
const path = require('path');
const models = require('./videoModelSelection');
const intents = require('./shotIntent');
const cost = require('./costEngine');
const comfy = require('./comfyVideoProvider');
const tela = require('./telaVideoProvider');
const gpuLock = require('./localGpuLock');
const h3 = require('./videoPromptAdapters/minimaxH3');
const adapters = require('./videoPromptAdapters');
const tasks = require('./taskService');
// 记录正在准备或运行中的本地 Tela 任务取消控制器，覆盖优化、等待 ComfyUI 和 render 全阶段
const activeTelaControllers = new Map();
function prepare(db, body) {
  const ctx = models.context(db,body);
  const selection = models.resolve(db,body,ctx);
  if (!selection) throw new Error('默认视频模型无效');
  const duration = Number(ctx.shot?.duration || body.duration || 5);
  if (!Number.isFinite(duration) || duration <= 0 || duration > 120) throw new Error('视频时长无效');
  const resolution = selection.local ? body.width && body.height ? `${body.width}x${body.height}` : 'workflow:auto' : body.resolution || null;
  const intent = intents.build(db,ctx.shot || {},{ ...body,duration });
  const fingerprint = createHash('sha256').update(JSON.stringify({
    storyboard_id: ctx.shot?.id || null, drama_id: ctx.project?.id || null,
    selection: selection.key, duration, resolution,
    intent: intents.hash(selection.local ? intent : intents.build(db,ctx.shot || {},{duration}),selection.local ? intent.last_frame ? 'FL2VA' : 'I2VA' : 'cloud'),
    free_prompt: ctx.shot ? null : body.prompt,
  })).digest('hex');
  return { ctx, selection, duration, resolution, intent, fingerprint,
    estimate: cost.estimateShot(db,selection,duration,resolution) };
}
function forecast(db, body) {
  let requests = body.requests;
  if (!requests) {
    const boards = db.prepare('SELECT id FROM storyboards WHERE episode_id = ? AND deleted_at IS NULL ORDER BY storyboard_number,id').all(Number(body.episode_id));
    const ids = body.shot_ids ? new Set(body.shot_ids.map(Number)) : null;
    requests = boards.filter(b=>!ids || ids.has(b.id)).map(b=>({storyboard_id:b.id,resolution:body.resolution,local_draft:body.local_draft}));
  }
  if (!Array.isArray(requests) || !requests.length || requests.length>500) throw new Error('请选择 1–500 个 Shot');
  const prepared = requests.map(r=>prepare(db,r));
  if (new Set(prepared.map(p=>p.fingerprint)).size !== prepared.length) throw new Error('预测请求包含重复 Shot');
  const episodes = Number(body.episodes || 1);
  if (!Number.isInteger(episodes) || episodes<1 || episodes>1000) throw new Error('集数必须在 1–1000');
  return { prepared, report: cost.summarize(db,prepared.map(p=>({ ...p.estimate, storyboard_id:p.ctx.shot?.id })),cost.settings(db),episodes) };
}
function quote(db,body) {
  const { prepared,report } = forecast(db,{...body,episodes:1});
  const token = randomUUID();
  const now = new Date().toISOString();
  db.prepare('DELETE FROM video_cost_quotes WHERE expires_at < ?').run(now);
  db.prepare('INSERT INTO video_cost_quotes(token,requests_json,settings_hash,expires_at) VALUES(?,?,?,?)')
    .run(token,JSON.stringify(prepared.map(p=>p.fingerprint)),cost.settingsHash(db),new Date(Date.now()+24*60*60000).toISOString());
  return { ...report,token };
}
function consumeQuote(db,body,p) {
  if (p.selection.local) return;
  if (body.cloud_confirmed !== true || !body.quote_token) throw Object.assign(new Error('包含收费云模型：请先查看成本预测并明确确认'),{status:409});
  db.transaction(()=>{
    const q = db.prepare('SELECT * FROM video_cost_quotes WHERE token = ? AND expires_at > ?').get(body.quote_token,new Date().toISOString());
    if (!q || q.settings_hash!==cost.settingsHash(db)) throw Object.assign(new Error('费用预测已失效，请重新预测并确认'),{status:409});
    const claims = JSON.parse(q.requests_json), consumed = JSON.parse(q.consumed_json);
    if (!claims.includes(p.fingerprint) || consumed.includes(p.fingerprint)) throw Object.assign(new Error('Shot、模型、时长或价格已变化，或该生成已提交，请重新确认'),{status:409});
    consumed.push(p.fingerprint);
    db.prepare('UPDATE video_cost_quotes SET consumed_json = ? WHERE token = ?').run(JSON.stringify(consumed),body.quote_token);
  })();
}
async function prepareSubmission(db,body) {
  const p = prepare(db,body);
  if (p.selection.local) {
    if (p.duration < 4 || p.duration > 15) throw new Error('当前 H3 Workflow 支持 4–15 秒，请调整该 Shot 的时长');
    if (body.audio) throw new Error('当前 H3 Workflow 未连接外部音频');
    if (p.selection.provider === 'local_tela') await tela.checkAvailable(cost.settings(db).tela);
    else await comfy.connection(cost.settings(db).comfy_url);
  }
  consumeQuote(db,body,p);
  return { prepared:p, body:{ ...body, provider:p.selection.provider, model:p.selection.model, config_id:p.selection.config_id,
    first_frame_url: p.selection.local ? p.intent.reference_image : body.first_frame_url,
    last_frame_url: p.selection.local ? p.intent.last_frame || null : body.last_frame_url,
    duration:p.duration, resolution:p.resolution, drama_id:p.ctx.project?.id || body.drama_id,
    prompt:p.selection.local ? body.prompt || p.intent.original_prompt : adapters.cloudPrompt(p.selection.model,p.intent,body.prompt) } };
}
function recordSubmission(db,id,p,body) {
  const now = new Date().toISOString();
  const retries = p.ctx.shot ? db.prepare('SELECT COUNT(*) n FROM video_generations WHERE storyboard_id = ? AND id <> ? AND deleted_at IS NULL').get(p.ctx.shot.id,id).n : 0;
  db.prepare('UPDATE video_generations SET config_id = ?, episode_id = ?, started_at = ?, estimated_cost = ?, retry_count = ?, cost_metadata = ?, generation_metadata = ? WHERE id = ?')
    .run(p.selection.config_id,p.ctx.episode?.id || null,now,p.estimate.api_cost,retries,JSON.stringify(p.estimate),
      JSON.stringify({ selection:p.selection.key, resolution_key:p.resolution, local_draft:body.local_draft===true, input:{ width:body.width,height:body.height,fps:body.fps,tela_loras:Array.isArray(body.tela_loras) ? body.tela_loras : null }, intent:p.intent }),id);
}
function promptState(db,id,body={}) {
  const shot = models.context(db,{storyboard_id:id}).shot;
  const { mapping } = comfy.loadTemplate();
  const mode = body.h3_mode || mapping.mode;
  const intent = intents.build(db,shot,body);
  const sourceHash = intents.hash(intent,mode);
  return { shot,intent,mode,sourceHash, mapping, stale:shot.source_prompt_hash!==sourceHash || shot.h3_mode!==mode };
}
async function optimize(db,log,id,body={}) {
  const state = promptState(db,id,body);
  const { shot,intent,mode,sourceHash } = state;
  if (!state.mapping.supported_modes.includes(mode)) throw new Error('当前 Workflow 未连接该 H3 Mode');
  if (shot.user_edited && shot.h3_mode !== mode && !body.force) throw new Error('手工 Prompt 的 H3 Mode 已变化，请手动更新或明确重新优化');
  if (shot.optimized_prompt && (shot.user_edited || !state.stale) && !body.force) return { ...state,cached:true,prompt:shot.optimized_prompt };
  const configs = require('./aiConfigService').listConfigs(db,'text').filter(c=>c.is_active && /deepseek/i.test(c.provider + ' ' + c.model));
  const config = configs.find(c=>c.is_default) || configs[0];
  if (!config) throw new Error('请在 AI 配置中启用 DeepSeek 文本模型以优化 H3 Prompt');
  const model = config.default_model || config.model?.[0];
  const output = await require('./aiClient').generateText(db,log,'text',JSON.stringify(intent),h3.systemPrompt(mode,intent.duration),
    { model,config_id:config.id,temperature:0.3,max_tokens:2000,signal:body.signal || null,
      dramaId: shot?.drama_id ?? db.prepare('SELECT drama_id FROM episodes WHERE id = ? AND deleted_at IS NULL').get(shot?.episode_id)?.drama_id ?? body.drama_id ?? null });
  const prompt = h3.validate(typeof output==='string' ? output : output?.text,mode,intent.duration);
  // An edit or intent change during an LLM request must never be overwritten.
  const current = promptState(db,id,body);
  if (current.sourceHash!==sourceHash || current.shot.optimized_prompt!==shot.optimized_prompt || current.shot.user_edited!==shot.user_edited) throw new Error('优化期间 Shot 或手工 Prompt 已变化，请重新检查');
  const now = new Date().toISOString();
  db.prepare('UPDATE storyboards SET source_prompt_hash = ?, h3_mode = ?, optimized_prompt = ?, provider_prompt = ?, prompt_version = ?, generated_by_model = ?, generated_at = ?, user_edited = 0 WHERE id = ?')
    .run(sourceHash,mode,prompt,prompt,h3.VERSION,model,now,Number(id));
  return { intent,mode,prompt,cached:false,stale:false,user_edited:false,generated_by_model:model,generated_at:now };
}
function editPrompt(db,id,body) {
  const state = promptState(db,id);
  if (body.shot_intent !== undefined) {
    if (!body.shot_intent || typeof body.shot_intent !== 'object' || Array.isArray(body.shot_intent)) throw new Error('Shot Intent 必须是 JSON 对象');
    db.prepare('UPDATE storyboards SET shot_intent = ? WHERE id = ?').run(JSON.stringify(body.shot_intent),Number(id));
  }
  if (body.optimized_prompt !== undefined) {
    const prompt = h3.validate(body.optimized_prompt,state.mode,state.intent.duration);
    db.prepare('UPDATE storyboards SET optimized_prompt = ?, provider_prompt = ?, user_edited = 1, h3_mode = ?, prompt_version = ?, source_prompt_hash = ? WHERE id = ?')
      .run(prompt,prompt,state.mode,h3.VERSION,state.sourceHash,Number(id));
  }
  const current = promptState(db,id);
  return {intent:current.intent,mode:current.mode,prompt:current.shot.optimized_prompt,stale:current.stale,user_edited:!!current.shot.user_edited};
}
async function runLocalTela(db, log, id) {
  const row = db.prepare('SELECT * FROM video_generations WHERE id = ?').get(Number(id));
  if (!row || row.status !== 'processing') return;
  const controller = new AbortController();
  const key = String(id);
  activeTelaControllers.set(key, controller);
  const s = cost.settings(db), meta = models.json(row.generation_metadata);
  const telaCfg = s.tela;
  const isCancelled = () => controller.signal.aborted || db.prepare('SELECT status FROM video_generations WHERE id = ?').get(id)?.status === 'cancelled';
  try {
    if (!row.storyboard_id) throw new Error('本地 Tela H3 需要关联 Shot');
    const mode = row.last_frame_url ? 'FL2VA' : 'I2VA';
    // 在获取 GPU 互斥锁之前完成云端提示词优化与图片尺寸读取，避免阻塞其他本地生图/视频任务
    const optimized = await optimize(db, log, row.storyboard_id, {
      duration: row.duration,
      first_frame_url: row.first_frame_url || row.image_url,
      last_frame_url: row.last_frame_url || null,
      h3_mode: mode,
      signal: controller.signal,
    });
    if (isCancelled()) return;
    const cfg = require('../config').loadConfig();
    const root = path.resolve(cfg.storage.local_path || './data/storage');
    const intent = meta.intent || optimized.intent;
    const firstFrame = comfy.localImage(row.first_frame_url || row.image_url || intent.reference_image, root);
    const lastFrame = row.last_frame_url ? comfy.localImage(row.last_frame_url, root) : null;
    const imgMeta = await require('sharp')(firstFrame).metadata();
    const { width, height } = tela.resolveSize(imgMeta.width, imgMeta.height, meta.input?.width, meta.input?.height);
    if (isCancelled()) return;
    await gpuLock.withLock(async () => {
      if (isCancelled() || db.prepare('SELECT status FROM video_generations WHERE id = ?').get(id)?.status !== 'processing') return;
      await tela.freeComfyUiMemory(s.comfy_url, {
        timeout_minutes: s.local_timeout_minutes,
        isCancelled,
        signal: controller.signal,
        onWait: q => {
          if (row.task_id) tasks.updateTaskStatus(db, row.task_id, 'processing', 5, `等待 ComfyUI 队列空闲（运行 ${q.running} / 排队 ${q.pending}）`);
        },
      });
      if (isCancelled()) return;
      const seed = row.seed ?? Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
      const loras = meta.input?.tela_loras !== null && meta.input?.tela_loras !== undefined ? meta.input.tela_loras : telaCfg.loras;
      meta.h3_mode = mode;
      meta.prompt_version = h3.VERSION;
      meta.tela_checkpoint = telaCfg.checkpoint;
      meta.tela_loras = tela.normalizeLoras(loras);
      meta.size = `${width}x${height}`;
      meta.frames = tela.h3Frames(row.duration);
      db.prepare('UPDATE video_generations SET prompt = ?, generation_metadata = ?, seed = ?, resolution = ? WHERE id = ?')
        .run(optimized.prompt, JSON.stringify(meta), seed, meta.size, id);
      if (row.task_id) tasks.updateTaskStatus(db, row.task_id, 'processing', 10, 'Tela MiniMax H3 正在生成');
      const subdir = require('./storageLayout').getProjectStorageSubdir(db, row.drama_id);
      const localPath = path.join(subdir || 'library', 'videos', `tela_${id}.mp4`).replace(/\\/g, '/');
      const destination = path.join(root, localPath);
      const rendered = await tela.render({
        prompt: optimized.prompt,
        first_frame: firstFrame,
        last_frame: lastFrame,
        duration: row.duration,
        width,
        height,
        seed,
        loras,
        output_file: destination,
      }, telaCfg, {
        jobId: id,
        timeout_minutes: s.local_timeout_minutes,
        signal: controller.signal,
        onProgress: p => {
          if (isCancelled()) return;
          const value = p.max > 0 ? Math.min(90, 10 + 80 * p.value / p.max) : 10;
          if (row.task_id) tasks.updateTaskStatus(db, row.task_id, 'processing', value, `Tela MiniMax H3 Sampling ${p.value}/${p.max}`);
        },
      });
      if (isCancelled()) return;
      const outputDuration = comfy.probeDuration(destination);
      const url = '/static/' + localPath;
      const now = new Date().toISOString();
      meta.generation_elapsed_seconds = rendered.generation_elapsed_seconds ?? null;
      db.prepare("UPDATE video_generations SET status = 'completed', video_url = ?, local_path = ?, output_duration = ?, completed_at = ?, updated_at = ?, generation_metadata = ?, generation_elapsed_seconds = ? WHERE id = ? AND status = 'processing'")
        .run(url, localPath, outputDuration, now, now, JSON.stringify(meta), meta.generation_elapsed_seconds, id);
      if (db.prepare('SELECT status FROM video_generations WHERE id = ?').get(id)?.status === 'cancelled') return;
      db.prepare('UPDATE storyboards SET video_url = ?, updated_at = ? WHERE id = ?').run(url, now, row.storyboard_id);
      if (row.task_id) tasks.updateTaskResult(db, row.task_id, { video_generation_id: id, video_url: url, status: 'completed' });
    });
  } catch (err) {
    const status = db.prepare('SELECT status FROM video_generations WHERE id = ?').get(id)?.status;
    if (status !== 'cancelled' && !controller.signal.aborted) {
      const msg = err.message?.startsWith('Local generation failed:') ? err.message : 'Local generation failed: ' + err.message;
      const now = new Date().toISOString();
      db.prepare("UPDATE video_generations SET status = 'failed', error_msg = ?, updated_at = ? WHERE id = ?").run(msg.slice(0, 1000), now, id);
      if (row.task_id) tasks.updateTaskError(db, row.task_id, msg);
      log.error('Local Tela H3 generation failed', { id, error: msg });
    }
  } finally {
    activeTelaControllers.delete(key);
    cost.finishRecord(db, id);
  }
}
async function runLocal(db,log,id,resume=false) {
  const row = db.prepare('SELECT * FROM video_generations WHERE id = ?').get(Number(id));
  if (!row || row.status!=='processing') return;
  const s = cost.settings(db), meta = models.json(row.generation_metadata);
  const address = meta.comfy_url || s.comfy_url;
  const { mapping } = comfy.loadTemplate();
  let promptId = resume ? row.provider_task_id : null;
  let stopProgress = null, sampling = null;
  let preparedOptimized = null;
  try {
    if (!promptId) {
      if (!row.storyboard_id) throw new Error('本地 H3 需要关联 Shot');
      // 提前在 GPU 锁外检查连接并执行提示词优化
      await comfy.connection(address);
      preparedOptimized = await optimize(db,log,row.storyboard_id,{duration:row.duration,first_frame_url:row.first_frame_url || row.image_url,last_frame_url:row.last_frame_url || null});
      if (db.prepare('SELECT status FROM video_generations WHERE id = ?').get(id)?.status !== 'processing') return;
    }
    await gpuLock.withLock(async () => {
      if (db.prepare('SELECT status FROM video_generations WHERE id = ?').get(id)?.status !== 'processing') return;
      if (!promptId) {
        const cfg = require('../config').loadConfig();
        const root = path.resolve(cfg.storage.local_path || './data/storage');
        const intent = meta.intent || preparedOptimized.intent;
        const image = await comfy.upload(address,comfy.localImage(row.first_frame_url || row.image_url || intent.reference_image,root));
        const lastFrame = row.last_frame_url ? await comfy.upload(address,comfy.localImage(row.last_frame_url,root)) : null;
        const bound = comfy.bindWorkflow({ ...meta.input,prompt:preparedOptimized.prompt,image,duration:row.duration,seed:row.seed,last_frame:lastFrame });
        meta.client_id = randomUUID();
        stopProgress = comfy.watchProgress(address,meta.client_id,()=>promptId,progress=>{sampling=progress;});
        const response = await comfy.request(address,'/prompt',{prompt:bound.workflow,client_id:meta.client_id});
        if (!response.prompt_id || Object.keys(response.node_errors || {}).length) throw new Error('H3 Workflow 提交失败: '+JSON.stringify(response.node_errors || response));
        promptId = response.prompt_id;
        meta.comfy_url = address; meta.h3_mode = mapping.mode; meta.prompt_version = h3.VERSION;
        const seed=bound.workflow[mapping.fields.seed.node].inputs[mapping.fields.seed.input];
        db.prepare('UPDATE video_generations SET provider_task_id = ?, prompt = ?, generation_metadata = ?, seed = ? WHERE id = ?').run(promptId,preparedOptimized.prompt,JSON.stringify(meta),seed,id);
      }
      if (!stopProgress && meta.client_id) stopProgress = comfy.watchProgress(address,meta.client_id,()=>promptId,progress=>{sampling=progress;});
      const result = await comfy.waitForOutput(address,promptId,mapping,{timeout_minutes:s.local_timeout_minutes,
        isCancelled:()=>db.prepare('SELECT status FROM video_generations WHERE id = ?').get(id)?.status==='cancelled',
        onProgress:progress=>{
          const value = sampling?.max > 0 ? Math.min(90,10+80*sampling.value/sampling.max) : progress.status==='running' ? 10 : 5;
          const message = progress.status==='running' ? sampling?.max ? `MiniMax H3 Sampling ${sampling.value}/${sampling.max}` : 'MiniMax H3 正在执行节点' : `ComfyUI Queue: ${progress.queue_position}`;
          if (row.task_id) tasks.updateTaskStatus(db,row.task_id,'processing',value,message);
        } });
      const cfg = require('../config').loadConfig();
      const root = path.resolve(cfg.storage.local_path || './data/storage');
      const subdir = require('./storageLayout').getProjectStorageSubdir(db,row.drama_id);
      const localPath = path.join(subdir || 'library','videos',`h3_${id}.mp4`).replace(/\\/g,'/');
      const destination = path.join(root,localPath);
      await comfy.download(address,result.output,destination);
      const outputDuration = comfy.probeDuration(destination);
      const url = '/static/' + localPath;
      const now = new Date().toISOString();
      const runtime = result.history.status?.messages || [];
      const started = runtime.find(m=>m[0]==='execution_start')?.[1]?.timestamp;
      const completed = runtime.find(m=>m[0]==='execution_success')?.[1]?.timestamp;
      meta.generation_elapsed_seconds = started && completed ? (completed-started)/1000 : null;
      db.prepare("UPDATE video_generations SET status = 'completed', video_url = ?, local_path = ?, output_duration = ?, completed_at = ?, updated_at = ?, generation_metadata = ?, generation_elapsed_seconds = ? WHERE id = ? AND status = 'processing'")
        .run(url,localPath,outputDuration,now,now,JSON.stringify(meta),meta.generation_elapsed_seconds,id);
      if (db.prepare('SELECT status FROM video_generations WHERE id = ?').get(id).status==='cancelled') return;
      db.prepare('UPDATE storyboards SET video_url = ?, updated_at = ? WHERE id = ?').run(url,now,row.storyboard_id);
      if (row.task_id) tasks.updateTaskResult(db,row.task_id,{video_generation_id:id,video_url:url,status:'completed'});
    });
  } catch (err) {
    const status = db.prepare('SELECT status FROM video_generations WHERE id = ?').get(id)?.status;
    if (status!=='cancelled') {
      const msg = err.message==='ComfyUI Offline' || err.message.startsWith('Local generation failed:') ? err.message : 'Local generation failed: '+err.message;
      const now = new Date().toISOString();
      db.prepare("UPDATE video_generations SET status = 'failed', error_msg = ?, updated_at = ? WHERE id = ?").run(msg.slice(0,1000),now,id);
      if (row.task_id) tasks.updateTaskError(db,row.task_id,msg);
      log.error('Local H3 generation failed',{id,error:msg});
    }
  } finally { stopProgress?.(); cost.finishRecord(db,id); }
}
async function cancel(db,id) {
  const row = db.prepare('SELECT * FROM video_generations WHERE id = ? AND deleted_at IS NULL').get(Number(id));
  if (row && row.provider === 'local_tela' && row.status === 'processing') {
    activeTelaControllers.get(String(row.id))?.abort();
    tela.cancelProcess(row.id);
    db.prepare("UPDATE video_generations SET status = 'cancelled', updated_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
    if (row.task_id) tasks.updateTaskError(db, row.task_id, 'Local generation cancelled');
    cost.finishRecord(db, row.id);
    return;
  }
  if (!row || row.provider!=='local_comfyui' || row.status!=='processing' || !row.provider_task_id) throw new Error('只能取消已提交的本地 ComfyUI 任务');
  await comfy.cancel(models.json(row.generation_metadata).comfy_url || cost.settings(db).comfy_url,row.provider_task_id);
  db.prepare("UPDATE video_generations SET status = 'cancelled', updated_at = ? WHERE id = ?").run(new Date().toISOString(),row.id);
  if (row.task_id) tasks.updateTaskError(db,row.task_id,'Local generation cancelled');
  cost.finishRecord(db,row.id);
}
async function keepStatic(db,id) {
  const ctx=models.context(db,{storyboard_id:id});
  const cfg=require('../config').loadConfig();
  const root=path.resolve(cfg.storage.local_path || './data/storage');
  const first=ctx.shot.first_frame_image_id ? db.prepare('SELECT local_path,image_url FROM image_generations WHERE id = ?').get(ctx.shot.first_frame_image_id) : null;
  const image=comfy.localImage(first?.local_path || first?.image_url || ctx.shot.composed_image || ctx.shot.image_url,root);
  const subdir=require('./storageLayout').getProjectStorageSubdir(db,ctx.project.id);
  const localPath=path.join(subdir,'videos',`static_${id}_${randomUUID()}.mp4`).replace(/\\/g,'/');
  const destination=path.join(root,localPath);
  require('fs').mkdirSync(path.dirname(destination),{recursive:true});
  const duration=Number(ctx.shot.duration)>0 ? Number(ctx.shot.duration) : 5;
  await new Promise((resolve,reject)=>{
    const child=require('child_process').spawn(require('../utils/ffmpegPath').getFfmpegPath(),['-y','-loop','1','-i',image,'-t',String(duration),'-vf','scale=trunc(iw/2)*2:trunc(ih/2)*2','-r','24','-c:v','libx264','-pix_fmt','yuv420p',destination],{windowsHide:true,stdio:['ignore','ignore','pipe']});
    let error='';child.stderr.on('data',b=>{error=(error+b).slice(-1000);});
    child.on('error',reject);child.on('close',code=>code===0 ? resolve() : reject(new Error('Keep Static FFmpeg 失败: '+error)));
  });
  const url='/static/'+localPath,now=new Date().toISOString();
  db.prepare('UPDATE storyboards SET video_url = ?, updated_at = ? WHERE id = ?').run(url,now,Number(id));
  db.prepare("INSERT INTO video_generations(drama_id,episode_id,storyboard_id,provider,model,duration,output_duration,video_url,local_path,status,started_at,completed_at,created_at,updated_at,estimated_cost,calculated_cost,actual_cost) VALUES(?,?,?,'static','still-image',?,?,?,?,'completed',?,?,?,?,0,0,0)")
    .run(ctx.project.id,ctx.episode.id,Number(id),duration,comfy.probeDuration(destination),url,localPath,now,now,now,now);
  return {video_url:url};
}
module.exports = { prepare,forecast,quote,prepareSubmission,recordSubmission,promptState,optimize,editPrompt,runLocal,runLocalTela,cancel,keepStatic };
