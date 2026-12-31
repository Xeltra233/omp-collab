import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';

const root = resolve(import.meta.dirname,'..');
const turnflow = process.env.TURNFLOW_TEST_DIR;
const installed = process.env.COLLAB_TEST_INSTALLED;
async function launch(t,dir,name) {
  const home = join(dir,name), cwd = join(dir,'work');
  await mkdir(home);
  const env = {};
  for (const k of ['Path','PATH','PATHEXT','WINDIR','SystemRoot','COMSPEC','TEMP','TMP']) if (process.env[k]) env[k] = process.env[k];
  Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,PI_CONFIG_DIR:join(home,'.omp'),
    PI_CODING_AGENT_DIR:join(home,'.omp','agent'),OMP_PROFILE:'default',PI_NO_TITLE:'1',NO_COLOR:'1'});
  const child = spawn('omp',['--mode','rpc','--offline','--no-extensions','-e',installed || root,
    ...(turnflow ? ['-e',turnflow] : []),'-e',join(root,'test','fixture.js'),'--no-skills','--no-context-files','--no-rules','--no-lsp',
    '--no-title','--thinking','off','--tools','collab,write','--config',join(dir,'config.yml'),'--model','collab-test/before','--smol','collab-test/before',
    '--system-prompt','Local test'],{env,cwd,windowsHide:true,stdio:'pipe'});
  const frames = [], listeners = new Set();
  let n = 0, stderr = '';
  const done = new Promise(r=>child.on('close',r));
  child.stderr.on('data',b=>stderr+=b);
  t.after(async()=>{
    child.stdin.end();
    const timer = setTimeout(()=>child.kill(),4000);
    const code = await done; clearTimeout(timer);
    console.log(`OMP ${name} pid=${child.pid} exit=${code}`);
    assert.equal(code,0,stderr);
    assert.deepEqual(frames.filter(f=>f.type==='extension_error'),[]);
  });
  createInterface({input:child.stdout}).on('line',line=>{
    const f=JSON.parse(line); frames.push(f);
    for (const listener of listeners) listener(f);
  });
  function wait(fn,from=0) {
    const found = frames.slice(from).find(fn);
    if (found) return Promise.resolve(found);
    return new Promise((resolve,reject)=>{
      const timer = setTimeout(()=>{
        listeners.delete(handler);
        reject(new Error(`${name} ${fn} ${stderr} ${JSON.stringify(frames.slice(-15).map(f=>f.type==='extension_error'||f.method==='notify'?f:[f.type,f.message?.role,f.message?.errorMessage,f.message?.content?.[0]?.text?.slice(0,200)]))}`));
      },7000);
      function handler(frame) { if (fn(frame)) {clearTimeout(timer); listeners.delete(handler); resolve(frame);} }
      listeners.add(handler);
    });
  }
  async function cmd(type,fields={}) {
    const id = `op${++n}`;
    child.stdin.write(JSON.stringify({id,type,...fields})+'\n');
    const f = await wait(x=>x.type==='response' && x.id===id);
    assert.ok(f.success,f.error); return f.data;
  }
  async function info(action='team') {
    const start = frames.length;
    await cmd('prompt',{message:`/localteam ${action}`});
    const msg = await wait(f=>f.method==='notify' && f.message.startsWith('Collab '),start);
    return JSON.parse(msg.message.slice(7));
  }
  async function say(message) {
    const start=frames.length;
    await cmd('prompt',{message});
    await wait(f=>f.type==='agent_end',start);
    return start;
  }
  async function call(p) {
    const start = await say('call:'+JSON.stringify(p));
    const result = frames.slice(start).find(f=>f.type==='tool_execution_end');
    assert.ok(result && !result.isError,JSON.stringify(result));
    return JSON.parse(result.result.content[0].text);
  }
  await wait(f=>f.type==='ready');
  await cmd('get_state');
  await cmd('set_auto_retry',{enabled:false});
  await cmd('set_auto_compaction',{enabled:false});
  await cmd('set_cache_warming',{mode:'off'});
  return {wait,cmd,info,say,call,frames};
}
const reply = f=>f.type==='message_end' && f.message?.role==='assistant' && f.message.content?.[0]?.text?.includes('review:');
async function pair(t) {
  const dir = await mkdtemp(join(tmpdir(),'omp-collab-'));
  await mkdir(join(dir,'work'));
  await writeFile(join(dir,'config.yml'),'retry:\n  enabled: false\nproviders:\n  cacheWarming: off\nmcp:\n  enabled: false\n');
  const cleanup = [];
  t.after(async()=>{
    const exits = await Promise.allSettled(cleanup.map(fn=>fn()));
    await rm(dir,{recursive:true,force:true,maxRetries:3});
    for (const exit of exits) if (exit.status==='rejected') throw exit.reason;
  });
  const scope = {after(fn){cleanup.push(fn);}};
  const a = await launch(scope,dir,'a'), b = await launch(scope,dir,'b');
  const team = await a.info(), worker = await b.info();
  assert.deepEqual(team.available.map(m=>m.id),[worker.self],JSON.stringify({team,worker}));
  const to = worker.self;
  const review = {kind:'REVIEW',thread:'architecture',to,text:'check-1'};
  await a.call({...review,action:'invite'});
  await a.wait(reply);
  await a.wait(f=>f.type==='agent_end',a.frames.findIndex(reply));
  const active = await a.info();
  assert.ok(active.team && active.team===(await b.info()).team);
  assert.equal((await a.info('inbox'))[0].text,'review:before:check-1');
  return {a,b,review,active,cwd:join(dir,'work')};
}

