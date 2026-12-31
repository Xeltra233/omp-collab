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
function connect(dir, fresh = false) {
  const b = new Board(dir, crypto.randomUUID(), 'model', fresh);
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

test('leader expiry revokes the team and claims instead of leaving an orphan', () => {
  const root = workspace(), a = connect(root), b = connect(root,true);
  invite(a,b.id);
  b.act({action:'claim',path:'maps'});
  a.run('UPDATE peers SET alive=0 WHERE id=?',a.id);
  b.beat('after');
  expect(b.team().team).toBeNull();
  expect(b.team().availableForInvite).toBe(false);
  expect(b.inbox()).toEqual([]);
  expect(()=>send(a,b.id)).toThrow();
  const c = connect(root);
  b.join(); invite(c,b.id);
  expect(c.act({action:'claim',path:'maps'})).toEqual([{owner:c.id,path:'maps'}]);
});

test('bursts drain oldest first, message keys do not hide later work',()=>{
  const root = workspace(), a = connect(root), b = connect(root,true);
  const first = invite(a,b.id);
  for (let n=1;n<20;n++) send(a,b.id,String(n));
  expect(b.act({action:'inbox'}).find(m=>m.id===first.id)?.state).toBe('received');
  expect(b.pending()).toBeDefined();
  expect(b.act({action:'inbox'}).some(m=>m.text==='19')).toBe(true);
  expect(b.pending()).toBeUndefined();
});

test('refuse a redirected database directory', () => {
  const dir = workspace(), outside = workspace();
  mkdirSync(join(dir,'goal'));
  symlinkSync(outside,join(dir,'goal','.collab'),'junction');
  expect(()=>connect(dir)).toThrow();
});
