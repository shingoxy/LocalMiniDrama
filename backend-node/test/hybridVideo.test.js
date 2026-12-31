const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const models = require('../src/services/videoModelSelection');
const costs = require('../src/services/costEngine');
const hybrid = require('../src/services/hybridVideoService');
const comfy = require('../src/services/comfyVideoProvider');
const tela = require('../src/services/telaVideoProvider');
const h3 = require('../src/services/videoPromptAdapters/minimaxH3');
const log = { info(){},warn(){},error(){},debug(){} };
function migrate(db) {
  const old = console.log; console.log=()=>{};
  try { require('../src/db/migrate').runMigrationsAndEnsure(db); } finally {console.log=old;}
}
function fixture(t) {
  const db = new Database(':memory:');migrate(db);t.after(()=>db.close());
  db.prepare("INSERT INTO dramas(id,title) VALUES(1,'Existing drama')").run();
  db.prepare('INSERT INTO episodes(id,drama_id,episode_number) VALUES(1,1,1)').run();
  for (const id of [1,2,3]) db.prepare("INSERT INTO storyboards(id,episode_id,duration,video_prompt,action,dialogue) VALUES(?,1,5,'A person opens a letter.','Open a letter','Hello.')").run(id);
  for (const [id,provider,model] of [[1,'volces','seedance-fast'],[2,'kling','kling-v1'],[3,'deepseek','deepseek-test']]) db.prepare('INSERT INTO ai_service_configs(id,service_type,provider,model,default_model,is_active,is_default) VALUES(?,?,?,?,?,1,1)')
    .run(id,id===3 ? 'text' : 'video',provider,JSON.stringify([model]),model);
  const cloud=models.catalog(db).find(m=>m.model==='seedance-fast');
  return {db,cloud};
}
const validPrompt=()=>h3.alignment('I2VA',5)+'\n\nintegrated_multimodal_description: [Shot 1] The person opens a letter.\n\noverall_soundscape: Paper rustles.\n\nnon_diegetic_music: N/A';
test('migration preserves old storyboard data and is idempotent',t=>{
  const {db}=fixture(t);migrate(db);assert.equal(db.prepare('SELECT video_prompt FROM storyboards WHERE id=1').get().video_prompt,'A person opens a letter.');
  assert.equal(db.prepare('SELECT actual_cost FROM video_generations').all().length,0);
});
test('scene single-prompt migration repairs an existing database without changing saved scene prompts',t=>{
  const {db}=fixture(t);
  db.prepare("INSERT INTO scenes(id,drama_id,location,prompt,polished_prompt) VALUES(1,1,'Studio','Original scene','Saved four-view prompt')").run();
  db.exec('ALTER TABLE scenes DROP COLUMN polished_prompt_single');
  migrate(db);migrate(db);
  const scene=db.prepare('SELECT prompt,polished_prompt,polished_prompt_single FROM scenes WHERE id=1').get();
  assert.equal(scene.prompt,'Original scene');
  assert.equal(scene.polished_prompt,'Saved four-view prompt');
  assert.equal(scene.polished_prompt_single,null);
});
test('shot overrides episode and project; all-shot action clears overrides',t=>{
  const {db,cloud}=fixture(t);
  models.select(db,{scope:'project',drama_id:1,key:models.LOCAL.key});
  assert.equal(hybrid.prepare(db,{storyboard_id:1}).selection.local,true);
  models.select(db,{scope:'episode',episode_id:1,key:cloud.key});
  models.select(db,{scope:'shots',shot_ids:[1,2],key:models.LOCAL.key});
  assert.deepEqual([1,2,3].map(storyboard_id=>hybrid.prepare(db,{storyboard_id}).selection.local),[true,true,false]);
  models.select(db,{scope:'episode',episode_id:1,key:models.LOCAL.key});
  assert.deepEqual([1,2,3].map(storyboard_id=>hybrid.prepare(db,{storyboard_id}).selection.local),[true,true,true]);
});
test('batch selection is atomic and disabled explicit config never falls back',t=>{
  const {db,cloud}=fixture(t);
  assert.throws(()=>models.select(db,{scope:'shots',shot_ids:[1,999],key:cloud.key}));
  assert.equal(db.prepare('SELECT video_model FROM storyboards WHERE id=1').get().video_model,null);
  models.select(db,{scope:'shots',shot_ids:[1],key:cloud.key});
  db.prepare('UPDATE ai_service_configs SET is_active=0 WHERE id=1').run();
  assert.throws(()=>hybrid.prepare(db,{storyboard_id:1}),/停用|未配置/);
});
test('unset video selection defaults to local Tela H3 and keeps ComfyUI H3 selectable',t=>{
  const {db,cloud}=fixture(t);
  assert.equal(models.resolve(db,{storyboard_id:1}).key,'local:tela-minimax-h3');
  assert.equal(models.resolve(db,{storyboard_id:1}).provider,'local_tela');
  assert.equal(models.resolve(db,{local_draft:true}).key,'local:tela-minimax-h3');
  assert.equal(models.catalog(db).filter(m=>m.local).map(m=>m.key).join(','),'local:tela-minimax-h3,local:minimax-h3');
  models.select(db,{scope:'shots',shot_ids:[2],key:models.LOCAL_COMFY.key});
  assert.equal(hybrid.prepare(db,{storyboard_id:2}).selection.provider,'local_comfyui');
  models.select(db,{scope:'shots',shot_ids:[3],key:cloud.key});
  assert.equal(hybrid.prepare(db,{storyboard_id:3}).selection.key,cloud.key);
});
test('cloud requires explicit quote confirmation; consumed quotes cannot be replayed',async t=>{
  const {db,cloud}=fixture(t);const body={storyboard_id:1,resolution:'720p'};
  models.select(db,{scope:'shots',shot_ids:[1],key:cloud.key});
  await assert.rejects(hybrid.prepareSubmission(db,body),/确认/);
  const quote=hybrid.quote(db,{requests:[body]});
  assert.equal(quote.incomplete,true);
  await assert.rejects(hybrid.prepareSubmission(db,{...body,quote_token:quote.token}),/确认/);
  const result=await hybrid.prepareSubmission(db,{...body,quote_token:quote.token,cloud_confirmed:true});assert.equal(result.body.config_id,1);
  await assert.rejects(hybrid.prepareSubmission(db,{...body,quote_token:quote.token,cloud_confirmed:true}),/已提交/);
});
test('quotes are invalidated by duration, resolution, selection or price changes',async t=>{
  const {db,cloud}=fixture(t);const body={storyboard_id:1,resolution:'720p'};
  models.select(db,{scope:'shots',shot_ids:[1],key:cloud.key});
  const q=hybrid.quote(db,{requests:[body]});
  await assert.rejects(hybrid.prepareSubmission(db,{...body,resolution:'1080p',quote_token:q.token,cloud_confirmed:true}),/变化/);
  costs.saveSettings(db,{retry_multiplier:1.5});
  await assert.rejects(hybrid.prepareSubmission(db,{...body,quote_token:q.token,cloud_confirmed:true}),/失效/);
});
test('hybrid forecast separates fixed allocation, variable API and retry budget',t=>{
  const {db,cloud}=fixture(t);
  models.select(db,{scope:'shots',shot_ids:[1,2],key:models.LOCAL.key});
  models.select(db,{scope:'shots',shot_ids:[3],key:cloud.key});
  costs.savePrices(db,[{provider:cloud.provider,model:cloud.model,price:0.6,billing_type:'per_second',currency:'CNY',resolution:'*',effective_date:'2026-01-01'}]);
  costs.saveSettings(db,{retry_multiplier:1.5,expected_episodes_per_month:20,subscriptions:[{name:'Agent',monthly_fee:500,enabled:true,included_quota:null,overage_price:null}]});
  const r=hybrid.forecast(db,{episode_id:1}).report;
  assert.equal(r.totals.CNY.variable_api,3);assert.equal(r.totals.CNY.subscription_allocation,25);
  assert.equal(r.totals.CNY.base_total,28);assert.equal(r.totals.CNY.risk_adjusted_budget,29.5);
  assert.match(r.warnings[0],/不能视为无限/);
  assert.equal(hybrid.forecast(db,{episode_id:1,episodes:30}).report.totals.CNY.base_total,840);
});
test('local time uses measured generation speed per provider; electricity remains unknown without history',t=>{
  const {db}=fixture(t);
  const s=costs.saveSettings(db,{electricity:{enabled:true,power_w:300,price_per_kwh:1}});
  assert.equal(costs.estimateShot(db,models.LOCAL,5,null,s).electricity_cost,null);
  db.prepare("INSERT INTO video_generations(provider,model,status,output_duration,elapsed_seconds,generation_elapsed_seconds) VALUES('local_comfyui','minimax-h3','completed',5,900,900)").run();
  assert.equal(costs.estimateShot(db,models.LOCAL_TELA,5,null,s).estimated_compute_seconds,null);
  db.prepare("INSERT INTO video_generations(provider,model,status,output_duration,elapsed_seconds,generation_elapsed_seconds) VALUES('local_tela','tela-minimax-h3','completed',5,500,420)").run();
  const r=costs.estimateShot(db,models.LOCAL_TELA,5,null,s);
  assert.equal(r.api_cost,0);assert.equal(r.estimated_compute_seconds,420);assert.ok(Math.abs(r.electricity_cost-0.035)<1e-9);
  assert.equal(costs.estimateShot(db,models.LOCAL_COMFY,5,null,s).estimated_compute_seconds,900);
});
test('unknown prices remain null; actual bill is never fabricated from estimate',t=>{
  const {db,cloud}=fixture(t);assert.equal(costs.estimateShot(db,cloud,5,'720p').api_cost,null);
  const id=Number(db.prepare("INSERT INTO video_generations(provider,status,started_at,estimated_cost) VALUES('kling','completed',?,12)").run(new Date().toISOString()).lastInsertRowid);
  costs.finishRecord(db,id);const r=db.prepare('SELECT * FROM video_generations WHERE id=?').get(id);
  assert.equal(r.calculated_cost,12);assert.equal(r.actual_cost,null);
});
test('DeepSeek adapter selects a pinned config and caches output',async t=>{
  const {db}=fixture(t);let calls=0;
  t.mock.method(require('../src/services/aiClient'),'generateText',async(db,log,type,prompt,system,options)=>{
    calls++;assert.equal(options.config_id,3);assert.match(system,/Do not rewrite the story/);return validPrompt();
  });
  const a=await hybrid.optimize(db,log,1);assert.equal(a.cached,false);
  assert.equal((await hybrid.optimize(db,log,1)).cached,true);assert.equal(calls,1);
  hybrid.editPrompt(db,1,{optimized_prompt:validPrompt().replace('letter.','envelope.')});
  db.prepare("UPDATE storyboards SET action='Sit down' WHERE id=1").run();
  const edited=await hybrid.optimize(db,log,1);assert.equal(edited.shot.user_edited,1);assert.equal(calls,1);assert.equal(edited.stale,true);
});
test('concurrent manual edit is protected while DeepSeek is running',async t=>{
  const {db}=fixture(t);
  t.mock.method(require('../src/services/aiClient'),'generateText',async()=>{hybrid.editPrompt(db,1,{optimized_prompt:validPrompt()});return validPrompt();});
  await assert.rejects(hybrid.optimize(db,log,1,{force:true}),/手工 Prompt 已变化/);
  assert.equal(db.prepare('SELECT user_edited FROM storyboards WHERE id=1').get().user_edited,1);
});
test('H3 mapping preserves turbo sampling and frame math; rejects unsupported inputs',()=>{
  const {workflow,mapping}=comfy.loadTemplate();const bound=comfy.bindWorkflow({prompt:validPrompt(),image:'shot.png',duration:5,seed:42});
  assert.equal(bound.workflow[mapping.fields.prompt.node].inputs.prompt,validPrompt());
  assert.equal(bound.workflow[mapping.fields.seed.node].inputs.noise_seed,42);
  assert.deepEqual(bound.workflow['105_9'],workflow['105_9']);assert.deepEqual(bound.workflow['105_107'],workflow['105_107']);
  assert.equal(bound.workflow['105_104'].inputs.first_frame[0],'119');
  assert.throws(()=>comfy.bindWorkflow({duration:5,last_frame:'a.png'}),/未连接/);
  assert.throws(()=>comfy.bindWorkflow({duration:5,fps:30}),/24 FPS/);
});
test('default H3 turbo reaches both keyframe modes through one acceleration LoRA and four Euler steps',()=>{
  for(const last_frame of [undefined,'last.png']) {
    const {workflow:w,mapping}=comfy.bindWorkflow({prompt:validPrompt(),image:'first.png',last_frame,duration:5,seed:42});
    assert.equal(mapping.version,2);assert.equal(mapping.mode,last_frame ? 'FL2VA' : 'I2VA');
    const loras=Object.entries(w).filter(([,n])=>n.class_type==='LoraLoaderModelOnly');
    assert.equal(loras.length,1);
    const [id,lora]=loras[0];
    assert.equal(lora.inputs.lora_name,'minimax_h3_fl2v_lightx2v_turbo_4step_v0.1_comfy_resized_avg_rank_21_bf16.safetensors');
    assert.equal(lora.inputs.strength_model,1);assert.deepEqual(lora.inputs.model,['105_6',0]);
    const shifted=w[w['105_16'].inputs.model[0]];
    assert.equal(shifted.class_type,'MiniMaxH3SigmaShift');
    assert.deepEqual(shifted.inputs,{model:[id,0],shift_video:12,shift_audio:3});
    assert.deepEqual(w['105_9'].inputs.model,w['105_16'].inputs.model);
    const sampler=w['105_14'];
    assert.equal(w[sampler.inputs.sampler[0]].inputs.sampler_name,'euler');
    const schedule=w[sampler.inputs.sigmas[0]].inputs;
    assert.equal(schedule.steps,4);assert.equal(schedule.scheduler,'simple');assert.equal(schedule.denoise,1);
    assert.equal(w['105_91'].inputs.fps,24);
    assert.deepEqual(w['105_91'].inputs.audio,['105_23',0]);
    assert.deepEqual(w['105_104'].inputs.first_frame,['119',0]);
    assert.deepEqual(w['105_104'].inputs.last_frame,last_frame ? ['last_frame_resized',0] : undefined);
  }
});
test('connection validation permits runtime image uploads but still rejects missing models',async t=>{
  const {workflow}=comfy.loadTemplate();
  const info={};
  for(const node of Object.values(workflow)) info[node.class_type]={input:{required:{},optional:{}}};
  info.LoadImage.input.required.image=[['existing.png'],{image_upload:true}];
  const loader=Object.values(workflow).find(node=>node.class_type==='UNETLoader');
  info.UNETLoader.input.required.unet_name=[[loader.inputs.unet_name],{}];
  const lora=Object.values(workflow).find(node=>node.class_type==='LoraLoaderModelOnly');
  info.LoraLoaderModelOnly.input.required.lora_name=[[lora.inputs.lora_name],{}];
  const server=http.createServer((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(info));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}`;
  assert.equal(await comfy.validateNodes(base),true);
  info.UNETLoader.input.required.unet_name=[['missing-model.safetensors'],{}];
  await assert.rejects(comfy.validateNodes(base),/当前模型或 LoRA 不可用/);
  info.UNETLoader.input.required.unet_name=[[loader.inputs.unet_name],{}];
  info.LoraLoaderModelOnly.input.required.lora_name=[['other-lora.safetensors'],{}];
  await assert.rejects(comfy.validateNodes(base),/当前模型或 LoRA 不可用/);
  info.LoraLoaderModelOnly.input.required.lora_name=[[lora.inputs.lora_name],{}];
  delete info.MiniMaxH3SigmaShift;
  await assert.rejects(comfy.validateNodes(base),/缺少现有 Workflow 节点.*MiniMaxH3SigmaShift/);
});
test('ComfyUI submit, queue, history, MP4 retrieval and cancellation use local protocol',async t=>{
  let submitted=null,deleted=null;
  const server=http.createServer(async(req,res)=>{
    let body='';for await(const b of req)body+=b;
    res.setHeader('content-type','application/json');
    if(req.url==='/prompt'){submitted=JSON.parse(body);res.end(JSON.stringify({prompt_id:'job',node_errors:{}}));}
    else if(req.url==='/history/job')res.end(JSON.stringify({job:{outputs:{92:{images:[{filename:'video.mp4',type:'output'}]}},status:{completed:true,status_str:'success'}}}));
    else if(req.url==='/queue' && req.method==='POST'){deleted=JSON.parse(body);res.end('{}');}
    else if(req.url==='/queue')res.end(JSON.stringify({queue_pending:[[1,'job']],queue_running:[]}));
    else if(req.url.startsWith('/view')){res.setHeader('content-type','video/mp4');res.end(Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisom00000000')]));}
    else {res.statusCode=404;res.end('{}');}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`;
  await comfy.request(base,'/prompt',{prompt:comfy.loadTemplate().workflow});assert.ok(submitted.prompt);
  const result=await comfy.waitForOutput(base,'job',comfy.loadTemplate().mapping,{poll_interval_ms:1});assert.equal(result.output.filename,'video.mp4');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lmd-h3-test-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  await comfy.download(base,result.output,path.join(root,'video.mp4'));assert.ok(fs.statSync(path.join(root,'video.mp4')).size>16);
  await comfy.cancel(base,'job');assert.deepEqual(deleted,{delete:['job']});
  assert.throws(()=>comfy.localImage('../secret.png',root),/不在 Media Library/);
});
test('local failure does not call any paid cloud provider',async t=>{
  const {db}=fixture(t);let cloud=0;
  t.mock.method(comfy,'connection',async()=>{throw new Error('ComfyUI Offline');});
  t.mock.method(require('../src/services/videoClient'),'callVideoApi',async()=>{cloud++;throw Error('Unexpected paid call');});
  const id=Number(db.prepare("INSERT INTO video_generations(provider,storyboard_id,drama_id,model,duration,status,started_at) VALUES('local_comfyui',1,1,'minimax-h3',5,'processing',?)").run(new Date().toISOString()).lastInsertRowid);
  await require('../src/services/videoService').processVideoGeneration(db,log,id);
  assert.equal(cloud,0);assert.equal(db.prepare('SELECT status,error_msg FROM video_generations WHERE id=?').get(id).status,'failed');
});
test('price schedules, monthly allocation and local compute hourly rates are honored',t=>{
  const {db,cloud}=fixture(t);
  costs.savePrices(db,[{provider:cloud.provider,model:cloud.model,billing_type:'monthly_subscription',price:500,currency:'CNY',resolution:'*',effective_date:'2026-01-01'},
    {provider:cloud.provider,model:cloud.model,billing_type:'per_second',price:99,currency:'CNY',resolution:'720p',effective_date:'2099-01-01'},
    {provider:models.LOCAL.provider,model:models.LOCAL.model,billing_type:'local_compute',price:3,currency:'CNY',resolution:'*',effective_date:'2026-01-01'}]);
  models.select(db,{scope:'shots',shot_ids:[1],key:cloud.key});
  const r=hybrid.forecast(db,{requests:[{storyboard_id:1,resolution:'720p'}]}).report;
  assert.equal(r.totals.CNY.variable_api,0);assert.equal(r.totals.CNY.subscription_allocation,25);
  db.prepare("INSERT INTO video_generations(provider,status,generation_elapsed_seconds,output_duration) VALUES('local_tela','completed',3600,5)").run();
  assert.equal(costs.estimateShot(db,models.LOCAL,5,null).local_compute_cost,3);
});
test('mixed generation dispatches to pinned cloud configs and local provider independently',async t=>{
  const {db,cloud}=fixture(t);const calls=[];
  models.select(db,{scope:'shots',shot_ids:[1],key:models.LOCAL_COMFY.key});
  models.select(db,{scope:'shots',shot_ids:[2],key:cloud.key});
  models.select(db,{scope:'shots',shot_ids:[3],key:models.catalog(db).find(m=>m.model==='kling-v1').key});
  t.mock.method(comfy,'connection',async()=>({online:true}));
  t.mock.method(hybrid,'runLocal',async(db,log,id)=>{calls.push('local');db.prepare("UPDATE video_generations SET status='failed' WHERE id=?").run(id);});
  t.mock.method(require('../src/services/videoClient'),'callVideoApi',async(db,log,options)=>{calls.push(options.config_id);return {error:'Mock cloud failure'};});
  const bodies=[1,2,3].map(storyboard_id=>({storyboard_id,drama_id:1,prompt:'Director prompt'}));
  const q=hybrid.quote(db,{requests:bodies});
  for (const body of bodies) {
    const p=await hybrid.prepareSubmission(db,{...body,quote_token:q.token,cloud_confirmed:true});
    const id=Number(db.prepare("INSERT INTO video_generations(storyboard_id,drama_id,provider,model,duration,prompt,status) VALUES(?,1,?,?,5,?,'processing')")
      .run(body.storyboard_id,p.body.provider,p.body.model,p.body.prompt).lastInsertRowid);
    hybrid.recordSubmission(db,id,p.prepared,p.body);
    await require('../src/services/videoService').processVideoGeneration(db,log,id);
  }
  assert.deepEqual(calls,['local',1,2]);
  assert.deepEqual(db.prepare('SELECT provider FROM video_generations ORDER BY id').all().map(r=>r.provider),['local_comfyui','volces','kling']);
});
test('cloud confirmation guard runs before any generation or task is inserted',async t=>{
  const {db,cloud}=fixture(t);let result,status;
  models.select(db,{scope:'shots',shot_ids:[1],key:cloud.key});
  const res={status(n){status=n;return this;},json(v){result=v;}};
  await require('../src/routes/videos')(db,log).create({body:{storyboard_id:1,drama_id:1}},res);
  assert.equal(status,409);assert.equal(result.success,false);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM video_generations').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM async_tasks').get().n,0);
});
test('tela frames, size resolution, buildArgs and empty LoRA persistence behave safely',t=>{
  const {db}=fixture(t);
  assert.equal(tela.h3Frames(4),107);
  assert.equal(tela.h3Frames(5),124);
  assert.equal(tela.h3Frames(10),243);
  assert.equal(tela.h3Frames(15),362);
  assert.deepEqual(tela.resolveSize(1024,1024),{width:1024,height:1024});
  assert.deepEqual(tela.resolveSize(1920,1080),{width:1344,height:768});
  assert.deepEqual(tela.resolveSize(1080,1920),{width:768,height:1344});
  assert.throws(()=>tela.resolveSize(1024,1024,1000,1000),/32 倍数/);

  const defaults=costs.settings(db).tela;
  const i2va=tela.buildArgs({duration:5,first_frame:'a.png',prompt_file:'p.txt',output_file:'o.mp4',width:1024,height:1024,seed:7},defaults);
  assert.ok(i2va.includes(tela.DEFAULT_TELA_LORA+':1:branch'));
  assert.equal(i2va.includes('--last-frame'),false);
  const fl2va=tela.buildArgs({duration:4,first_frame:'a.png',last_frame:'b.png',prompt_file:'p.txt',output_file:'o.mp4',width:768,height:1344,seed:9,loras:[{name:'l1.safetensors',strength:0.8,mode:'fold',enabled:true},{name:'l2.safetensors',strength:0.5,mode:'auto',enabled:true},{name:'off.safetensors',strength:1,mode:'branch',enabled:false}]},defaults);
  assert.ok(fl2va.includes('--last-frame') && fl2va.includes('b.png'));
  assert.ok(fl2va.includes('l1.safetensors:0.8:fold'));
  assert.ok(fl2va.includes('l2.safetensors:0.5'));
  assert.equal(fl2va.some(a=>a.includes('off.safetensors')),false);
  const noLora=tela.buildArgs({duration:5,first_frame:'a.png',prompt_file:'p.txt',output_file:'o.mp4',width:1024,height:1024,seed:7,loras:[]},defaults);
  const loraIdx=noLora.indexOf('--lora');
  assert.equal(noLora[loraIdx+1],'none');

  costs.saveSettings(db,{tela:{...defaults,steps:20,loras:[]}});
  assert.deepEqual(costs.settings(db).tela.loras,[]);
  costs.saveSettings(db,{retry_multiplier:1.5});
  assert.deepEqual(costs.settings(db).tela.loras,[]);
  assert.equal(costs.settings(db).tela.steps,20);
});
test('freeComfyUiMemory unloads VRAM when queue is empty and skips when offline',async t=>{
  let freed=false;
  const server=http.createServer((req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/queue') return res.end(JSON.stringify({queue_running:[],queue_pending:[]}));
    if(req.url==='/free' && req.method==='POST'){freed=true;return res.end('{}');}
    res.statusCode=404;res.end('{}');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const r=await tela.freeComfyUiMemory(`http://127.0.0.1:${server.address().port}`);
  assert.equal(r.freed,true);assert.equal(freed,true);
  const offline=await tela.freeComfyUiMemory('http://127.0.0.1:1');
  assert.equal(offline.skipped,true);assert.equal(offline.reason,'offline');
});
test('runLocalTela saves completed MP4 with zero API cost and supports cancel',async t=>{
  const {db}=fixture(t);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lmd-tela-test-'));
  const sharp=require('sharp');
  const config=require('../src/config');
  t.mock.method(config,'loadConfig',()=>({storage:{local_path:root}}));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const first=path.join(root,'first.png');
  await sharp({create:{width:256,height:256,channels:3,background:'#334455'}}).png().toFile(first);
  t.mock.method(require('../src/services/aiClient'),'generateText',async()=>validPrompt());
  t.mock.method(tela,'freeComfyUiMemory',async()=>({freed:true}));
  t.mock.method(tela,'render',async(input)=>{
    fs.mkdirSync(path.dirname(input.output_file),{recursive:true});
    fs.writeFileSync(input.output_file,Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisom00000000')]));
    return {destination:input.output_file,generation_elapsed_seconds:12.5};
  });
  t.mock.method(comfy,'probeDuration',()=>5.17);
  const id=Number(db.prepare("INSERT INTO video_generations(storyboard_id,drama_id,episode_id,provider,model,duration,first_frame_url,prompt,status,started_at,estimated_cost) VALUES(1,1,1,'local_tela','tela-minimax-h3',5,'/static/first.png','prompt','processing',?,0)")
    .run(new Date().toISOString()).lastInsertRowid);
  await hybrid.runLocalTela(db,log,id);
  const row=db.prepare('SELECT * FROM video_generations WHERE id=?').get(id);
  assert.equal(row.status,'completed',row.error_msg);
  assert.equal(row.actual_cost,0);
  assert.equal(row.output_duration,5.17);
  assert.equal(row.generation_elapsed_seconds,12.5);
  assert.match(row.video_url,/\/videos\/tela_\d+\.mp4$/);
  assert.equal(db.prepare('SELECT video_url FROM storyboards WHERE id=1').get().video_url,row.video_url);

  let cancelKilled=false;
  t.mock.method(tela,'cancelProcess',()=>{cancelKilled=true;return true;});
  const id2=Number(db.prepare("INSERT INTO video_generations(storyboard_id,drama_id,episode_id,provider,model,duration,status,started_at,estimated_cost) VALUES(1,1,1,'local_tela','tela-minimax-h3',5,'processing',?,0)")
    .run(new Date().toISOString()).lastInsertRowid);
  await hybrid.cancel(db,id2);
  assert.equal(cancelKilled,true);
  assert.equal(db.prepare('SELECT status FROM video_generations WHERE id=?').get(id2).status,'cancelled');
});
test('FFmpeg compose resolves H3 clip URL while preserving storyboard reference image path',async t=>{
  const {db}=fixture(t);let mergeRequest;
  db.prepare("UPDATE storyboards SET video_url='/static/projects/h3.mp4',local_path='projects/reference.png',updated_at='2026-09-30T00:00:00Z' WHERE id=1").run();
  db.prepare('UPDATE storyboards SET deleted_at=? WHERE id IN(2,3)').run(new Date().toISOString());
  const service=require('../src/services/videoMergeService');
  t.mock.method(service,'create',(db,log,body)=>{mergeRequest=body;return {id:99,task_id:'mock'};});
  t.mock.method(service,'processVideoMerge',async()=>{});
  require('../src/services/dramaService').finalizeEpisode(db,log,1,'http://127.0.0.1:5679/static');
  await new Promise(setImmediate);
  assert.equal(mergeRequest.scenes[0].video_url,'http://127.0.0.1:5679/static/projects/h3.mp4');
  assert.equal(db.prepare('SELECT local_path FROM storyboards WHERE id=1').get().local_path,'projects/reference.png');
});
