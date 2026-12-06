// v3 SaaS: 云服务器上的收信入口(HTTP + HMAC)
//
// 背景: Cloudflare Email Routing 只能收「托管在它自己账号里的域名」。jkf.kdns.fr 这类
// 留在 Cloudflare 的域名,邮件仍由 CF 的 Email Worker 收下,再由一个极小的 relay Worker
// 把原始 MIME 以 HTTP POST 投到这里;客户自有域名则由服务器上的 SMTP(后续接入)投到这里。
// 两条路最终都汇入同一个 emailHandler,归属判定 / 入库 / 推送逻辑完全复用。
//
// 安全:
//   - 请求体 = 原始邮件字节;X-Ingest-Signature = HMAC-SHA256(INGEST_SECRET, 请求体) 的 hex
//   - X-Ingest-Timestamp 必填且与服务器时间相差不超过 10 分钟(限制重放窗口)
//   - INGEST_SECRET 未配置时整个入口返回 404(等于不存在)
import type { Env, EmailRow } from './types';
import { HTTPError, type Ctx } from './routes';
import { emailHandler, schedulePush, resolveOwner } from './email';
import { peekAppConfig } from './appconfig';

const MAX_SKEW_SECONDS = 600;

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// 常量时间比较(长度不同直接失败,但不再提前返回内容差异)
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacHex(secret: string, data: ArrayBuffer): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', key, data));
}

// 原始 MIME → 伪 EmailMessage。只解析头部块,正文保持原样交给 emailHandler。
// 头部按 latin1(binary string)解码再放进 Headers,避免非 ASCII 头字段值触发非法字符错误;
// 主题等字段的 RFC2047 解码仍由 email.ts 负责。
interface RawHeaders { headers: Headers; from: string; to: string }

export function splitRawMime(raw: ArrayBuffer): RawHeaders | null {
  const bytes = new Uint8Array(raw);
  // 找头部与正文的分界: CRLFCRLF 或 LFLF
  let split = -1;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0x0a) continue;
    if (i + 1 < bytes.length && bytes[i + 1] === 0x0a) { split = i + 1; break; }
    if (i + 2 < bytes.length && bytes[i + 1] === 0x0d && bytes[i + 2] === 0x0a) { split = i + 2; break; }
    if (i + 1 >= bytes.length) { split = bytes.length; break; }
  }
  if (split < 0) return null;
  const headText = new TextDecoder('latin1').decode(bytes.slice(0, split));
  // 展开折叠行(以 WSP 开头的续行拼回上一行)
  const lines = headText.split(/\r?\n/);
  const unfolded: string[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && unfolded.length) unfolded[unfolded.length - 1] += ' ' + line.trim();
    else unfolded.push(line);
  }
  const headers = new Headers();
  for (const line of unfolded) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!name) continue;
    try { headers.append(name, value); } catch { /* 非法头名/值:跳过该行 */ }
  }
  return {
    headers,
    from: (headers.get('return-path') || '').replace(/[<>]/g, '').trim()
      || (headers.get('from') || '').trim(),
    to: '',
  };
}

export async function ingestEmail(ctx: Ctx): Promise<Response> {
  const secret = (ctx.env.INGEST_SECRET || '').trim();
  if (!secret) throw new HTTPError(404, 'Not Found');

  const provided = (ctx.req.headers.get('x-ingest-signature') || '').trim().toLowerCase();
  if (!provided || !/^[0-9a-f]{64}$/.test(provided)) {
    throw new HTTPError(403, '签名无效');
  }

  const ts = ctx.req.headers.get('x-ingest-timestamp') || '';
  const skew = Math.abs(Math.floor(Date.now() / 1000) - (parseInt(ts, 10) || 0));
  if (!/^\d{9,12}$/.test(ts) || skew > MAX_SKEW_SECONDS) {
    throw new HTTPError(401, '签名已过期');
  }

  const raw = await ctx.req.arrayBuffer();
  if (raw.byteLength === 0) throw new HTTPError(400, '空邮件');
  // 超限返回 413:relay Worker 据此直接丢弃(不退信),其它非 2xx 才退信
  const maxBytes = Math.max(1, peekAppConfig(ctx.env).mail.raw_max_mb) * 1024 * 1024;
  if (raw.byteLength > maxBytes) throw new HTTPError(413, '邮件超过大小上限');

  const expected = (await hmacHex(secret, raw)).toLowerCase();
  if (!timingSafeEqual(provided, expected)) {
    throw new HTTPError(403, '签名无效');
  }

  const outcome = await deliverRawMime(
    ctx.env, raw,
    (ctx.req.headers.get('x-envelope-from') || '').trim(),
    (ctx.req.headers.get('x-envelope-to') || '').trim(),
  );
  return Response.json({
    code: 0, msg: outcome.reason ? 'rejected' : 'accepted',
    data: { accepted: outcome.accepted, reason: outcome.reason },
  });
}

// 把一封原始 MIME 交给主收信流程(HTTP 收信入口与内置 SMTP 共用这一段)。
// envelopeTo 由投递方显式给出 —— 头部里的 To 不能替代它(转发链路下 To 往往是别名或原地址)。
export async function deliverRawMime(
  env: Env, raw: ArrayBuffer, envelopeFrom: string, envelopeTo: string,
  owner?: { accountId: string; aliasId: string | null },
): Promise<{ accepted: boolean; reason: string | null }> {
  const parsed = splitRawMime(raw);
  if (!parsed) return { accepted: false, reason: 'Unparseable message' };

  let rejectReason: string | null = null;
  const message = {
    from: envelopeFrom || parsed.from,
    to: envelopeTo,
    headers: parsed.headers,
    raw: new Blob([raw]).stream(),
    rawSize: raw.byteLength,
    setReject(reason: string) { rejectReason = reason; },
    forward(_rcptTo: string, _headers?: Headers) { /* 本部署不转发 */ },
  } as unknown as ForwardableEmailMessage;

  const accountId = await emailHandler(message, env, {
    waitUntil(p: Promise<unknown>) { p.catch(e => console.error('[ingest] push failed:', e)); },
    passThroughOnException() { /* noop */ },
  } as unknown as ExecutionContext, owner);
  if (accountId) schedulePush(env, accountId).catch(e => console.error('[ingest] schedulePush:', e));
  return { accepted: !!accountId, reason: rejectReason };
}

// SMTP 在 RCPT TO 阶段调用:该地址在本站是否有明确的收件归属(别名 / 邮箱 / 生效中的托管域名)。
// 不走兜底邮箱:直接投到本站的陌生地址一律拒收。
export async function resolveRecipient(env: Env, addr: string): Promise<string | null> {
  const a = String(addr || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(a)) return null;
  const r = await resolveOwner(env, [a], a, { allowCatchAll: false });
  return r ? r.accountId : null;
}

// 给 relay Worker / SMTP 投递端复用的签名算法说明见 deploy/README;此处导出便于离线测试。
export { hmacHex, timingSafeEqual, MAX_SKEW_SECONDS };
export type { EmailRow };