test('real OMP: recruit, switch model, preserve claims, receive second review, revoke and rejoin', async t=>{
  const {a,b,review,active}=await pair(t);
  await a.call({action:'claim',path:'src'});
  const before = await b.cmd('get_state');
  await b.cmd('set_model',{provider:'collab-test',modelId:'after'});
  assert.equal((await b.cmd('get_state')).sessionId,before.sessionId);
  const changed = await b.info();
  assert.equal(changed.self,review.to); assert.equal(changed.team,active.team);
  assert.equal(changed.members.find(m=>m.id===review.to).role,'architecture');
  assert.deepEqual(changed.claims,[{owner:active.self,path:'src'}]);
  assert.equal((await a.info()).members.find(m=>m.id===review.to).model,'collab-test/after');
  const start = a.frames.length;
  await a.call({...review,action:'send',text:'check-2'});
  await a.wait(f=>reply(f) && f.message.content[0].text.includes('review:after:check-2'),start);
  assert.equal((await a.info('inbox')).at(-1).text,'review:after:check-2');
  await b.say('independent work');
  assert.equal((await b.info()).team,null);
  assert.deepEqual((await a.info()).available,[]);
  await b.info('join');
  assert.equal((await a.info()).available[0].id,review.to);
  await b.info('private');
  assert.deepEqual((await a.info()).available,[]);
});

test('production assignment respects directory claims and succeeds after release',async t=>{
  const {a,b,review,cwd}=await pair(t);
  const file = join(cwd,'shared','result.txt');
  await mkdir(join(cwd,'shared'));
  await a.call({action:'claim',path:'shared'});
  async function assign(text) {
    const start = b.frames.length;
    await a.call({...review,action:'send',kind:'ASSIGN',text});
    await b.wait(f=>f.type==='agent_end',start);
    return b.frames.slice(start).find(f=>f.type==='tool_execution_end' && f.toolName==='write');
  }
  const blocked = await assign('write shared/result.txt');
  assert.equal(blocked?.isError,true,JSON.stringify(blocked));
  assert.match(blocked.result.content[0].text,/认领/);
  await assert.rejects(readFile(file),{code:'ENOENT'});
  await a.call({action:'release',path:'shared'});
  const allowed = await assign('released; write shared/result.txt');
  assert.equal(allowed?.isError,false,JSON.stringify(allowed));
  assert.equal((await readFile(file,'utf8')).trim(),'assigned work');
});

test('real OMP: ordinary session switch cannot receive previous mail',async t=>{
  const {a,b,review}=await pair(t);
  const previous = await b.cmd('get_state');
  await b.cmd('new_session');
  const current=await b.info();
  assert.notEqual(current.self,review.to);
  assert.equal(current.team,null);
  assert.deepEqual(await b.info('inbox'),[]);
  assert.deepEqual((await a.info()).available,[]);
  await b.cmd('switch_session',{sessionPath:previous.sessionFile});
  assert.equal((await b.cmd('get_state')).sessionId,previous.sessionId);
  const restored = await b.info();
  assert.notEqual(restored.self,review.to);
  assert.equal(restored.team,null);
  assert.equal(restored.availableForInvite,false);
  assert.deepEqual((await a.info()).available,[]);
  await b.info('join');
  assert.equal((await a.info()).available[0].id,restored.self);
});

for (const reason of ['hit-cap','/turnflow rescue new']) test(`real Turnflow: ${reason}`,{skip:!turnflow},async t=>{
  const {a,b,review,active}=await pair(t);
  await a.call({action:'claim',path:'maps'});
  const before = await a.cmd('get_state'), start = a.frames.length;
  await a.cmd('prompt',{message:reason});
  const done = await a.wait(f=>f.type==='message_end' && f.message?.content?.[0]?.text==='continued',start);
  await a.wait(f=>f.type==='agent_end',a.frames.indexOf(done));
  assert.notEqual((await a.cmd('get_state')).sessionId,before.sessionId);
  const state = await a.info();
  assert.equal(state.self,active.self); assert.equal(state.team,active.team);
  assert.deepEqual(state.claims,[{path:'maps',owner:active.self}]);
  assert.equal(state.reviewRequired,reason.includes('rescue'));
  if (state.reviewRequired) await a.info('resume');
  assert.equal((await a.info('inbox'))[0].text,'review:before:check-1');
  assert.deepEqual((await b.info()).available,[]);
  const at = a.frames.length;
  await a.call({...review,action:'send',text:'after-switch'});
  await a.wait(f=>reply(f) && f.message.content[0].text.includes('review:before:after-switch'),at);
});
