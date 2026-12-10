// OAuth 托管邮箱(Gmail / Outlook)的定时收信同步。
//
// 背景:旧的自动转发账号和 IMAP 应用密码账号分别有收信链路,但通过 Google / Microsoft
// 设备码授权绑定的账号只存了 token,从来没有拉邮件 —— 用户发信到 +别名后,邮件明明到了
// 原邮箱,本站却查不到。这里补齐这条链路:用 OAuth token 调平台 API 取最近邮件的原始
// MIME,再交给统一的 deliverRawMime → emailHandler → resolveOwner 链路,别名归属、
// 入库去重、webhook 推送全部复用既有逻辑。
//
// 游标策略: 平台 message id 不是单调递增数字(Outlook 是 base64, Gmail 是十六进制串),
// 所以用 KV 保存最近处理过的 id 列表,配合 emailHandler 自身的 Message-ID 去重,
// 既能识别新邮件,也不会因为游标丢失而重复入库。
import type { Env } from '../src/types';
import { ensureValidToken } from '../src/oauth';
import { deliverRawMime } from '../src/ingest';

const MAX_SEEN = 200;
const TIMEOUT_MS = 20_000;

export interface OAuthSyncResult {
  accounts: number;
  messages: number;
  errors: string[];
}

function seenKey(accountId: string): string { return `oauth:seen:${accountId}`; }

function base64urlToArrayBuffer(s: string): ArrayBuffer {
  const norm = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 ? '='.repeat(4 - (norm.length % 4)) : '';
  const bin = atob(norm + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function getJson(url: string, token: string): Promise<any> {
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 160)}`);
  return resp.json();
}

async function getRaw(url: string, token: string): Promise<ArrayBuffer> {
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 160)}`);
  return resp.arrayBuffer();
}

/**
 * 拉取所有 OAuth 托管邮箱的最近邮件并入库。
 * 单账号失败不影响其它账号;每轮只处理最近 20 封,避免首次同步把整个收件箱搬空。
 */
export async function syncOAuthAccounts(env: Env): Promise<OAuthSyncResult> {
  const out: OAuthSyncResult = { accounts: 0, messages: 0, errors: [] };
  const { results } = await env.DB.prepare(
    "SELECT id FROM mail_accounts WHERE provider IN ('outlook','gmail') AND access_token <> '' AND status NOT IN ('disabled','invalid')"
  ).all<{ id: string }>();

  for (const row of results || []) {
    try {
      const auth = await ensureValidToken(env, row.id);
      if (auth.provider !== 'outlook' && auth.provider !== 'gmail') continue;

      let ids: string[] = [];
      if (auth.provider === 'outlook') {
        // Microsoft Graph: 跨文件夹取最近邮件(垃圾邮件夹里的 +别名信也要能进来)
        const listUrl = 'https://graph.microsoft.com/v1.0/me/messages'
          + '?$top=20&$orderby=receivedDateTime%20desc&$select=id,receivedDateTime';
        const data = await getJson(listUrl, auth.token);
        ids = (data.value || []).map((m: any) => String(m.id || '')).filter(Boolean);
      } else {
        // Gmail API: 收件箱最近邮件
        const listUrl = 'https://gmail.googleapis.com/gmail/v1/users/me/messages'
          + '?maxResults=20&labelIds=INBOX';
        const data = await getJson(listUrl, auth.token);
        ids = (data.messages || []).map((m: any) => String(m.id || '')).filter(Boolean);
      }

      let seen: string[] = [];
      try {
        const parsed = JSON.parse((await env.KV.get(seenKey(row.id))) || '[]');
        if (Array.isArray(parsed)) seen = parsed.filter(x => typeof x === 'string');
      } catch { /* 游标损坏就当作空,靠 Message-ID 去重兜底 */ }

      const fresh = ids.filter(id => !seen.includes(id));
      for (const id of fresh) {
        try {
          let raw: ArrayBuffer;
          if (auth.provider === 'outlook') {
            // $value 返回 RFC5322 原始邮件字节
            raw = await getRaw(
              `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(id)}/$value`,
              auth.token,
            );
          } else {
            // Gmail format=raw 返回 base64url 编码的 RFC5322
            const data = await getJson(
              `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=raw`,
              auth.token,
            );
            raw = base64urlToArrayBuffer(data.raw || '');
          }
          if (!raw.byteLength) { out.errors.push(`${row.id} ${id}: 空邮件内容`); continue; }
          // 不传 owner:让 To 头走统一的 resolveOwner,才能正确命中 +别名
          const r = await deliverRawMime(env, raw, '', auth.email);
          if (r.accepted) out.messages++;
          else out.errors.push(`${row.id} ${id}: ${r.reason || '未归属'}`);
        } catch (e) {
          out.errors.push(`${row.id} ${id}: ${(e as Error).message}`);
        }
      }
      if (fresh.length) {
        await env.KV.put(seenKey(row.id), JSON.stringify([...fresh, ...seen].slice(0, MAX_SEEN)));
      }
      out.accounts++;
    } catch (e) {
      out.errors.push(`${row.id}: ${(e as Error).message}`);
    }
  }
  return out;
}
