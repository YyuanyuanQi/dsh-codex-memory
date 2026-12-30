import * as fs from 'node:fs'
import {join} from 'node:path'
import {addAbortSignal} from 'node:stream'
import z from '@deepseek-ai/schemastery'
import * as runtime from '@deepseek-ai/dsh-llm'
import {releasedV4SessionFormatCodec as codec} from '@deepseek-ai/dsh-session-format-v3-to-v4'
import {parseSessionFormatLogFilename as parseFilename} from '@deepseek-ai/dsh-session-format'
import {DEFAULTS,MEMORY_LIMITS,normalizeOptions,configOrigins,stageRoute} from './config.js'
import {createMemoryPipeline} from './pipeline.js'
import {buildReadPathInstructions} from './prompts.js'
import {truncateTokens} from './model.js'
import {extractionChunks} from './rollout-input.js'
import {dshHome} from './sessions.js'
import {memoryError,strictFields} from './memory-backend.js'

export const name='dsh-codex-memory'
export const inject=['tools','agents','sessions','sessionQuery','sessionPersistence','llm','systemPrompt']
// Optional volatile scalars preserve the difference between absent and persisted values.
export const Config=z.object(Object.fromEntries(Object.entries(DEFAULTS).map(([key,value])=>[key,(typeof value==='boolean'?z.boolean():typeof value==='number'?z.number():z.string()).volatile()])))
const codeOf=error=>typeof error?.code==='string'&&/^[A-Za-z0-9_]{1,80}$/.test(error.code)?error.code:'INTERNAL_ERROR'
const output={schema:{},render:value=>typeof value==='string'?value:JSON.stringify(value)}
const object=(properties,required)=>({type:'object',properties,required,additionalProperties:false})

