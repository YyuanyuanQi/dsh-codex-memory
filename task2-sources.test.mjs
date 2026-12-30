import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import {join,resolve,dirname,basename} from 'node:path'
import {tmpdir} from 'node:os'
import {openMemoryStore} from './db.js'
import {syncSourceCatalog,validateSourceSnapshot} from './sources.js'
const parseFilename=name=>{const m=/^session(?:\.v([1-9][0-9]*))?\.jsonl$/.exec(name);return m?Number(m[1]??0):undefined}
async function fixture(t){
 const root=await fs.mkdtemp(join(tmpdir(),'dsh-memory-sources-'));const logs=join(root,'logs');await fs.mkdir(join(logs,'project','fork'),{recursive:true})
 const db=openMemoryStore(join(root,'state.sqlite'));t.after(async()=>{db.close();assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith('dsh-memory-sources-'));await fs.rm(resolve(root),{recursive:true})})
 const header={id:'fork',version:4,createdAt:1,isSeeded:false,delegationDepth:0,parentSession:'parent',cwd:'/synthetic'}
 const path=join(logs,'project','fork','session.v4.jsonl');await fs.writeFile(path,'synthetic, not decoded by catalog');await fs.utimes(path,100,100)
 let records=[{header,live:false,persisted:true}]
 // Cordis throws when an undeclared service is read as a property, so the fixture only
 // exposes injected services and reaches optional ones through ctx.get.
 const snapshotFor=record=>({header:record.header,revision:'opaque:without-a-timestamp',location:{kind:'jsonl',path:join(logs,'project',record.header.id,'session.v4.jsonl')}})
 const services={sessions:{get(){return undefined}},workspaceRegistry:{archivedSessionIds:new Set(['fork'])},sessionQuery:{listSessions:async()=>records},sessionPersistence:{list:async()=>records.map(snapshotFor),stat:async id=>{const record=records.find(x=>x.header.id===id);return record?snapshotFor(record):undefined}}}
 const injected=new Set(['sessions','sessionQuery','sessionPersistence'])
 const ctx=new Proxy({},{get(_target,property){if(property==='get')return name=>services[name];if(injected.has(property))return services[property];throw new Error(`cannot get property "${String(property)}" without inject`)}})
 return {root,logs,db,header,path,ctx,setRecords:r=>{records=r}}
}
test('catalog preserves fork/archived identity, native mtime and immutable snapshot validation',async t=>{
 const {db,ctx,path}=await fixture(t);const result=await syncSourceCatalog(ctx,db,{parseFilename})
 assert.equal(result.certain,true);const source=db.getSource('fork')
 assert.equal(source.parent_id,'parent');assert.equal(source.archived,1);assert.equal(source.source_updated_at_ms,100000)
 assert.equal(source.snapshot.kind,'v4');assert.equal(await validateSourceSnapshot(ctx,source.snapshot,{parseFilename}),true)
 await fs.appendFile(path,'changed');assert.equal(await validateSourceSnapshot(ctx,source.snapshot,{parseFilename}),false)
})
test('bad/unattributable physical directory prevents false deletion',async t=>{
 const {db,ctx,logs,setRecords}=await fixture(t);await syncSourceCatalog(ctx,db,{parseFilename});setRecords([])
 await fs.mkdir(join(logs,'project','unknown-bad-session'))
 const result=await syncSourceCatalog(ctx,db,{parseFilename});assert.equal(result.certain,false);assert.equal(db.getSource('fork').presence,'present')
 const bad=resolve(logs,'project','unknown-bad-session'),old=resolve(logs,'project','fork')
 assert.equal(dirname(bad),join(logs,'project'));assert.equal(dirname(old),join(logs,'project'))
 await fs.rmdir(bad);await fs.rm(old,{recursive:true})
 assert.equal((await syncSourceCatalog(ctx,db,{parseFilename})).certain,true);assert.equal(db.getSource('fork').presence,'missing')
})
test('newest future generation and duplicate identities never fall back to old v4',async t=>{
 const {db,ctx,logs}=await fixture(t);await fs.writeFile(join(logs,'project','fork','session.v5.jsonl'),'future')
 await syncSourceCatalog(ctx,db,{parseFilename});assert.equal(db.getSource('fork').read_status,'unsupported')
 await fs.mkdir(join(logs,'second-project','fork'),{recursive:true});await fs.writeFile(join(logs,'second-project','fork','session.v4.jsonl'),'duplicate')
 assert.equal((await syncSourceCatalog(ctx,db,{parseFilename})).certain,false);assert.equal(db.getSource('fork').read_status,'conflict')
})
test('worker session directories never make the inventory incomplete',async t=>{
 const {db,ctx,logs}=await fixture(t)
 await fs.mkdir(join(logs,'project','memory-stage1-worker'),{recursive:true})
 await fs.writeFile(join(logs,'project','memory-stage1-worker','session.v4.jsonl'),'worker session')
 assert.equal((await syncSourceCatalog(ctx,db,{parseFilename})).certain,true)
})
