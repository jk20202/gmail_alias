// Node 运行时 IMAP 收信客户端（替代 CF Worker 的 cloudflare:sockets）。
// 只实现本站需要的命令：LOGIN / SELECT / STATUS / FETCH(UID RFC822) / LOGOUT。
// 全程按字节缓冲处理 {N} 字面量，避免 UTF-8 解码导致偏移错位。
import * as net from 'node:net';
import * as tls from 'node:tls';
import type { Env } from '../src/types';
import { getImapAccountById, type ImapConfig } from '../src/db';

export interface ImapConnConfig { host: string; port: number; username: string; password: string }

interface FetchItem { uid?: number; flags: string[]; raw?: Uint8Array }

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');
const imapQuote = (s: string) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

class ImapConnection {
  private sock: net.Socket | tls.TLSSocket;
  private buf = new Uint8Array(4096);
  private len = 0;
  private dataArrived = false;
  private tagCounter = 0;
  private waiters: Array<() => void> = [];
  private error: Error | null = null;

  constructor(sock: net.Socket | tls.TLSSocket) {
    this.sock = sock;
    sock.on('data', (chunk: Buffer) => {
      this.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      this.dataArrived = true;
      const ws = this.waiters; this.waiters = [];
      for (const w of ws) w();
    });
    sock.on('error', (e: Error) => {
      this.error = e;
      const ws = this.waiters; this.waiters = [];
      for (const w of ws) w();
    });
  }

  static async connect(cfg: ImapConnConfig): Promise<ImapConnection> {
    const secure = Number(cfg.port) === 993;
    const host = String(cfg.host || '').trim();
    const port = Number(cfg.port) || 993;
    if (!host) throw new Error('IMAP 服务器地址不能为空');
    return await new Promise<ImapConnection>((resolveP, rejectP) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; sock.destroy(); rejectP(new Error('IMAP 连接超时')); } }, 15000);
      const onErr = (e: Error) => { if (!done) { done = true; clearTimeout(timer); rejectP(e); } };
      const sock: net.Socket | tls.TLSSocket = secure
        ? tls.connect({ host, port, servername: host })
        : net.connect({ host, port });
      sock.once('error', onErr);
      const onReady = () => {
        if (done) return;
        sock.removeListener('error', onErr);
        const conn = new ImapConnection(sock);
        conn.drainGreeting().then(
          () => { done = true; clearTimeout(timer); resolveP(conn); },
          e => { done = true; clearTimeout(timer); sock.destroy(); rejectP(e); },
        );
      };
      if (secure) (sock as tls.TLSSocket).once('secureConnect', onReady);
      else (sock as net.Socket).once('connect', onReady);
    });
  }

  private push(u: Uint8Array): void {
    const need = this.len + u.length;
    if (need > this.buf.length) {
      let cap = this.buf.length || 4096;
      while (cap < need) cap *= 2;
      const nb = new Uint8Array(cap);
      nb.set(this.buf.subarray(0, this.len));
      this.buf = nb;
    }
    this.buf.set(u, this.len);
    this.len += u.length;
  }

  private view(): Uint8Array { return this.buf.subarray(0, this.len); }

  private async waitData(): Promise<void> {
    if (this.dataArrived || this.error) { this.dataArrived = false; return; }
    await new Promise<void>(r => {
      this.waiters.push(r);
      setTimeout(r, 1000); // 兜底唤醒，readUntil 自己检查超时
    });
    this.dataArrived = false;
  }

  private async drainGreeting(): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < 8000) {
      if (this.len > 0 && this.view().indexOf(0x0a) >= 0) {
        const text = dec.decode(this.view());
        if (/\* (OK|PREAUTH)/i.test(text)) return;
      }
      await this.waitData();
      if (this.error) throw this.error;
    }
    throw new Error('IMAP 服务器未返回问候语');
  }

  private indexOf(hay: Uint8Array, needle: Uint8Array, from: number): number {
    outer: for (let i = from; i + needle.length <= hay.length; i++) {
      for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }

  private async command(tag: string, cmd: string, timeoutMs = 20000): Promise<{ raw: Uint8Array; tagged: 'OK' | 'NO' | 'BAD' | 'UNKNOWN'; text: string }> {
    this.sock.write(enc.encode(cmd + '\r\n'));
    const needle = enc.encode('\n' + tag + ' ');
    const start = Date.now();
    while (true) {
      const data = this.view();
      const from = Math.max(0, data.length - 512);
      const idx = this.indexOf(data, needle, from);
      if (idx >= 0) {
        const rest = dec.decode(data.subarray(idx + needle.length, idx + needle.length + 10)).toUpperCase();
        if (/^(OK|NO|BAD)/.test(rest)) {
          let end = idx + needle.length;
          while (end < data.length && data[end] !== 0x0a) end++;
          const text = dec.decode(data.subarray(idx + needle.length, end)).trim();
          const m = /^(OK|NO|BAD)\s?(.*)$/i.exec(text);
          return { raw: data, tagged: (m ? m[1].toUpperCase() : 'UNKNOWN') as any, text: m ? (m[2] || '').trim() : text };
        }
      }
      if (this.error) throw this.error;
      if (Date.now() - start > timeoutMs) throw new Error('IMAP 命令超时: ' + cmd.slice(0, 40));
      await this.waitData();
    }
  }

  private nextTag(): string { return 'a' + (++this.tagCounter); }

  async login(username: string, password: string): Promise<void> {
    const tag = this.nextTag();
    const r = await this.command(tag, `${tag} LOGIN ${imapQuote(username)} ${imapQuote(password)}`);
    if (r.tagged !== 'OK') throw new Error('IMAP 登录失败：' + (r.text || '账号或应用密码错误'));
  }

  async selectInbox(): Promise<void> {
    const tag = this.nextTag();
    const r = await this.command(tag, `${tag} SELECT INBOX`);
    if (r.tagged !== 'OK') throw new Error('IMAP 选择收件箱失败：' + (r.text || ''));
  }

  async statusMessages(): Promise<number> {
    const tag = this.nextTag();
    const r = await this.command(tag, `${tag} STATUS INBOX (MESSAGES)`);
    if (r.tagged !== 'OK') return 0;
    const m = /MESSAGES\s+(\d+)/i.exec(dec.decode(r.raw));
    return m ? parseInt(m[1], 10) : 0;
  }

  async fetchBySequence(range: string, spec = 'UID RFC822'): Promise<Map<number, Uint8Array>> {
    const map = new Map<number, Uint8Array>();
    const tag = this.nextTag();
    const r = await this.command(tag, `${tag} FETCH ${range} (${spec})`, 30000);
    if (r.tagged !== 'OK') throw new Error('IMAP 拉取失败：' + (r.text || ''));
    for (const item of parseFetchBlocks(r.raw)) if (item.uid != null && item.raw) map.set(item.uid, item.raw);
    return map;
  }

  async logout(): Promise<void> {
    try { const tag = this.nextTag(); await this.command(tag, `${tag} LOGOUT`, 5000); } catch { /* ignore */ }
    try { this.sock.destroy(); } catch { /* ignore */ }
  }
}

