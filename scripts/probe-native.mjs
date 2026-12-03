import assert from 'node:assert/strict';
import {readFile,writeFile,mkdtemp,appendFile,mkdir} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {deflateSync} from 'node:zlib';

const [directory,site,model,output,...options]=process.argv.slice(2);
assert.ok(directory&&['qoder','workbuddy','workbuddy-ai'].includes(site)&&model&&output,
 'Usage: node probe-native.mjs <candidate-dir> <provider> <explicit-model> <output.json>');
const root=resolve(directory);
const at=options.indexOf('--auth-file');
const authFile=at<0?join(homedir(),'.config/magpie/plugin-auth.json'):resolve(options[at+1]);
const auth=JSON.parse(await readFile(authFile,'utf8'))[site];
assert.ok(auth?.type==='oauth'&&auth.uid,'An existing primary signed-in account is required.');
await mkdir(dirname(resolve(output)),{recursive:true,mode:0o700});
const state=await mkdtemp(join(dirname(resolve(output)),'native-reliability-probe-'));
const scope='isolated-reliability-'+randomUUID();
const events=[],proof={provider:site,model,state,scope,clientRequests:0,toolExecutions:0,upstreamHttpRequests:null,
 upstreamHttpRequestsReason:'The provider bridge does not expose every native-internal HTTP attempt.',
 startedAt:new Date().toISOString(),runtime:{node:process.versions.node,bun:process.versions.bun??null,executableSha256:createHash('sha256').update(await readFile(process.execPath)).digest('hex')},
 candidate:JSON.parse(await readFile(join(root,'package.json'),'utf8')).version,
 accountFingerprint:createHash('sha256').update(String(auth.uid)).digest('hex').slice(0,12),requestLog:[]};
proof.queueUpdates=[];
const trace=e=>events.push(Object.fromEntries(Object.entries(e).filter(([k])=>[
 'event','sessionId','nativeSessionId','operationId','attemptId','generation','phase','count','bytes','resumed','newMessages','replayedMessages','historicalMessages','addedMessages',
].includes(k))));
let bridge,authorizeNativeModel;
const {createNativeBridge}=await import(pathToFileURL(join(root,'src/native.mjs')));
const make=()=>site==='qoder'?createNativeBridge({stateDir:state,trace}):createNativeBridge(site,{stateRoot:state,trace});
const headers=new Headers({'content-type':'application/json','x-session-id':scope,
 [site==='qoder'?'x-magpie-qoder-session':'x-magpie-workbuddy-session']:scope});
