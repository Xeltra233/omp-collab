import { test, expect, afterEach } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, rmSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Board } from '../board.js';

let roots = [], clients = [];
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'collab-'));
  roots.push(root);
  return root;
}
function connect(dir, fresh = false, sid = crypto.randomUUID(), stamp = '') {
  const b = new Board(dir, sid, 'model', fresh, stamp);
  clients.push(b);
  return b;
}
afterEach(() => {
  for (const b of clients) b.close();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  clients = []; roots = [];
});
const invite = (b, to, text = 'review X') => b.act({ action:'invite', to, kind:'REVIEW', thread:'X', text });
const send = (b, to, text = 'answer', extra = {}) => b.act({ action:'send', to, thread:'X', text, kind:'RESULT', ...extra });

test('only a fresh or explicitly joined instance is advertised; one claimant wins', () => {
  const root = workspace(), a = connect(root), other = connect(root), b = connect(root, true);
  const foreign = connect(workspace(), true);
  expect(a.team().available.map(m => m.id)).toEqual([b.id]);
  expect(() => invite(a, other.id)).toThrow();
  expect(() => invite(a, foreign.id)).toThrow();
  invite(a, b.id);
  expect(() => invite(other, b.id)).toThrow();
  expect(() => send(other, b.id)).toThrow();
  expect(b.act({action:'inbox'})[0].text).toBe('review X');
  b.leave();
  expect(() => invite(other, b.id)).toThrow();
  b.join();
  invite(other, b.id);
  expect(b.act({action:'inbox'}).map(m=>m.sender)).toEqual([other.id]);
  expect(() => send(a, b.id)).toThrow();
});

test('real concurrent writers cannot both acquire the same invitation', async () => {
  const root = workspace(), b = connect(root, true);
  const code = `import { Board } from './board.js';
    const a = new Board(process.env.BOARD, crypto.randomUUID(), 'model', false);
    try { (${invite.toString()})(a, process.env.WORKER); console.log('won'); }
    catch (e) { if (!e.message.includes('不可认领')) throw e; console.log('lost'); }`;
  const children = [1,2].map(()=>Bun.spawn([process.execPath,'-e',code], {
    cwd: join(import.meta.dir,'..'), env:{ ...process.env, BOARD:root, WORKER:b.id }, stdout:'pipe', stderr:'inherit'
  }));
  const outcomes = await Promise.all(children.map(async p=>{
    const text = await new Response(p.stdout).text(); expect(await p.exited).toBe(0); return text.trim();
  }));
  expect(outcomes.sort()).toEqual(['lost','won']);
  expect(b.inbox()).toHaveLength(1);
});

test('handoff preserves work and pending mail but never duplicates it or accepts stale handles', () => {
  const root = workspace(), a = connect(root), b = connect(root, true);
  const first = invite(a,b.id);
  b.pause();
  expect(() => b.act({action:'inbox'})).toThrow();
  const update = send(a,b.id,'v2 only',{kind:'INVALIDATE', key:'rev2'});
  expect(send(a,b.id,'v2 only',{kind:'INVALIDATE', key:'rev2'}).id).toBe(update.id);
  expect(() => send(a,b.id,'different',{key:'rev2'})).toThrow();
  b.resume('next-session');
  expect(b.pending()).toBe(first.id);
  expect(b.act({action:'inbox'}).map(m=>m.text)).toEqual(['review X','v2 only']);
  expect(b.pending()).toBeUndefined();
  expect(a.act({action:'outbox'}).find(m=>m.id === update.id).state).toBe('received');
  expect(() => a.act({action:'ack',id:update.id})).toThrow();
  b.act({action:'ack',id:update.id});
  expect(() => a.act({action:'verify',id:update.id})).toThrow();
  expect(a.act({action:'verify',id:update.id,text:'checked v2'}).state).toBe('verified');
  b.leave();
  expect(() => send(a,b.id)).toThrow();
  expect(b.inbox()).toEqual([]);
});

test('team members can coordinate directly; claim conflicts are path-aware and released', () => {
  const root = workspace(), a = connect(root), b = connect(root,true), c = connect(root,true), d = connect(root,true);
  invite(a,b.id); invite(a,c.id);
  expect(()=>invite(b,d.id)).toThrow();
  send(b,c.id,'new API');
  expect(c.inbox().some(m=>m.sender === b.id && m.text === 'new API')).toBe(true);
  const claim = (who,path) => who.act({action:'claim',path});
  claim(b,'src/lib');
  expect(()=>claim(c,'src/lib/a.js')).toThrow();
  expect(()=>claim(c,'src')).toThrow();
  expect(()=>claim(c,'../outside')).toThrow();
  expect(()=>claim(c,'src/library')).not.toThrow();
  b.act({action:'release',path:'src/lib'});
  claim(c,'src/lib/a.js');
  a.act({action:'end'});
  expect(()=>send(c,b.id)).toThrow();
  expect(d.team().available).toEqual([]);
});

