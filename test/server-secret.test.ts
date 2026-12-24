import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.ts';
const origin='https://cloze.ailab-452.workers.dev';
test('server key funds generation without entering configuration or saved-work identity',async()=>{
 const env:any={PUBLIC_ORIGIN:origin,APP_ID:'cloze',CLOZE_MODEL:'@cf/deepseek-ai/deepseek-v4.1-flash-1214',CAIL_GATEWAY_KEY:'server-only-fixture',
  REQUEST_LIMIT:{limit:async()=>({success:true})},
  AI:{run:async()=>{throw new Error('must use gateway');}},
  IDENTITY:{identities:async()=>({ok:true,appJwt:'owner-app',gatewayJwt:'user-inference',workspaceJwt:null})},
  WORK_ACCOUNTS:{fetch:async(r:Request)=>{assert.equal(r.headers.get('x-cail-identity-jwt'),'owner-app');assert.equal(r.headers.get('authorization'),null);return Response.json({saved:true});}},
  GATEWAY:{fetch:async(r:Request)=>{
   assert.equal(r.headers.get('authorization'),'Bearer server-only-fixture');
   const body:any=await r.json();assert.equal(body.model,'deepseek-v4.1-flash-1214');assert.equal(body.chat_template_kwargs.enable_thinking,false);
   assert.ok(r.signal instanceof AbortSignal);
   return Response.json({choices:[{message:{content:'A useful hint.'}}],usage:{completion_tokens:5}});
  }}
 };
 const response=await worker.fetch(new Request(origin+'/api/ai/chat',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({messages:[{role:'user',content:'Help with this sentence.'}]})}),env);
 assert.equal(response.status,200);assert.equal((await response.json() as any).choices[0].message.content,'A useful hint.');
 const config=await worker.fetch(new Request(origin+'/api/config'),env);assert.ok(!(await config.text()).includes(env.CAIL_GATEWAY_KEY));
 const saved=await worker.fetch(new Request(origin+'/api/work/entries',{headers:{cookie:'__Host-cloze-session=valid'}}),env);assert.equal(saved.status,200);
 const denied=await worker.fetch(new Request(origin+'/api/work/entries'),env);assert.equal(denied.status,401);
});

test('a model timeout is reported as 504 and unreadable output as 502, never as a retryable 503',async()=>{
 const base:any={PUBLIC_ORIGIN:origin,APP_ID:'cloze',CLOZE_MODEL:'@cf/deepseek-ai/deepseek-v4.1-flash-1214',CAIL_GATEWAY_KEY:'server-only-fixture',
  REQUEST_LIMIT:{limit:async()=>({success:true})},AI:{run:async()=>{throw new Error('must use gateway');}},
  IDENTITY:{identities:async()=>({ok:false,status:401})}};
 const ask=(GATEWAY:any)=>worker.fetch(new Request(origin+'/api/ai/chat',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({messages:[{role:'user',content:'Help.'}]})}),{...base,GATEWAY});
 const timedOut=await ask({fetch:async()=>{throw Object.assign(new Error('The operation timed out'),{name:'TimeoutError'});}});
 assert.equal(timedOut.status,504);
 const unreachable=await ask({fetch:async()=>{throw new TypeError('connection refused');}});
 assert.equal(unreachable.status,503);
 const unreadable=await ask({fetch:async()=>new Response('<html>bad gateway</html>',{status:200})});
 assert.equal(unreadable.status,502);
 const empty=await ask({fetch:async()=>Response.json({choices:[{message:{content:'  '}}]})});
 assert.equal(empty.status,502);
});

