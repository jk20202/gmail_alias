// v3 SaaS: 内置 SMTP 收信服务器(仅入站,不是中继)
//
// 职责: 接收外部 MTA 投递给「托管域名」的邮件,交给与 HTTP 收信入口同一个主流程(deliverRawMime)。
// 不做的事: 不做认证、不做转发、不出站投递 —— 任何不是投给本站已登记地址的邮件都在 RCPT 阶段拒收(550),
// 所以它天然不可能成为开放中继。
//
// 实现: 单文件、零依赖的最小 SMTP 状态机(EHLO/HELO/STARTTLS/MAIL/RCPT/DATA/RSET/NOOP/QUIT)。
// 防护: 全局并发上限、单 IP 每分钟连接数、空闲 / 会话总时长、协议错误次数、收件人数、单行长度、单封大小(运营配置)。
import * as net from 'node:net';
import * as tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { resolveRecipient, deliverRawMime } from '../src/ingest';
import { resolveOwner } from '../src/email';
import { peekAppConfig } from '../src/appconfig';
import type { Env } from '../src/types';

export interface SmtpOptions {
  port: number;
  host: string;
  hostname: string;        // EHLO 里报出的主机名,即用户 MX 指向的那台
  tlsCert?: string;        // 证书 / 私钥文件路径;两者都有才宣告 STARTTLS(每次握手时现读,续期无需重启)
  tlsKey?: string;
  maxConnections?: number; // 默认 80
}

const IDLE_TIMEOUT_MS = 60_000;
const SESSION_TIMEOUT_MS = 10 * 60_000;
const MAX_ERRORS = 5;
const MAX_RCPTS = 50;
const MAX_CMD_LINE = 2000;
const MAX_DATA_LINE = 100_000;
const PER_IP_PER_MINUTE = 30;
const CRLF = Buffer.from('\r\n');

