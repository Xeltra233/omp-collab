import { Database } from 'bun:sqlite';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';

const uid = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16);
const lifetime = 30000;
const kinds = new Set(['ASK','REVIEW','ASSIGN','UPDATE','INVALIDATE','BLOCKED','RESULT','HANDOFF','CLOSE']);
function requireThat(ok, error) { if (!ok) throw new Error(error); }
function field(s, limit = 2400) {
  requireThat(typeof s === 'string' && s.trim() && s.length <= limit && !/[\x00-\x08\x0b-\x1f\x7f]/.test(s), `需要 1–${limit} 字符的有效字段`);
  return s.trim();
}
function storePath(root) {
  let dir = root;
  for (const name of ['goal','.collab']) {
    dir = join(dir,name);
    try { mkdirSync(dir, { mode:0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const info = lstatSync(dir);
    requireThat(info.isDirectory() && !info.isSymbolicLink(), '协作目录不能是链接');
  }
  for (const name of ['state.db','state.db-journal','state.db-wal','state.db-shm','.gitignore']) {
    const stat = lstatSync(join(dir,name), {throwIfNoEntry:false});
    requireThat(!stat || (stat.isFile() && stat.nlink === 1), '协作文件不能是链接或设备');
  }
  const ignore = join(dir,'.gitignore');
  try { writeFileSync(ignore,'*\n',{flag:'wx'}); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    requireThat(readFileSync(ignore,'utf8').trim() === '*', '请先排除协作目录');
  }
  return join(dir,'state.db');
}

// One live member per local client. A new team gets a fresh namespace even when
// the same leader and peer are reused. No messages are addressed to a PID.
export class Board {
  id = uid();
  constructor(cwd, sid, model, fresh) {
    this.root = realpathSync(cwd);
    this.sid = sid;
    this.db = new Database(storePath(this.root), { create:true, strict:true });
    try {
      this.db.exec(`PRAGMA busy_timeout=1500; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS peers(
          id TEXT PRIMARY KEY, sid TEXT NOT NULL, model TEXT NOT NULL, alive INTEGER NOT NULL,
          available INTEGER NOT NULL, paused INTEGER DEFAULT 0, team TEXT, leader TEXT, role TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS claims(owner TEXT REFERENCES peers(id) ON DELETE CASCADE, path TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS mail(
          id TEXT PRIMARY KEY, team TEXT NOT NULL, sender TEXT, recipient TEXT, thread TEXT, kind TEXT,
          text TEXT, reply TEXT, request TEXT, state TEXT, evidence TEXT, created INTEGER,
          UNIQUE(team,sender,request));
        CREATE INDEX IF NOT EXISTS incoming ON mail(recipient,team,state);`);
      this.tx(() => {
        this.reap();
        this.run('DELETE FROM mail WHERE NOT EXISTS (SELECT 1 FROM peers WHERE peers.team=mail.team)');
        this.run('INSERT INTO peers(id,sid,model,alive,available) VALUES (?,?,?,?,?)',this.id,sid,model,Date.now(),fresh ? 1 : 0);
      });
    } catch (e) { this.db.close(); throw e; }
  }
  tx(fn) { return this.db.transaction(fn).immediate(); }
  run(sql,...args) { return this.db.query(sql).run(...args); }
  all(sql,...args) { return this.db.query(sql).all(...args); }
  one(sql,...args) { return this.db.query(sql).get(...args); }
  self() {
    const me = this.one('SELECT * FROM peers WHERE id=? AND sid=?',this.id,this.sid);
    requireThat(me, '会话租约失效，请重新打开');
    return me;
  }
  reap() {
    for (const peer of this.all('SELECT * FROM peers WHERE alive < ?',Date.now()-lifetime)) {
      this.detach(peer);
      this.run('DELETE FROM peers WHERE id=?',peer.id);
    }
  }
  beat(model) {
    this.tx(()=>{
      this.reap();
      const result = this.run('UPDATE peers SET alive=?,model=? WHERE id=? AND sid=?', Date.now(),model,this.id,this.sid);
      requireThat(result.changes === 1,'会话租约失效，请重新打开');
    });
  }
  pause() { this.run('UPDATE peers SET available=0,paused=1 WHERE id=?',this.id); }
  cancelPause() { this.run('UPDATE peers SET paused=0 WHERE id=?',this.id); }
  resume(next) {
    requireThat(next && next !== this.sid && this.self().paused,'无有效交接');
    this.run('UPDATE peers SET sid=?,paused=0,alive=? WHERE id=?',next,Date.now(),this.id);
    this.sid = next;
  }
  join() {
    this.tx(()=>{
      const me = this.self();
      requireThat(!me.team && !me.paused,'已组队或交接中');
      this.run('UPDATE peers SET available=1 WHERE id=?',this.id);
    });
  }
  // The local user can revoke an invitation even between reservation and wakeup.
  takeOver() {
    this.tx(()=>{
      const me = this.self();
      if (me.team && me.leader !== me.id) this.detach(me);
      else if (me.available) this.run('UPDATE peers SET available=0 WHERE id=?',this.id);
    });
  }
  detach(me) {
    const group = me.leader === me.id;
    const where = group ? 'team=?' : 'id=?';
    const key = group ? me.team : me.id;
    this.run(`DELETE FROM claims WHERE owner IN (SELECT id FROM peers WHERE ${where})`,key);
    this.run(`UPDATE peers SET available=0,team=NULL,leader=NULL,role='' WHERE ${where}`,key);
    if (group) this.run('DELETE FROM mail WHERE team=?',key);
    else if (me.team) this.run('DELETE FROM mail WHERE team=? AND (recipient=? OR sender=?)',me.team,me.id,me.id);
  }
  leave() { this.tx(()=>this.detach(this.self())); }
  close() {
    if (!this.db) return;
    try {
      this.tx(()=>{
        const me = this.one('SELECT * FROM peers WHERE id=?',this.id);
        if (!me) return;
        this.detach(me);
        this.run('DELETE FROM peers WHERE id=?',this.id);
      });
    } finally { this.db.close(); this.db = null; }
  }
  team() {
    const me = this.self(), live = Date.now()-lifetime;
    return { self:this.id, team:me.team, leader:me.leader, availableForInvite:!!me.available, paused:!!me.paused,
      members:this.all('SELECT id,model,role,paused,alive>=? AS online FROM peers WHERE team=?',live,me.team),
      claims:this.all('SELECT owner,path FROM claims JOIN peers ON peers.id=owner WHERE team=?',me.team),
      available:me.leader && me.leader !== me.id ? [] : this.all('SELECT id,model FROM peers WHERE available=1 AND alive>=? AND id<>?',live,me.id) };
  }
  pending() {
    return this.one(`SELECT mail.id FROM peers p JOIN mail ON p.id=recipient AND p.team=mail.team
      WHERE p.id=? AND p.sid=? AND paused=0 AND state='queued' ORDER BY mail.rowid LIMIT 1`,this.id,this.sid)?.id;
  }
  inbox(outgoing = false) {
    const me = this.self();
    requireThat(!me.paused, '交接中');
    const side = outgoing ? 'sender' : 'recipient';
    return this.all(`SELECT id,sender,recipient,thread,kind,text,reply,state,evidence,created FROM mail
      WHERE ${side}=? AND team=? ORDER BY (state='queued') DESC,
      CASE WHEN state='queued' THEN rowid ELSE -rowid END LIMIT 16`,me.id,me.team).sort((a,b)=>a.created-b.created);
  }
  post(me,p) {
    const invite = p.action === 'invite';
    const text = field(p.text), thread = field(p.thread,80), to = field(p.to,32);
    const key = p.key ? field(p.key,100) : uid();
    requireThat(kinds.has(p.kind) && to !== me.id,'请指定有效消息类型和其他成员');
    const previous = this.one('SELECT * FROM mail WHERE sender=? AND team=? AND request=?',me.id,me.team,key);
    if (previous) {
      requireThat(previous.recipient === to && previous.thread === thread && previous.kind === p.kind && previous.text === text && previous.reply === (p.reply || null),'请求编号重用且内容不同');
      return {id:previous.id,state:previous.state};
    }
    const live = Date.now()-lifetime;
    if (invite) {
      requireThat(!me.team || me.leader === me.id,'受邀方不能继续招募');
      requireThat(['ASK','REVIEW','ASSIGN'].includes(p.kind),'邀请只能使用 ASK、REVIEW 或 ASSIGN');
      me.team ??= uid();
      const result = this.run(`UPDATE peers SET team=?,leader=?,available=0,role=?
        WHERE id=? AND team IS NULL AND paused=0 AND available=1 AND alive>=?`,me.team,me.id,thread,to,live);
      requireThat(result.changes === 1,'目标不可认领，请重新查看 team');
      this.run('UPDATE peers SET team=?,leader=id,available=0 WHERE id=?',me.team,me.id);
    } else {
      requireThat(me.team && this.one('SELECT 1 FROM peers WHERE id=? AND team=? AND alive>=?',to,me.team,live),'目标不在本队或已离线');
    }
    if (p.reply) requireThat(this.one('SELECT 1 FROM mail WHERE id=? AND team=? AND sender=? AND recipient=? AND thread=?',p.reply,me.team,to,me.id,thread),'回信议题或对象不符');
    const count = this.one('SELECT count(*) AS n FROM mail WHERE team=? AND thread=?',me.team,thread).n;
    requireThat(count < 32,'议题往返过多，请停止并向用户汇总');
    const id = uid();
    this.run(`INSERT INTO mail(id,team,sender,recipient,thread,kind,text,reply,request,state,created)
      VALUES(?,?,?,?,?,?,?,?,?,'queued',?)`,id,me.team,me.id,to,thread,p.kind,text,p.reply||null,key,Date.now());
    return {id,state:'queued'};
  }
  path(value) {
    const target = relative(this.root,resolve(this.root,field(value,512)));
    requireThat(target && target !== '..' && !target.startsWith('..'+sep) && !isAbsolute(target),'仅限工作区内的文件或子目录');
    return process.platform === 'win32' ? target.toLowerCase() : target;
  }
  conflict(path) {
    return this.all('SELECT owner,path FROM claims JOIN peers ON peers.id=owner WHERE owner<>? AND alive>=?',this.id,Date.now()-lifetime)
      .find(c=>c.path === path || path.startsWith(c.path+sep) || c.path.startsWith(path+sep));
  }
  act(p) {
    return this.tx(()=>{
      const me = this.self();
      requireThat(!me.paused,'正在交接');
      switch (p.action) {
        case 'team': return this.team();
        case 'invite': case 'send': return this.post(me,p);
        case 'outbox': return this.inbox(true);
        case 'inbox': {
          const items = this.inbox();
          for (const m of items) if (m.state === 'queued') {
            this.run("UPDATE mail SET state='received' WHERE id=?",m.id);
            m.state = 'received';
          }
          return items;
        }
        case 'ack': case 'verify': {
          const verify = p.action === 'verify';
          const state = verify ? 'verified' : 'handled';
          const evidence = verify ? field(p.text) : null;
          const result = this.run(`UPDATE mail SET state=?,evidence=? WHERE id=? AND team=? AND ${verify?'sender':'recipient'}=? AND state=?`,
            state,evidence,field(p.id,32),me.team,me.id,verify?'handled':'received');
          requireThat(result.changes === 1,'回执状态或身份不符');
          return {id:p.id,state};
        }
        case 'role':
          requireThat(me.team,'尚未组队');
          this.run('UPDATE peers SET role=? WHERE id=?',field(p.text,120),me.id);
          return this.team();
        case 'claim': case 'release': {
          requireThat(me.team,'尚未组队');
          const path = this.path(p.path);
          if (p.action === 'claim') {
            const hit = this.conflict(path);
            if (hit) throw new Error(`范围与 ${hit.owner} 冲突，请先协调`);
            this.run('DELETE FROM claims WHERE owner IN (SELECT id FROM peers WHERE alive<?)',Date.now()-lifetime);
            this.run('INSERT OR IGNORE INTO claims(owner,path) VALUES(?,?)',me.id,path);
          } else this.run('DELETE FROM claims WHERE owner=? AND path=?',me.id,path);
          return this.team().claims;
        }
        case 'end':
          requireThat(me.id === me.leader,'仅发起人能结束团队');
          this.detach(me);
          return {ended:true};
        default: throw new Error('未知协作操作');
      }
    });
  }
}