test('the fallback key pays when Workers AI or the gateway is down or refused, or the guest budget is spent',async()=>{
 const seen:string[]=[];
 const base:any={PUBLIC_ORIGIN:origin,APP_ID:'cloze',CLOZE_MODEL:'@cf/deepseek-ai/deepseek-v4.1-flash-1214',CAIL_FALLBACK_KEY:'fallback-fixture',
  REQUEST_LIMIT:{limit:async()=>({success:true})},IDENTITY:{identities:async()=>({ok:false,status:401})},
  GATEWAY:{fetch:async(r:Request)=>{seen.push(r.headers.get('authorization')!);
   if(r.headers.get('authorization')==='Bearer server-only-fixture')return Response.json({error:{code:'quota_exceeded'}},{status:Number(base.primaryStatus)});
   return Response.json({choices:[{message:{content:'Rescued hint.'}}]});}}};
 const ask=(env:any)=>worker.fetch(new Request(origin+'/api/ai/chat',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({messages:[{role:'user',content:'Help.'}]})}),env);
 const healthy=await ask({...base,AI:{run:async()=>({response:'Binding hint.'})}});
 assert.equal((await healthy.json() as any).choices[0].message.content,'Binding hint.');assert.deepEqual(seen,[]);
 const bindingDown=await ask({...base,AI:{run:async()=>{throw new Error('Workers AI unavailable');}}});
 assert.equal((await bindingDown.json() as any).choices[0].message.content,'Rescued hint.');assert.deepEqual(seen,['Bearer fallback-fixture']);
 seen.length=0;base.primaryStatus=503;
 const keyDown=await ask({...base,CAIL_GATEWAY_KEY:'server-only-fixture',AI:{run:async()=>{throw new Error('unused');}}});
 assert.equal(keyDown.status,200);assert.deepEqual(seen,['Bearer server-only-fixture','Bearer fallback-fixture']);
 seen.length=0;base.primaryStatus=429;
 const spent=await ask({...base,CAIL_GATEWAY_KEY:'server-only-fixture',AI:{run:async()=>{throw new Error('unused');}}});
 assert.equal(spent.status,200);assert.deepEqual(seen,['Bearer server-only-fixture','Bearer fallback-fixture']);
});

test('a signed-in reader pays from their own allowance; guests and ended sessions use the lab key',async()=>{
 const seen:string[]=[];let session:any={ok:true,appJwt:'owner-app',gatewayJwt:'user-inference',workspaceJwt:null};let status=200;
 const env:any={PUBLIC_ORIGIN:origin,APP_ID:'cloze',CLOZE_MODEL:'@cf/deepseek-ai/deepseek-v4.1-flash-1214',CAIL_GATEWAY_KEY:'server-only-fixture',CAIL_FALLBACK_KEY:'fallback-fixture',
  REQUEST_LIMIT:{limit:async()=>({success:true})},AI:{run:async()=>{throw new Error('must use gateway');}},IDENTITY:{identities:async()=>session},
  GATEWAY:{fetch:async(r:Request)=>{seen.push(r.headers.get('authorization')!);return status===200?Response.json({choices:[{message:{content:'A hint.'}}]}):Response.json({error:{code:'quota_exceeded',message:'internal detail'}},{status});}}};
 const ask=(signedIn:boolean)=>worker.fetch(new Request(origin+'/api/ai/chat',{method:'POST',headers:{origin,'content-type':'application/json',...(signedIn?{cookie:'__Host-cloze-session=valid'}:{})},body:JSON.stringify({messages:[{role:'user',content:'Help.'}]})}),env);
 assert.equal((await ask(true)).status,200);assert.equal((await ask(false)).status,200);
 assert.deepEqual(seen,['Bearer user-inference','Bearer server-only-fixture']);
 seen.length=0;status=429;
 const spent=await ask(true);assert.equal(spent.status,429);assert.equal((await spent.json() as any).error.code,'allowance_spent');
 const guest=await ask(false);assert.equal((await guest.json() as any).error.code,'guest_budget_spent');
 assert.deepEqual(seen,['Bearer user-inference','Bearer server-only-fixture','Bearer fallback-fixture'],'only a guest is paid past a spent budget');
 seen.length=0;status=200;session={ok:false,status:401};
 assert.equal((await ask(true)).status,200);assert.deepEqual(seen,['Bearer server-only-fixture']);
 seen.length=0;session={ok:false,status:503};
 assert.equal((await ask(true)).status,200);assert.deepEqual(seen,['Bearer server-only-fixture'],'a sign-in outage cannot break public play');
});