test('offline membership survives a cold restart; only explicit end releases its work', () => {
  const root = workspace(), a = connect(root), b = connect(root,true);
  const initial = invite(a,b.id);
  const team = a.team().team;
  b.act({action:'role',text:'map designer'});
  b.act({action:'claim',path:'maps'});
  b.act({action:'inbox'});
  b.close();
  expect(a.team().members.find(m=>m.id===b.id).online).toBe(0);
  expect(()=>a.act({action:'claim',path:'maps/a'})).toThrow(/冲突/);
  const mail = send(a,b.id,'new map',{key:'map-2'});
  a.close();
  const worker = connect(root,false,b.sid), leader = connect(root,false,a.sid);
  expect(worker.id).toBe(b.id);
  expect(leader.team().team).toBe(team);
  expect(worker.team().leader).toBe(a.id);
  expect(worker.team().members.find(m=>m.id===b.id).role).toBe('map designer');
  expect(worker.team().claims).toEqual([{owner:b.id,path:'maps'}]);
  expect(worker.team().unfinished).toBe(2);
  expect(worker.pending()).toBe(mail.id);
  expect(worker.act({action:'inbox'}).map(m=>m.id)).toEqual([initial.id,mail.id]);
  expect(worker.pending()).toBeUndefined();
  worker.act({action:'ack',id:mail.id});
  worker.close();
  expect(leader.act({action:'outbox'}).find(m=>m.id===mail.id).state).toBe('handled');
  leader.act({action:'end'});
  const retired = connect(root,false,b.sid);
  expect(retired.team().team).toBeNull();
  expect(retired.inbox()).toEqual([]);
  retired.join(); invite(leader,retired.id);
  expect(leader.act({action:'claim',path:'maps'})).toEqual([{owner:a.id,path:'maps'}]);
});

test('duplicate opens, changed headers and superseded sessions cannot take over',()=>{
  const dir=workspace(), a=connect(dir), b=connect(dir,true,'old','first');
  invite(a,b.id);
  expect(()=>connect(dir,false,'old','first')).toThrow(/已打开/);
  b.pause(); b.resume('new','second',true);
  const old=connect(dir,false,'old','first');
  expect(old.team().team).toBeNull();
  expect(old.inbox()).toEqual([]);
  b.close();
  expect(()=>connect(dir,false,'new','wrong')).toThrow(/不匹配/);
  const restored=connect(dir,false,'new','second');
  expect(restored.id).toBe(b.id);
  expect(restored.team().reviewRequired).toBe(true);
  restored.leave(); restored.close();
  expect(connect(dir,false,'new','second').team().team).toBeNull();
  expect(()=>send(a,b.id)).toThrow();
});

test('expired connection loses its lease, not its team; stale close cannot evict successor',()=>{
  const dir=workspace(), a=connect(dir), b=connect(dir,true);
  invite(a,b.id);
  a.run('UPDATE peers SET alive=1 WHERE id=?',a.id);
  b.beat('after');
  expect(b.team().members.find(m=>m.id===a.id).online).toBe(0);
  const next=connect(dir,false,a.sid);
  expect(next.id).toBe(a.id);
  expect(()=>a.leave()).toThrow();
  expect(()=>a.beat('before')).toThrow();
  a.close();
  expect(send(next,b.id).state).toBe('queued');
});

test('an unclean exit can be recovered without waiting for a heartbeat', async()=>{
  const dir=workspace(), worker=connect(dir,true);
  const code=`import { Board } from './board.js';
    const leader = new Board(process.env.BOARD,'crashed','model',false);
    (${invite.toString()})(leader,process.env.WORKER);`;
  const child=Bun.spawn([process.execPath,'-e',code],{cwd:join(import.meta.dir,'..'),
    env:{...process.env,BOARD:dir,WORKER:worker.id},stderr:'inherit'});
  expect(await child.exited).toBe(0);
  const next=connect(dir,false,'crashed');
  expect(next.id).toBe(worker.team().leader);
  expect(next.team().team).toBe(worker.team().team);
});

test('unsaved sessions leave no permanent claims',()=>{
  const dir=workspace(), a=connect(dir,false,'temp',null), b=connect(dir,true);
  invite(a,b.id);
  a.act({action:'claim',path:'temp'});
  a.close();
  expect(b.team().team).toBeNull();
  expect(connect(dir,false,'temp',null).team().claims).toEqual([]);
});

test('bursts drain oldest first, message keys do not hide later work',()=>{
  const root = workspace(), a = connect(root), b = connect(root,true);
  const first = invite(a,b.id);
  for (let n=1;n<20;n++) send(a,b.id,String(n));
  expect(b.act({action:'inbox'}).find(m=>m.id===first.id)?.state).toBe('received');
  expect(b.pending()).toBeDefined();
  expect(b.act({action:'inbox'}).some(m=>m.text==='19')).toBe(true);
  expect(b.pending()).toBeUndefined();
  b.close();
  const returned=connect(root,false,b.sid);
  expect(returned.team().unfinished).toBe(20);
  expect(returned.act({action:'inbox',page:2})[0].id).toBe(first.id);
  expect(returned.pending()).toBeUndefined();
});

test('refuse a redirected database directory', () => {
  const dir = workspace(), outside = workspace();
  mkdirSync(join(dir,'goal'));
  symlinkSync(outside,join(dir,'goal','.collab'),'junction');
  expect(()=>connect(dir)).toThrow();
});