export function apply(ctx,config={}){
 const raw=()=>Object.fromEntries(Object.entries(config).map(([key,value])=>[key,value&&typeof value.get==='function'?value.get():value]).filter(([,value])=>value!==undefined))
 const options=()=>normalizeOptions(raw()),home=dshHome(),logger=ctx.logger
 const report=(level,event,detail={})=>{
  const {error,...facts}=detail,causes=[];let cause=error
  for(let n=0;cause&&n<6;n++,cause=cause.cause)causes.push({name:cause.name,code:codeOf(cause)})
  const safe={...facts,...error?{causes}:{}}
  logger[level](`memory: ${event}`,safe)
  if(options().diagnostics)try{fs.appendFileSync(join(home,'memory_diagnostics.log'),JSON.stringify({time:new Date().toISOString(),event,...safe})+'\n')}
  catch(writeError){logger.warn('memory: diagnostic write failed',{code:codeOf(writeError)})}
 }
 const pipeline=createMemoryPipeline(ctx,{home,readOptions:options,runtime,codec,parseFilename,report})
 const safely=(event,fn)=>(...args)=>{try{return fn(...args)}catch(error){report('warn',event,{error})}}
 // Subscribe before inventory: newly published sessions retain their creation policy.
 ctx.on('agent/created',safely('source initialization failed',value=>pipeline.handleCreated(value)),{global:true})
 ctx.on('session/event',safely('session observation failed',(session,event)=>pipeline.handleEvent(session,event)),{global:true})
 ctx.effect(()=>()=>pipeline.stop(),'memory: cancel and drain jobs')
 void pipeline.bootstrap()

 ctx.systemPrompt.section({name:'memory:read-path',order:60,interpolate:false,text:()=>{
  if(!options().useMemories||pipeline.store.control().reset_pending)return ''
  try{
   const summary=pipeline.backend.read({path:'memory_summary.md'}).content
   const text=buildReadPathInstructions({basePath:pipeline.memoryRoot,memorySummary:truncateTokens(summary,2500)})
   // The host accepts a single system string; reassembly preserves every byte.
   return text?extractionChunks(text).join(''):''
  }catch(error){if(error.code!=='NotFound'&&error.code!=='ENOENT')report('warn','memory read failed',{error});return ''}
 }})
 const readPathSearch={oneOf:[
  object({queries:{type:'array',items:{type:'string'}},path:{type:'string'},match_mode:{oneOf:[
   object({type:{type:'string',enum:['any']}},['type']),
   object({type:{type:'string',enum:['all_on_same_line']}},['type']),
   object({type:{type:'string',enum:['all_within_lines']},line_count:{type:'integer'}},['type','line_count']),
  ]},context_lines:{type:'integer'},cursor:{type:'string'},max_results:{type:'integer'},case_sensitive:{type:'boolean'},normalized:{type:'boolean'}},['queries']),
  object({query:{type:'string'},max_results:{type:'integer'}},['query']),
 ]}
 const tools=[
  {name:'memory_list',description:'List memory workspace entries.',parameters:object({path:{type:'string'},cursor:{type:'string'},max_results:{type:'integer'}},[]),execute:args=>pipeline.backend.list(args)},
  {name:'memory_read',description:'Read memory workspace text.',parameters:object({path:{type:'string'},line_offset:{type:'integer'},max_lines:{type:'integer'}},['path']),execute:args=>pipeline.backend.read(args)},
  {name:'memory_search',description:'Search memory workspace text.',parameters:readPathSearch,execute:args=>pipeline.backend.search(args)},
  {name:'memory_add_ad_hoc_note',description:'Record an explicit remember, forget, or correction request. Never infer permission.',parameters:object({filename:{type:'string'},note:{type:'string'}},['filename','note']),execute:args=>pipeline.backend.addAdHocNote(args)},
  {name:'memory_note',description:'Record an explicit user memory request; applied at consolidation.',parameters:object({note:{type:'string'}},['note']),execute:args=>pipeline.backend.note(args)},
 ]
 let registered=[]
 function synchronizeTools(){
  const next=options().useMemories&&options().dedicatedTools
  if(next===Boolean(registered.length))return
  for(const dispose of registered)dispose()
  registered=[]
  if(!next)return
  try{
   for(const tool of tools)registered.push(ctx.tools.register({...tool,output,execute:args=>{
    if(!options().useMemories||!options().dedicatedTools||pipeline.store.control().reset_pending)throw memoryError('memory_disabled','memory tools are disabled')
    try{return tool.execute(args)}catch(error){report('warn','memory tool failed',{error,tool:tool.name});throw error}
   }}))
  }catch(error){for(const dispose of registered)dispose();registered=[];throw error}
 }
 synchronizeTools()
 ctx.on('loader/volatile-update',synchronizeTools)
 ctx.effect(()=>()=>{for(const dispose of registered)dispose();registered=[]},'memory: unregister public tools')

 // dsh-go native surface: status panel and the three main toggles. The bridge
 // only loads this branch when its `dshGo` service exists.
 ctx.inject(['dshGo'],scoped=>{
  async function saveNativeOption(key,value){
   const entry=ctx.fiber?.entry,editor=ctx.get('configEditor')
   if(!entry||!editor)throw memoryError('NO_CONFIG_EDITOR','configuration is not editable here')
   const next=await validateSettings({...raw(),[key]:value})
   await editor.edit(entry,()=>({...next,memoryConfigVersion:2}))
   synchronizeTools()
  }
  const isEnglish=caps=>String(caps?.locale??'zh').toLowerCase().startsWith('en')
  const localized=(caps,zh,en)=>isEnglish(caps)?en:zh
  scoped.dshGo.settings({
   data(scope,emit){
    const send=()=>{const opts=options();emit({
     memory_generate:{checked:opts.generateMemories},
     memory_use:{checked:opts.useMemories},
     memory_tools:{checked:opts.dedicatedTools},
     stage2_effort:{value:opts.stage2ReasoningEffort},
    })}
    send()
    const dispose=scoped.on('loader/volatile-update',send)
    return ()=>{if(typeof dispose==='function')dispose()}
   },
  })
  for(const [id,key] of [['memory_generate','generateMemories'],['memory_use','useMemories'],['memory_tools','dedicatedTools']]){
   scoped.dshGo.on(id,async(scope,event)=>{
    const value=typeof event?.value==='boolean'?event.value:!options()[key]
    try{
     await saveNativeOption(key,value)
     try{scoped.dshGo.refresh('settings.items')}catch{}
     return {toast:localized(event?.locale,value?'已开启':'已关闭',value?'Enabled':'Disabled')}
    }catch(error){return {toast:localized(event?.locale,'保存失败','Save failed')}}
   })
  }
  scoped.dshGo.on('stage2_effort',async(scope,event)=>{
   const value=typeof event?.value==='string'?event.value:options().stage2ReasoningEffort
   try{
    await saveNativeOption('stage2ReasoningEffort',value)
    try{scoped.dshGo.refresh('settings.items')}catch{}
    return {toast:localized(event?.locale,'整合强度已保存','Stage 2 effort saved')}
   }catch(error){return {toast:localized(event?.locale,'当前模型不支持这个强度','Unsupported by this model')}}
  })
  scoped.dshGo.panel('status',{
   view(scope,caps){
    const en=isEnglish(caps)
    return {type:'stack',children:[
     {type:'keyValue',items:[
      [en?'Summary':'摘要',{$:'data.summary'}],
      [en?'Sources':'来源会话',{$:'data.sources'}],
      [en?'Enabled':'已启用',{$:'data.enabled'}],
      [en?'Extracted':'抽取记录',{$:'data.stage1'}],
      [en?'Running / failed':'运行 / 失败',{$:'data.jobs'}],
     ]},
     {type:'text',text:{$:'data.detail'},tone:'muted'},
     {type:'actions',items:[{label:en?'Refresh':'刷新',action:'refresh'}]},
    ]}
   },
   data(scope,emit,caps){
    const send=()=>{
     try{
      const s=pipeline.status(),opts=options(),en=isEnglish(caps)
      emit({
       summary:s.summary_valid?(en?'Valid':'有效'):(en?'Missing or invalid':'缺失或无效'),
       sources:String(s.sources.total),
       enabled:String(s.sources.enabled),
       stage1:String(s.stage1_count),
       jobs:`${s.running} / ${s.failed_jobs}`,
       detail:en
        ?`Generate ${opts.generateMemories?'on':'off'} · Read ${opts.useMemories?'on':'off'} · Tools ${opts.dedicatedTools?'on':'off'}`
        :`生成 ${opts.generateMemories?'开':'关'} · 读取 ${opts.useMemories?'开':'关'} · 工具 ${opts.dedicatedTools?'开':'关'}`,
      })
     }catch{emit({summary:'—',sources:'—',enabled:'—',stage1:'—',jobs:'—',detail:'—'})}
    }
    send()
    const timer=setInterval(send,5000);timer.unref?.()
    return ()=>clearInterval(timer)
   },
   actions:{refresh:()=>({refresh:true})},
  })
 })

 async function validateSettings(values,signal){
  if(!values||typeof values!=='object'||Array.isArray(values))throw memoryError('INVALID_CONFIG','values object required')
  const validated=normalizeOptions(values,{strict:true})
  for(const stage of [1,2]){
   try{stageRoute(validated,stage,{})}catch(error){if(error.code==='NO_TRIGGER_ROUTE')continue;throw error}
   await pipeline.driver.prepare(stage,validated,{},signal);signal.throwIfAborted()
  }
  return validated
 }
 ctx.inject(['webServer'],scoped=>scoped.effect(()=>scoped.webServer.register({kind:'prefix',path:'/dsh-codex-memory',handler:async(req,res)=>{
  const send=(status,value)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(value))}
  try{return await pipeline.control(async signal=>{
   signal.throwIfAborted();addAbortSignal(signal,req)
   const base=`http://${req.headers.host??'localhost'}`,url=new URL(req.url??'/',base),path=url.pathname.slice('/dsh-codex-memory'.length)
   if(req.headers.origin&&req.headers.origin!==new URL(base).origin)return send(403,{ok:false,error:'ORIGIN_MISMATCH'})
   if(!['GET','POST'].includes(req.method))return send(405,{ok:false,error:'METHOD_NOT_ALLOWED'})
   let body
   if(req.method==='POST'){
    if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''))return send(415,{ok:false,error:'JSON_REQUIRED'})
    const chunks=[];let size=0
    try{for await(const chunk of req.iterator({destroyOnReturn:false})){size+=chunk.length;if(size>1024*1024)throw memoryError('BODY_TOO_LARGE','request body exceeds limit');chunks.push(chunk)}}finally{if(!req.complete)req.resume()}
    try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch(cause){throw memoryError('INVALID_JSON','invalid JSON',cause)}
    if(!body||typeof body!=='object'||Array.isArray(body))throw memoryError('INVALID_JSON','object required')
   }
   signal.throwIfAborted()
   if(path==='/config'&&req.method==='GET')return send(200,{ok:true,values:options(),limits:MEMORY_LIMITS,origins:configOrigins(raw()),validation:await pipeline.readiness()})
   if(path==='/config'&&req.method==='POST'){
    strictFields(body,['values']);const next=await validateSettings(body.values,signal)
    const entry=ctx.fiber?.entry,editor=ctx.get('configEditor')
    if(!entry||!editor)return send(409,{ok:false,error:'NO_CONFIG_EDITOR'})
    signal.throwIfAborted();await editor.edit(entry,()=>{signal.throwIfAborted();return {...next,memoryConfigVersion:2}});signal.throwIfAborted();synchronizeTools()
    return send(200,{ok:true,values:options(),limits:MEMORY_LIMITS,origins:configOrigins(raw()),validation:await pipeline.readiness()})
   }
   if(path==='/capabilities'&&req.method==='GET'){
    const provider=url.searchParams.get('provider'),model=url.searchParams.get('model')
    if(!provider||!model)return send(400,{ok:false,error:'ROUTE_REQUIRED'})
    const info=await ctx.llm.resolveModelInfo(provider,model,signal);signal.throwIfAborted()
    return send(200,{ok:true,provider,model,context:info.context??null,reasoning:info.reasoning??null})
   }
   if(path==='/status'&&req.method==='GET')return send(200,{ok:true,...pipeline.status(),root:pipeline.memoryRoot,validation:await pipeline.readiness()})
   if(path==='/threads'&&req.method==='GET'){
    await pipeline.bootstrap();signal.throwIfAborted()
    const offset=Number(url.searchParams.get('cursor')??0)
    if(!Number.isSafeInteger(offset)||offset<0)throw memoryError('InvalidArgument','invalid cursor')
    const all=pipeline.store.listSources(),items=all.slice(offset,offset+200).map(row=>({sessionId:row.session_id,memoryMode:row.memory_mode,modeOrigin:row.mode_origin,presence:row.presence,readStatus:row.read_status,archived:!!row.archived,updatedAtMs:row.source_updated_at_ms}))
    return send(200,{ok:true,items,nextCursor:offset+items.length<all.length?String(offset+items.length):null})
   }
   if(path==='/thread-mode'&&req.method==='POST'){
    strictFields(body,['thread_id','sessionId','mode'])
    if(Object.hasOwn(body,'thread_id')&&Object.hasOwn(body,'sessionId'))throw memoryError('InvalidArgument','ambiguous session identity')
    const id=body.thread_id??body.sessionId
    if(typeof id!=='string'||!['enabled','disabled'].includes(body.mode))throw memoryError('InvalidArgument','invalid session mode')
    if(!pipeline.store.getSource(id))return send(404,{ok:false,error:'UNKNOWN_SESSION'})
    let cursor
    if(body.mode==='enabled'){
     const lease=await ctx.sessionQuery.observeSession(id,{projectionMode:'none',signal})
     try{cursor=lease.cursor}finally{lease[Symbol.dispose]()}
    }
    signal.throwIfAborted();pipeline.store.setSourceMode(id,body.mode,{eventSeq:cursor})
    return send(200,{ok:true})
   }
   if(path==='/reset'&&req.method==='POST'){
    strictFields(body,['confirm']);pipeline.reset(body.confirm);return send(200,{ok:true})
   }
   return send(404,{ok:false,error:'NOT_FOUND'})
  })}catch(error){
   report('warn','control request failed',{error})
   const code=codeOf(error),status=code==='busy'||code==='reset_busy'||code==='reset_pending'?409:code==='BODY_TOO_LARGE'?413:code==='INTERNAL_ERROR'?500:400
   return send(status,{ok:false,error:code})
  }
 }}),'memory: settings and control routes'))
}