function parseFetchBlocks(buf: Uint8Array): FetchItem[] {
  const items: FetchItem[] = [];
  let i = 0;
  while (i < buf.length) {
    while (i < buf.length && buf[i] !== 0x2a) i++;
    if (i >= buf.length) break;
    if (!/^\* \d+ FETCH \(/.test(dec.decode(buf.subarray(i, Math.min(i + 48, buf.length)))) ) { i++; continue; }
    let j = i; while (j < buf.length && buf[j] !== 0x28) j++;
    if (j >= buf.length) break;
    j++;
    let depth = 1;
    const item: FetchItem = { flags: [] };
    while (j < buf.length && depth > 0) {
      // 必须先跳过 token 之间的空白，否则空 token 会让 j 原地不动 → 同步死循环
      while (j < buf.length && [0x20, 0x09, 0x0d, 0x0a].includes(buf[j])) j++;
      if (j >= buf.length) break;
      const c = buf[j];
      if (c === 0x28) { depth++; j++; continue; }
      if (c === 0x29) { depth--; j++; if (depth === 0) items.push(item); continue; }
      if (c === 0x7b) {
        let k = j + 1; while (k < buf.length && buf[k] !== 0x7d) k++;
        const n = parseInt(dec.decode(buf.subarray(j + 1, k)), 10) || 0;
        let s = k + 1;
        if (buf[s] === 0x0d) s++;
        if (buf[s] === 0x0a) s++;
        if (buf[s] === 0x2b) s++;
        item.raw = buf.subarray(s, s + n);
        j = s + n;
        if (buf[j] === 0x0d) j++;
        if (buf[j] === 0x0a) j++;
        continue;
      }
      let k = j;
      while (k < buf.length && ![0x20, 0x09, 0x0d, 0x0a, 0x28, 0x29, 0x7b].includes(buf[k])) k++;
      const tok = dec.decode(buf.subarray(j, k));
      if (tok === 'UID') {
        let s = k; while (s < buf.length && [0x20, 0x09, 0x0d, 0x0a].includes(buf[s])) s++;
        let e = s; while (e < buf.length && ![0x20, 0x09, 0x0d, 0x0a, 0x28, 0x29, 0x7b].includes(buf[e])) e++;
        item.uid = parseInt(dec.decode(buf.subarray(s, e)), 10);
        k = e;
      } else if (tok === 'FLAGS') {
        let s = k; while (s < buf.length && buf[s] !== 0x28) s++;
        let d = 1, e = s + 1;
        while (e < buf.length && d > 0) { if (buf[e] === 0x28) d++; else if (buf[e] === 0x29) d--; e++; }
        item.flags = dec.decode(buf.subarray(s + 1, e - 1)).trim().split(/\s+/).filter(Boolean);
        k = e;
      }
      j = k;
    }
    i = j;
  }
  return items;
}

// 绑定前连接测试（用户填应用密码后立即验证，错误当场反馈）
export async function testImapConnection(cfg: ImapConnConfig): Promise<true> {
  const conn = await ImapConnection.connect(cfg);
  try { await conn.login(cfg.username, cfg.password); await conn.selectInbox(); return true; }
  finally { await conn.logout(); }
}

// 拉取最近的原始邮件（按序列号取尾部窗口，不做全量 UID SEARCH）
export async function fetchRecentRaw(env: Env, accountId: string, limit = 20): Promise<Array<{ uid: number; raw: Uint8Array }>> {
  const cfg = await getImapAccountById(env, accountId);
  if (!cfg) throw new Error('该邮箱未配置 IMAP 连接信息');
  const conn = await ImapConnection.connect({ host: cfg.host, port: cfg.port, username: cfg.username, password: cfg.password });
  try {
    await conn.login(cfg.username, cfg.password);
    await conn.selectInbox();
    const total = await conn.statusMessages();
    if (total <= 0) return [];
    const window = Math.min(Math.max(limit, 10), 50);
    const start = Math.max(1, total - window + 1);
    const map = await conn.fetchBySequence(`${start}:*`);
    return Array.from(map.entries()).map(([uid, raw]) => ({ uid, raw })).sort((a, b) => a.uid - b.uid);
  } finally { await conn.logout(); }
}

let syncing = false;
// 定时同步：把 IMAP 邮箱的新邮件按原始 MIME 入库，之后的查询/推送/别名归属全部复用既有链路。
export async function syncImapAccounts(env: Env): Promise<{ accounts: number; messages: number; errors: string[] }> {
  if (syncing) return { accounts: 0, messages: 0, errors: ['上一轮仍在同步'] };
  syncing = true;
  const out = { accounts: 0, messages: 0, errors: [] as string[] };
  try {
    const { results } = await env.DB.prepare("SELECT id FROM mail_accounts WHERE provider = 'imap' AND imap_host IS NOT NULL AND imap_pass IS NOT NULL").all<{ id: string }>();
    const { deliverRawMime } = await import('../src/ingest');
    for (const row of results || []) {
      try {
        const cfg = await getImapAccountById(env, row.id) as ImapConfig | null;
        if (!cfg) continue;
        const key = 'imap:lastuid:' + row.id;
        const last = Number((await env.KV.get(key)) || 0) || 0;
        const items = await fetchRecentRaw(env, row.id, 20);
        let maxUid = last;
        for (const it of items) {
          if (it.uid <= last) continue;
          const buf = it.raw.buffer.slice(it.raw.byteOffset, it.raw.byteOffset + it.raw.byteLength) as ArrayBuffer;
          const r = await deliverRawMime(env, buf, '', cfg.email, { accountId: row.id, aliasId: null });
          if (r.accepted) out.messages++;
          else out.errors.push(`${row.id} UID ${it.uid}: ${r.reason || '未归属'}`);
          if (it.uid > maxUid) maxUid = it.uid;
        }
        if (maxUid > last) await env.KV.put(key, String(maxUid));
        out.accounts++;
      } catch (e) { out.errors.push(`${row.id}: ${(e as Error).message}`); }
    }
  } finally { syncing = false; }
  return out;
}