interface Session {
  sock: net.Socket;
  peer: string;
  secured: boolean;
  helo: string | null;
  mailFrom: string | null;
  rcpts: string[];
  pending: Buffer[];      // 已到达、尚未处理的字节
  data: Buffer[];
  dataSize: number;
  tooLarge: boolean;
  inData: boolean;
  errors: number;
  busy: boolean;
  upgraded: boolean;      // STARTTLS 之后旧 socket 的处理循环要退出
  startedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

const live = new Set<Session>();
const ipBuckets = new Map<string, { count: number; resetAt: number }>();

function allowIp(ip: string): boolean {
  const now = Date.now();
  const b = ipBuckets.get(ip);
  if (!b || now >= b.resetAt) {
    ipBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
    if (ipBuckets.size > 5000) for (const [k, v] of ipBuckets) if (now >= v.resetAt) ipBuckets.delete(k);
    return true;
  }
  b.count++;
  return b.count <= PER_IP_PER_MINUTE;
}

export function smtpStats(): { live: number } { return { live: live.size }; }

export function startSmtp(env: Env, opts: SmtpOptions): { close: () => Promise<void>; address: string } {
  const maxConn = Math.max(1, opts.maxConnections ?? 80);
  const sizeLimit = (): number => Math.max(1, peekAppConfig(env).mail.raw_max_mb) * 1024 * 1024;

  const write = (s: Session, text: string): void => {
    if (s.closed) return;
    try { s.sock.write(text); } catch { /* 对端已断开 */ }
  };
  const resetTransaction = (s: Session): void => {
    s.mailFrom = null; s.rcpts = []; s.data = []; s.dataSize = 0; s.tooLarge = false;
  };
  const dropTimers = (s: Session): void => { if (s.idleTimer) clearTimeout(s.idleTimer); s.idleTimer = null; };
  const close = (s: Session, text: string): void => { write(s, text); s.sock.end(); };
  const protocolError = (s: Session): void => {
    if (++s.errors >= MAX_ERRORS) close(s, '421 4.7.0 Too many protocol errors, closing connection\r\n');
  };
  const touch = (s: Session): void => {
    dropTimers(s);
    s.idleTimer = setTimeout(() => close(s, '421 4.4.2 Idle timeout, closing connection\r\n'), IDLE_TIMEOUT_MS);
  };

  // 信封地址从尖括号里取;MAIL FROM 允许空地址(退信)
  const parseAddr = (arg: string): string | null => {
    const m = /^\s*<([^<>]*)>/.exec(arg || '');
    if (m) return m[1].trim();
    const bare = (arg || '').trim().split(/\s+/)[0] || '';
    return /^[^\s@]+@[^\s@]+$/.test(bare) ? bare : null;
  };
  const isAddr = (a: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a);

  const startTls = (s: Session): void => {
    let files: { cert: Buffer; key: Buffer };
    try {
      files = { cert: readFileSync(opts.tlsCert as string), key: readFileSync(opts.tlsKey as string) };
    } catch (e) {
      console.error('[smtp] 读取 TLS 证书失败:', (e as Error).message);
      write(s, '454 TLS not available due to temporary reason\r\n');
      return;
    }
    // 先把 220 刷出去再开始握手;旧 socket 上的监听必须先摘掉,否则 TLS 字节会被当命令解析
    s.upgraded = true;
    s.sock.write('220 Ready to start TLS\r\n', () => {
      try {
        // 旧 socket 上的全部监听都要摘掉(含 close),否则明文阶段的数据/关闭事件会串到 TLS 阶段
        const raw = s.sock;
        raw.removeAllListeners();
        s.pending = [];
        const secure = new tls.TLSSocket(raw, {
          isServer: true,
          secureContext: tls.createSecureContext({ cert: files.cert, key: files.key }),
        });
        s.sock = secure as unknown as net.Socket;
        s.secured = true;
        // upgraded 只用于让「明文阶段的旧 pump 循环」退出;进入 TLS 阶段必须复位,
        // 否则 pump 见到 upgraded 就直接返回,TLS 之后的命令永远不会被处理(线上实测 EHLO 无响应)
        s.upgraded = false;
        s.busy = false;
        s.helo = null;
        resetTransaction(s);
        attach(s);
      } catch (e) {
        console.error('[smtp] STARTTLS 失败:', (e as Error).message);
        s.closed = true; live.delete(s); dropTimers(s);
        s.sock.destroy();
      }
    });
  };

  const handleCommand = async (s: Session, line: string): Promise<void> => {
    if (line.length > MAX_CMD_LINE) { write(s, '500 Line too long\r\n'); return; }
    const sp = line.indexOf(' ');
    const cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
    const arg = sp < 0 ? '' : line.slice(sp + 1);
    switch (cmd) {
      case 'EHLO':
      case 'HELO': {
        s.helo = (arg || '').trim().slice(0, 255);
        resetTransaction(s);
        const caps = [`250-${opts.hostname}`, `250-SIZE ${sizeLimit()}`, '250-8BITMIME', '250-ENHANCEDSTATUSCODES', '250 SMTPUTF8'];
        if (!s.secured && opts.tlsCert && opts.tlsKey) caps.splice(3, 0, '250-STARTTLS');
        write(s, caps.join('\r\n') + '\r\n');
        return;
      }
      case 'STARTTLS': {
        if (s.secured) { write(s, '503 Already in TLS\r\n'); return; }
        if (!opts.tlsCert || !opts.tlsKey) { write(s, '502 TLS not offered\r\n'); return; }
        startTls(s);
        return;
      }
      case 'AUTH':
        write(s, '502 5.5.1 Authentication not supported (receive-only)\r\n');
        return;
      case 'MAIL': {
        if (!s.helo) { write(s, '503 Send EHLO/HELO first\r\n'); return; }
        if (s.mailFrom !== null) { write(s, '503 Nested MAIL command\r\n'); return; }
        const m = /^FROM:\s*(.*)$/i.exec(arg);
        if (!m) { write(s, '501 5.5.4 Syntax: MAIL FROM:<address>\r\n'); return; }
        const addr = parseAddr(m[1]);
        if (addr === null || (addr && !isAddr(addr))) { write(s, '501 5.1.7 Bad sender address syntax\r\n'); return; }
        const size = /(?:^|\s)SIZE=(\d+)(?:\s|$)/i.exec(m[1]);
        if (size && Number(size[1]) > sizeLimit()) { write(s, '552 5.3.4 Message size exceeds fixed maximum message size\r\n'); return; }
        s.mailFrom = addr;
        s.rcpts = [];
        write(s, '250 2.1.0 Sender OK\r\n');
        return;
      }
      case 'RCPT': {
        if (s.mailFrom === null) { write(s, '503 Need MAIL command\r\n'); return; }
        const m = /^TO:\s*(.*)$/i.exec(arg);
        if (!m) { write(s, '501 5.5.4 Syntax: RCPT TO:<address>\r\n'); return; }
        const addr = parseAddr(m[1]);
        if (!addr || !isAddr(addr)) { write(s, '501 5.1.3 Bad recipient address syntax\r\n'); return; }
        if (s.rcpts.length >= MAX_RCPTS) { write(s, '452 4.5.3 Too many recipients\r\n'); return; }
        let owner: string | null = null;
        try { owner = await resolveRecipient(env, addr); }
        catch (e) {
          console.error('[smtp] resolveRecipient failed:', (e as Error).message);
          write(s, '451 4.3.0 Temporary failure\r\n');
          return;
        }
        // 未登记的地址直接拒收:发件方会收到退信,本站也不给它入库
        if (!owner) { write(s, '550 5.1.1 No such recipient here\r\n'); return; }
        s.rcpts.push(addr.toLowerCase());
        write(s, '250 2.1.5 Recipient OK\r\n');
        return;
      }
      case 'DATA': {
        if (s.mailFrom === null) { write(s, '503 Need MAIL command\r\n'); return; }
        if (!s.rcpts.length) { write(s, '503 Need RCPT command\r\n'); return; }
        s.inData = true; s.data = []; s.dataSize = 0; s.tooLarge = false;
        write(s, '354 End data with <CR><LF>.<CR><LF>\r\n');
        return;
      }
      case 'RSET':
        resetTransaction(s);
        write(s, '250 2.0.0 OK\r\n');
        return;
      case 'NOOP':
        write(s, '250 2.0.0 OK\r\n');
        return;
      case 'VRFY':
        write(s, '252 2.0.0 Cannot VRFY user\r\n');   // 不泄露某个地址是否存在
        return;
      case 'HELP':
        write(s, '214 Commands: EHLO HELO STARTTLS MAIL RCPT DATA RSET NOOP QUIT\r\n');
        return;
      case 'QUIT':
        close(s, '221 2.0.0 Bye\r\n');
        return;
      case '':
        write(s, '500 5.5.2 Empty command\r\n');
        return;
      default:
        // 达到错误上限时只回 421 并断开,不再多回一条 502
        if (s.errors + 1 >= MAX_ERRORS) { protocolError(s); return; }
        write(s, '502 5.5.2 Command not implemented\r\n');
        s.errors++;
        return;
    }
  };

  const finishData = async (s: Session): Promise<void> => {
    s.inData = false;
    const from = s.mailFrom;
    const rcpts = s.rcpts.slice();
    const tooLarge = s.tooLarge;
    const raw = Buffer.concat(s.data);
    resetTransaction(s);
    if (tooLarge) { write(s, '552 5.3.4 Message size exceeds fixed maximum message size\r\n'); return; }
    // 同一邮箱的多个收件地址只入库一次;每个邮箱用它自己的收件地址做归属(显式指定 owner,
    // 不让 To/Cc 头里的其它地址把邮件「抢」到别的邮箱)
    const byAccount = new Map<string, { accountId: string; aliasId: string | null; rcpt: string }>();
    for (const rcpt of rcpts) {
      try {
        const r = await resolveOwner(env, [rcpt], rcpt, { allowCatchAll: false });
        if (r && !byAccount.has(r.accountId)) byAccount.set(r.accountId, { accountId: r.accountId, aliasId: r.aliasId, rcpt });
      } catch { /* 单个地址解析失败不影响其它 */ }
    }
    let accepted = 0;
    for (const v of byAccount.values()) {
      try {
        const out = await deliverRawMime(env, raw, from || '', v.rcpt, { accountId: v.accountId, aliasId: v.aliasId });
        if (out.accepted) accepted++;
        else console.warn('[smtp] delivery rejected:', v.rcpt, out.reason);
      } catch (e) {
        console.error('[smtp] delivery failed:', v.rcpt, (e as Error).message);
      }
    }
    console.log(`[smtp] peer=${s.peer} tls=${s.secured} mail-from=<${from}> rcpts=${rcpts.length} accounts=${byAccount.size} size=${raw.length}`);
    if (!byAccount.size) write(s, '550 5.1.1 No such recipient here\r\n');
    else if (!accepted) write(s, '451 4.3.0 Error while processing message, try later\r\n');
    else write(s, '250 2.0.0 OK: queued\r\n');
  };

  // 逐行消费已到达的字节。命令处理(RCPT 要查库)与整封投递期间置 busy,
  // 期间新到的字节留在 pending,处理完接着消费 —— 不需要边读边丢。
  const pump = async (s: Session): Promise<void> => {
    if (s.busy || s.closed) return;
    s.busy = true;
    try {
      for (;;) {
        if (s.closed || s.upgraded) return;
        if (!s.pending.length) return;
        const buf = Buffer.concat(s.pending);
        s.pending = [];
        let pos = 0;
        let consumed = false; // 本轮是否消费了至少一条完整命令行
        while (pos < buf.length && !s.closed && !s.upgraded) {
          const nl = buf.indexOf(0x0a, pos);
          // 半行(没有 CRLF)必须留到下一次 data 事件再处理。绝不能让外层 for(;;) 立刻重试:
          // 否则同一段半行被反复 concat/push,形成同步死循环,占满事件循环 → 全站 HTTP 504。
          if (nl < 0) { s.pending.push(buf.subarray(pos)); break; }
          consumed = true;
          let line = buf.subarray(pos, nl);
          pos = nl + 1;
          if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
          if (s.inData) {
            // DATA: 单独一行 "." 结束;行首多出来的一个点要去掉(dot-stuffing)
            if (line.length === 1 && line[0] === 0x2e) {
              s.pending.push(buf.subarray(pos));
              await finishData(s);
              break;
            }
            if (line.length > MAX_DATA_LINE) { s.tooLarge = true; continue; }
            if (line.length && line[0] === 0x2e) line = line.subarray(1);
            s.dataSize += line.length + 2;
            if (s.dataSize > sizeLimit()) { s.tooLarge = true; s.data = []; }
            else { s.data.push(Buffer.from(line), CRLF); }
          } else {
            await handleCommand(s, line.toString('utf8'));
          }
        }
        // 本轮没有完整行可处理:等待后续字节,而不是空转重试。
        if (!consumed) return;
      }
    } catch (e) {
      console.error('[smtp] session error:', (e as Error).message);
      close(s, '421 4.3.0 Internal error\r\n');
    } finally {
      s.busy = false;
    }
    if (s.pending.length && !s.closed && !s.upgraded) void pump(s);
  };

  const attach = (s: Session): void => {
    s.sock.on('data', (chunk: Buffer) => {
      if (s.closed) return;
      if (Date.now() - s.startedAt > SESSION_TIMEOUT_MS) { close(s, '421 4.4.2 Session timeout\r\n'); return; }
      touch(s);
      s.pending.push(chunk);
      void pump(s);
    });
    s.sock.on('error', (e: Error & { code?: string }) => {
      if (e.code !== 'ECONNRESET' && e.code !== 'EPIPE') console.warn('[smtp] socket error:', e.code || e.message);
    });
    s.sock.on('close', () => { s.closed = true; live.delete(s); dropTimers(s); });
  };

  const server = net.createServer((socket: net.Socket) => {
    const peer = (socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
    if (live.size >= maxConn || !allowIp(peer)) {
      socket.end('421 4.7.0 Too many connections, try later\r\n');
      return;
    }
    socket.setNoDelay(true);
    const s: Session = {
      sock: socket, peer, secured: false, helo: null, mailFrom: null, rcpts: [], pending: [],
      data: [], dataSize: 0, tooLarge: false, inData: false, errors: 0, busy: false, upgraded: false,
      startedAt: Date.now(), idleTimer: null, closed: false,
    };
    live.add(s);
    attach(s);
    touch(s);
    write(s, `220 ${opts.hostname} ESMTP ready\r\n`);
  });
  server.on('error', (e: Error & { code?: string }) => console.error('[smtp] server error:', e.code || e.message));
  server.listen(opts.port, opts.host);
  return {
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
    address: `${opts.hostname}:${opts.port}`,
  };
}