const tool={type:'function',function:{name:'read_probe_marker',description:'Read a harmless marker from the isolated test executor.',parameters:{type:'object',properties:{},additionalProperties:false}}};
let messages=[{role:'user',content:'Call read_probe_marker exactly once. After receiving its result, repeat that result verbatim.'}];
if(options.includes('--historical-image')){
 const crc=bytes=>{let value=0xffffffff;for(const byte of bytes){value^=byte;for(let i=0;i<8;i++)value=value&1?0xedb88320^(value>>>1):value>>>1;}return (value^0xffffffff)>>>0;};
 const chunk=(name,data)=>{const type=Buffer.from(name),size=Buffer.alloc(4),sum=Buffer.alloc(4);size.writeUInt32BE(data.length);sum.writeUInt32BE(crc(Buffer.concat([type,data])));return Buffer.concat([size,type,data,sum]);};
 const header=Buffer.alloc(13);header.writeUInt32BE(1,0);header.writeUInt32BE(1,4);header[8]=8;header[9]=6;
 const png=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.from([0,0,0,0,255]))),chunk('IEND',Buffer.alloc(0))]);
 messages=[{role:'user',content:[{type:'text',text:'This one-pixel image is prior test context.'},{type:'image_url',image_url:{url:'data:image/png;base64,'+png.toString('base64')}}]},
  {role:'assistant',content:'The image is prior context.'},...messages];
 proof.historicalImageProbe=true;
}
const ask=async()=>{
 proof.clientRequests++;
 const encoded=JSON.stringify({model,messages,tools:[tool],max_tokens:512,stream:true});
 proof.requestLog.push({ordinal:proof.clientRequests,bytes:Buffer.byteLength(encoded),sha256:createHash('sha256').update(encoded).digest('hex')});
 const response=await bridge('http://example.invalid/v1/chat/completions',{
  headers,body:encoded,authorizeNativeModel,signal:AbortSignal.timeout(site==='qoder'?60000:90000)},auth);
 if(!response.ok){const body=await response.json();throw Object.assign(Error(body.error?.message??'Native probe failed'),{code:body.error?.code,status:response.status});}
 assert.ok(response.headers.get('content-type')?.includes('text/event-stream'),'Expected the client streaming contract.');
 let pending='',done=false,text='';const calls=new Map(),decoder=new TextDecoder();
 const line=value=>{
  if(value.startsWith(': qoder-cli queue ')){
   const q=JSON.parse(value.slice(': qoder-cli queue '.length));
   proof.queueUpdates.push(Object.fromEntries(Object.entries(q).filter(([key])=>['status','category','queue_count','queue_wait_elapsed_ms','queue_max_wait_ms','request_id'].includes(key))));
   if(proof.queueUpdates.length>20)proof.queueUpdates.shift();
  }
  if(!value.startsWith('data: '))return;
  const raw=value.slice(6);if(raw==='[DONE]'){done=true;return;}
  const body=JSON.parse(raw);if(body.error)throw Object.assign(Error(body.error.message??'Native stream failed'),{code:body.error.code,status:body.error.status??null});
  const delta=body.choices?.[0]?.delta;if(!delta)return;
  if(typeof delta.content==='string')text+=delta.content;
  for(const c of delta.tool_calls??[]){
   const current=calls.get(c.index)??{id:'',type:'function',function:{name:'',arguments:''}};
   if(c.id)current.id=c.id;
   if(c.function?.name)current.function.name+=c.function.name;
   if(c.function?.arguments)current.function.arguments+=c.function.arguments;
   calls.set(c.index,current);
  }
 };
 for await(const chunk of response.body){pending+=decoder.decode(chunk,{stream:true});const lines=pending.split('\n');pending=lines.pop();for(const value of lines)line(value.trimEnd());}
 pending+=decoder.decode();if(pending.trim())line(pending.trimEnd());
 assert.ok(done,'The stream ended without a completed response.');
 return {role:'assistant',content:text,...calls.size&&{tool_calls:[...calls.values()]}};
};
try{
 if(site==='workbuddy-ai'){
  const {default:factory}=await import(pathToFileURL(join(root,'opencode.mjs')));
  const plugin=await factory({client:{}});
  const models=await plugin.provider.models({id:site,models:{}},{auth});
  assert.ok(models[model]?.free===true&&models[model]?.rate===0,'International model is not currently confirmed free.');
  proof.zeroRateVerified=true;
  proof.authorizedModels=[];
  authorizeNativeModel=async effectiveModel=>{
   const current=await plugin.provider.models({id:site,models:{}},{auth});
   assert.ok(current[effectiveModel]?.free===true&&current[effectiveModel]?.rate===0,'Effective international model is not currently confirmed free.');
   proof.authorizedModels.push(effectiveModel);
  };
 }
 bridge=make();
 const first=await ask();
 assert.equal(first.tool_calls?.length,1);
 const call=first.tool_calls[0];assert.equal(call.function.name,'read_probe_marker');
 const marker='RECOVERY_'+randomUUID().replaceAll('-','');
 await appendFile(join(state,'external-action-log.jsonl'),JSON.stringify({callId:call.id,resultDigest:createHash('sha256').update(marker).digest('hex')})+'\n');
 proof.toolExecutions++;
 messages=[{role:'user',content:'The earlier client history was compacted. Continue using the completed tool result.'},first,{role:'tool',tool_call_id:call.id,content:marker}];
 const second=await ask();assert.ok(second.content?.includes(marker));assert.ok(!second.tool_calls?.length);
 proof.prunedToolRound=true;
 if(bridge.stats)proof.beforeReloadStats=bridge.stats();
 await bridge.close();
 bridge=make();
 messages=[...messages,second,{role:'user',content:'Without calling tools, repeat the unique marker from the preceding result.'}];
 const third=await ask();assert.ok(third.content?.includes(marker));assert.ok(!third.tool_calls?.length);
 proof.reloadContinuation=true;
 if(bridge.stats)proof.afterReloadStats=bridge.stats();
 proof.verdict='VERIFIED';
}catch(error){
 proof.verdict='NOT VERIFIED';
 proof.error={code:error.code??error.name,status:error.status??null,message:String(error.message).replace(/[\w.+-]+@[\w.-]+/g,'[account]').slice(0,400)};
 process.exitCode=1;
}finally{
 await bridge?.close?.();
 proof.finishedAt=new Date().toISOString();proof.trace=events;
 await writeFile(output,JSON.stringify(proof,null,2));
 console.log(JSON.stringify({provider:site,model,verdict:proof.verdict,clientRequests:proof.clientRequests,toolExecutions:proof.toolExecutions,error:proof.error,output}));
 await new Promise(resolve=>process.stdout.write('',resolve));
 process.exit(process.exitCode??0);
}
