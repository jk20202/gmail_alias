// v3 SaaS: Waffo Pancake 支付(Merchant of Record)
//
// 协议要点(与 @waffo/pancake-ts 及同机 grantseed 的 services/waffo.py 交叉核对):
//   - 请求签名: RSA-SHA256 over "METHOD\nPATH\nTIMESTAMP\nSHA256_BASE64(BODY)"
//     头: X-Merchant-Id / X-Timestamp / X-Signature;API Key 创建时即绑定 test/prod,无需 X-Environment
//   - Webhook:  X-Waffo-Signature: t=<ms>,v1=<base64>,签名内容 "{t}.{rawBody}",RSA-SHA256
//     平台每个环境只有一把固定公钥(所有商店共用),内置在此;配置里可覆盖(轮换 / 自测)
//   - 到期时间: webhook 并不稳定携带 currentPeriodEnd,拿不到就查 GraphQL subscriptionOrder,
//     再拿不到才按周期顺延 —— 绝不凭空编一个日期
//
// 凭据存 settings.waffo_config(管理员后台可改,私钥只写不读回显);
// 首次可用 .env 的 WAFFO_* 做种子。所有出站请求可注入(setWaffoFetcher),便于离线测试。

import type { Env } from './types';
import * as db from './db';
import { peekAppConfig } from './appconfig';
import { nowISO } from './utils';

export const WAFFO_API_ORIGIN = 'https://api.waffo.ai';
const CREATE_SESSION_PATH = '/v1/actions/checkout/create-session';
const CREATE_PRODUCT_PATH = '/v1/actions/subscription-product/create-product';
const UPDATE_PRODUCT_PATH = '/v1/actions/subscription-product/update-product';
const PUBLISH_PRODUCT_PATH = '/v1/actions/subscription-product/publish-product';
const ADD_WEBHOOK_PATH = '/v1/actions/store/add-webhook';
const CREATE_COUPON_PATH = '/v1/actions/coupon/create-coupon';
const DEACTIVATE_COUPON_PATH = '/v1/actions/coupon/deactivate-coupon';
const GRAPHQL_PATH = '/v1/graphql';

// 平台 Webhook 验签公钥(每个环境一把,所有商店共用)
export const PLATFORM_PUBLIC_KEYS: Record<'test' | 'prod', string> = {
  test: `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxnmRY6yMMA3lVqmAU6ZG
b1sjL/+r/z6E+ZjkXaDAKiqOhk9rpazni0bNsGXwmftTPk9jy2wn+j6JHODD/WH/
SCnSfvKkLIjy4Hk7BuCgB174C0ydan7J+KgXLkOwgCAxxB68t2tezldwo74ZpXgn
F49opzMvQ9prEwIAWOE+kV9iK6gx/AckSMtHIHpUesoPDkldpmFHlB2qpf1vsFTZ
5kD6DmGl+2GIVK01aChy2lk8pLv0yUMu18v44sLkO5M44TkGPJD9qG09wrvVG2wp
OTVCn1n5pP8P+HRLcgzbUB3OlZVfdFurn6EZwtyL4ZD9kdkQ4EZE/9inKcp3c1h4
xwIDAQAB
-----END PUBLIC KEY-----`,
  prod: `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAz+xApdTIb4ua+DgZKQ54
iBsD82ybyhGCLRETONW4Jgbb3A8DUM1LqBk6r/CmTOCHqLalTQHNigvP3R5zkDNX
iRJz6gA4MJ/+8K0+mnEE2RISQzN+Qu65TNd6svb+INm/kMaftY4uIXr6y6kchtTJ
dwnQhcKdAL2v7h7IFnkVelQsKxDdb2PqX8xX/qwd01iXvMcpCCaXovUwZsxH2QN5
ZKBTseJivbhUeyJCco4fdUyxOMHe2ybCVhyvim2uxAl1nkvL5L8RCWMCAV55LLo0
9OhmLahz/DYNu13YLVP6dvIT09ZFBYU6Owj1NxdinTynlJCFS9VYwBgmftosSE1U
dwIDAQAB
-----END PUBLIC KEY-----`,
};

// 重试会复用**原始** header(t 不重新打时间戳),最后一次重试在首发 31 分钟之后,所以窗口放宽到 45 分钟
const TOLERANCE_PAST_MS = 45 * 60 * 1000;
const TOLERANCE_FUTURE_MS = 60 * 1000;

const EVENTS_GRANT = new Set([
  'order.completed', 'subscription.activated', 'subscription.payment_succeeded',
  'subscription.renewed', 'subscription.recovered', 'subscription.uncanceled',
]);
const EVENTS_REVOKE = new Set(['subscription.canceled', 'refund.succeeded']);
const EVENTS_OBSERVE = new Set([
  'subscription.canceling', 'subscription.past_due', 'subscription.plan_changed', 'refund.failed',
]);
export const WAFFO_EVENTS_ALL = Array.from(new Set([...EVENTS_GRANT, ...EVENTS_REVOKE, ...EVENTS_OBSERVE])).sort();

export const WAFFO_CONFIG_KEY = 'waffo_config';
const USER_EXT_PREFIX = 'ma-user-';

export interface WaffoConfig {
  merchant_id: string;
  store_id: string;
  private_key: string;
  env: 'test' | 'prod';
  currency: string;
  webhook_public_key: string;   // 留空 = 用内置平台公钥
}

// ============ 配置读写 ============
function emptyConfig(): WaffoConfig {
  return { merchant_id: '', store_id: '', private_key: '', env: 'prod', currency: 'USD', webhook_public_key: '' };
}

export async function getWaffoConfig(env: Env): Promise<WaffoConfig> {
  const base = emptyConfig();
  let stored: Record<string, unknown> | null = null;
  try {
    const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?')
      .bind(WAFFO_CONFIG_KEY).first<{ value: string }>();
    if (row?.value) stored = JSON.parse(row.value) as Record<string, unknown>;
  } catch { /* ignore */ }
  const wenv = env as Env & Record<string, string | undefined>;
  const pick = (k: keyof WaffoConfig) => {
    const v = stored?.[k];
    if (typeof v === 'string' && v) return v;
    const seeded = wenv['WAFFO_' + k.toUpperCase()];
    return typeof seeded === 'string' ? seeded : base[k];
  };
  const envRaw = (pick('env') || 'prod').toLowerCase();
  return {
    merchant_id: pick('merchant_id').trim(),
    store_id: pick('store_id').trim(),
    private_key: pick('private_key').trim(),
    env: envRaw.startsWith('test') ? 'test' : 'prod',
    currency: (pick('currency') || 'USD').toUpperCase(),
    webhook_public_key: pick('webhook_public_key').trim(),
  };
}

export async function saveWaffoConfig(env: Env, cfg: WaffoConfig): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO settings(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).bind(WAFFO_CONFIG_KEY, JSON.stringify(cfg)).run();
  privateKeyCache = null;
}

export function maskSecret(v: string): string {
  if (!v) return '';
  return v.length <= 8 ? '••••' : '••••••' + v.slice(-4);
}

export function waffoReady(cfg: WaffoConfig): boolean {
  return !!(cfg.merchant_id && cfg.private_key && cfg.store_id);
}

// ============ 密钥处理(WebCrypto,Workers / Node 通用) ============
function derFromKey(value: string): Uint8Array | null {
  let v = (value || '').trim();
  if (!v) return null;
  if (v.includes('\\n')) v = v.replace(/\\n/g, '\n');
  if (v.includes('-----BEGIN')) v = v.replace(/-----[A-Z ]+-----/g, '');
  const b64 = v.replace(/\s+/g, '');
  if (!b64) return null;
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

// 供路由层校验管理员粘贴的私钥
export function derForTest(value: string): ArrayBuffer | null {
  const d = derFromKey(value);
  return d ? buf(d) : null;
}

function buf(v: Uint8Array): ArrayBuffer {
  return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer;
}

function b64encode(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
  }
  return btoa(s);
}

function b64decode(s: string): Uint8Array | null {
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}

const enc = (s: string) => new TextEncoder().encode(s);
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

let privateKeyCache: { src: string; key: CryptoKey } | null = null;

async function importPrivateKey(src: string): Promise<CryptoKey> {
  if (privateKeyCache && privateKeyCache.src === src) return privateKeyCache.key;
  const der = derFromKey(src);
  if (!der) throw new Error('支付私钥格式无效');
  const key = await crypto.subtle.importKey('pkcs8', buf(der), RSA, false, ['sign']);
  privateKeyCache = { src, key };
  return key;
}

async function importPublicKey(src: string): Promise<CryptoKey> {
  const der = derFromKey(src);
  if (!der) throw new Error('Webhook 公钥格式无效');
  return crypto.subtle.importKey('spki', buf(der), RSA, false, ['verify']);
}

async function signRsa(key: CryptoKey, data: Uint8Array): Promise<string> {
  return b64encode(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, buf(data))));
}

// ============ 出站请求 ============
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let doFetch: FetchLike = (input, init) => fetch(input, init);
export function setWaffoFetcher(f: FetchLike | null): void {
  doFetch = f || ((input, init) => fetch(input, init));
}

export async function waffoRequest(env: Env, method: string, path: string, payload?: unknown): Promise<any> {
  const cfg = await getWaffoConfig(env);
  if (!waffoReady(cfg)) throw new Error('尚未配置支付凭据(商户 ID / 商店 ID / API 私钥)');
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc(body)));
  const canonical = `${method}\n${path}\n${timestamp}\n${b64encode(digest)}`;
  const signature = await signRsa(await importPrivateKey(cfg.private_key), enc(canonical));
  const resp = await doFetch(WAFFO_API_ORIGIN + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Merchant-Id': cfg.merchant_id,
      'X-Timestamp': timestamp,
      'X-Signature': signature,
    },
    body: body || undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await resp.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : {}; } catch { json = null; }
  if (!resp.ok) throw new Error(`支付平台返回 ${resp.status}: ${(text || '').slice(0, 300)}`);
  if (!json) throw new Error('支付平台返回了无法解析的内容');
  if (json.errors) throw new Error('支付平台查询出错: ' + JSON.stringify(json.errors).slice(0, 300));
  return json;
}

// ID 变量必须声明为 String!(声明 ID! 时后端静默返回 null)
export async function waffoGraphql(env: Env, query: string, variables?: Record<string, unknown>): Promise<Record<string, any>> {
  const r = await waffoRequest(env, 'POST', GRAPHQL_PATH, { query, variables: variables || {} });
  return (r.data as Record<string, any>) || {};
}

// ============ 时间解析 ============
// 接受 "2026-11-28"(按当天结束算,对用户更稳妥) / ISO-8601 / 秒或毫秒时间戳;无法解析返回 null
export function parseWaffoTime(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) {
    const s = v > 1e11 ? v / 1000 : v;
    const t = Date.parse(new Date(s * 1000).toISOString());
    return Number.isNaN(t) ? null : t;
  }
  if (typeof v !== 'string') return null;
  const text = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const t = Date.parse(text + 'T00:00:00Z');
    return Number.isNaN(t) ? null : t + 86400000 - 1000;
  }
  let iso = text;
  if (iso.endsWith('Z') || iso.endsWith('z')) iso = iso.slice(0, -1) + '+00:00';
  const t = Date.parse(iso);
  if (!Number.isNaN(t)) return t;
  const t2 = Date.parse(text.slice(0, 10) + 'T00:00:00Z');
  return Number.isNaN(t2) ? null : t2;
}

const PERIOD_END_KEYS = ['currentPeriodEnd', 'current_period_end', 'periodEnd', 'period_end'];
const PERIOD_END_PATHS: string[][] = [
  ['currentPeriod', 'end'], ['period', 'end'], ['order', 'currentPeriodEnd'], ['subscription', 'currentPeriodEnd'],
];

export function periodEndFromEvent(data: Record<string, any> | null): number | null {
  if (!data || typeof data !== 'object') return null;
  for (const k of PERIOD_END_KEYS) {
    const t = parseWaffoTime(data[k]);
    if (t !== null) return t;
  }
  for (const path of PERIOD_END_PATHS) {
    let node: unknown = data;
    for (const part of path) node = (node && typeof node === 'object') ? (node as Record<string, any>)[part] : undefined;
    const t = parseWaffoTime(node);
    if (t !== null) return t;
  }
  return null;
}

export function periodFromBilling(v: unknown): db.BillingPeriod | null {
  const s = String(v || '').toLowerCase();
  if (s.startsWith('month')) return 'month';
  if (s.startsWith('year') || s.startsWith('annual')) return 'year';
  return null;
}

// 查不到到期时间时的顺延:从「现在」与「当前有效期」中较晚者起算一个周期
export function fallbackPeriodEnd(baseMs: number, period: db.BillingPeriod): number {
  const d = new Date(baseMs);
  d.setUTCMonth(d.getUTCMonth() + (period === 'year' ? 12 : 1));
  return d.getTime();
}

// ============ Webhook 验签 ============
export function parseSignatureHeader(header: string | null): { t: string; v1: string } {
  let t = '', v1 = '';
  for (const pair of (header || '').split(',')) {
    const idx = pair.indexOf('=');
    if (idx < 0) continue;
    const k = pair.slice(0, idx).trim(), v = pair.slice(idx + 1).trim();
    if (k === 't') t = v; else if (k === 'v1') v1 = v;
  }
  return { t, v1 };
}

export async function verifyWebhookSignature(
  raw: ArrayBuffer | Uint8Array, signatureHeader: string | null, mode: 'test' | 'prod', overrideKey: string,
): Promise<{ ok: boolean; reason: string }> {
  if (!signatureHeader) return { ok: false, reason: 'missing signature' };
  const { t, v1 } = parseSignatureHeader(signatureHeader);
  if (!t || !v1 || !/^\d{9,16}$/.test(t)) return { ok: false, reason: 'malformed signature' };
  const age = Date.now() - Number(t);
  if (age > TOLERANCE_PAST_MS || age < -TOLERANCE_FUTURE_MS) return { ok: false, reason: 'timestamp outside tolerance' };
  const sig = b64decode(v1);
  if (!sig) return { ok: false, reason: 'bad signature encoding' };
  const rawBytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  const head = enc(t + '.');
  const signed = new Uint8Array(head.length + rawBytes.length);
  signed.set(head, 0); signed.set(rawBytes, head.length);
  for (const keySrc of [overrideKey, PLATFORM_PUBLIC_KEYS[mode]].filter(Boolean)) {
    try {
      if (await crypto.subtle.verify('RSASSA-PKCS1-v1_5', await importPublicKey(keySrc), buf(sig), buf(signed))) {
        return { ok: true, reason: 'ok' };
      }
    } catch { /* 换下一把 */ }
  }
  return { ok: false, reason: 'signature mismatch' };
}

// ============ 事件处理 ============
function userFromEvent(data: Record<string, any> | null): string | null {
  if (!data) return null;
  const meta = [data.orderMetadata, data.metadata, data.subscriptionMetadata].find(m => m && typeof m === 'object');
  const uid = meta ? (meta as Record<string, any>).user_id : data.merchantProvidedBuyerIdentity;
  if (uid !== undefined && uid !== null && String(uid).trim()) return String(uid).trim();
  const ext = String(data.orderMerchantExternalId || '');
  if (ext.startsWith(USER_EXT_PREFIX)) return ext.slice(USER_EXT_PREFIX.length);
  return null;
}

async function fetchRemotePeriodEnd(env: Env, orderId: string): Promise<number | null> {
  if (!orderId) return null;
  try {
    const data = await waffoGraphql(env,
      'query ($id: String!) { subscriptionOrder(id: $id) { id status billingPeriod currentPeriodEnd } }', { id: orderId });
    return parseWaffoTime(data?.subscriptionOrder?.currentPeriodEnd);
  } catch (e) {
    console.error('[waffo] subscriptionOrder lookup failed:', (e as Error).message);
    return null;
  }
}

// 处理一条已验签的事件。返回处理结果文案(给回调日志用)。
export async function handleWaffoEvent(env: Env, ev: Record<string, any>): Promise<string> {
  const id = String(ev.id || '');
  const type = String(ev.eventType || ev.type || '');
  const data = (ev.data && typeof ev.data === 'object') ? ev.data : {};
  const orderId = String(data.orderId || data.order_id || ev.eventId || '');
  let userId = userFromEvent(data);
  if (!userId) userId = await db.findWaffoUser(env, orderId || null, data.buyerEmail ? String(data.buyerEmail) : null);
  if (!id) return 'ignored: no delivery id';
  if (!(await db.claimWaffoEvent(env, id, type, orderId, userId))) return 'duplicate';

  const finish = async (r: string) => { await db.finishWaffoEvent(env, id, r); return r; };
  if (!userId || !(await db.getUserById(env, userId))) return finish('no_user');
  if (!EVENTS_GRANT.has(type) && !EVENTS_REVOKE.has(type) && !EVENTS_OBSERVE.has(type)) return finish('observed');

  const userRow = await env.DB.prepare('SELECT plan, plan_expires_at FROM users WHERE id = ?')
    .bind(userId).first<{ plan?: string | null; plan_expires_at?: string | null }>();
  const currentExp = parseWaffoTime(userRow?.plan_expires_at);
  const now = Date.now();
  const amount = data.amount != null ? String(data.amount) : null;
  const currency = data.currency ? String(data.currency) : null;

  if (EVENTS_GRANT.has(type)) {
    const existing = orderId
      ? await env.DB.prepare('SELECT period, waffo_product_id FROM orders WHERE waffo_order_id = ?')
        .bind(orderId).first<{ period: db.BillingPeriod; waffo_product_id: string | null }>()
      : null;
    let period = periodFromBilling(data.billingPeriod) || (existing?.period ?? null) || 'month';
    // 从已配置的产品号推断周期(月付 / 年付两个产品)
    const cfg = await getWaffoConfig(env);
    const pid = String(data.productId || existing?.waffo_product_id || '');
    const { month: mId, year: yId } = await productIds(env, cfg);
    if (pid && pid === yId) period = 'year'; else if (pid && pid === mId) period = 'month';

    let expires = periodEndFromEvent(data);
    if (expires === null) expires = await fetchRemotePeriodEnd(env, orderId);
    if (expires === null) {
      // 已生效的订阅续费:在现有有效期之后顺延;新订阅 / 已过期:从现在起算
      const base = currentExp && currentExp > now && userRow?.plan === 'pro' ? currentExp : now;
      expires = fallbackPeriodEnd(base, period);
    }
    const expiresIso = new Date(expires).toISOString();
    await db.upsertOrderByWaffoId(env, orderId || `evt-${id}`, {
      userId, period, productId: pid || undefined, amount: amount || undefined, currency: currency || undefined,
      status: 'paid', paidAt: nowISO(), expiresAt: expiresIso,
    });
    await db.setUserPlan(env, userId, 'pro', expiresIso);
    return finish(`granted until ${expiresIso} (${period})`);
  }

  if (type === 'refund.succeeded') {
    // 退款:立即收回,订单标记退款
    if (orderId) await db.upsertOrderByWaffoId(env, orderId, { userId, status: 'refunded', expiresAt: new Date(now).toISOString() });
    await db.setUserPlan(env, userId, 'free', null);
    return finish('revoked: refunded');
  }

  if (type === 'subscription.canceled') {
    // 订阅终止:若事件带了尚未走完的周期,保留到期;否则立即回落免费版
    let until = periodEndFromEvent(data);
    if (until === null) until = await fetchRemotePeriodEnd(env, orderId);
    if (until !== null && until > now) {
      const iso = new Date(until).toISOString();
      if (orderId) await db.upsertOrderByWaffoId(env, orderId, { userId, status: 'canceled', expiresAt: iso });
      await db.setUserPlan(env, userId, 'pro', iso);
      return finish(`canceled, keeps pro until ${iso}`);
    }
    if (orderId) await db.upsertOrderByWaffoId(env, orderId, { userId, status: 'canceled', expiresAt: new Date(now).toISOString() });
    await db.setUserPlan(env, userId, 'free', null);
    return finish('revoked: canceled');
  }

  // 观察类事件:只更新订单状态
  if (orderId) await db.upsertOrderByWaffoId(env, orderId, { userId, status: type === 'subscription.past_due' ? 'past_due' : undefined });
  return finish('observed');
}

// ============ 产品 / Webhook ============
function money(n: number): string { return Number(n).toFixed(2); }

async function remoteProducts(env: Env, cfg: WaffoConfig): Promise<Array<{ id: string; name: string; status: string; billingPeriod: string; metadata?: string; hasProdVersion?: boolean; prices: Array<{ amount: string; currency: string }> }>> {
  // 真实结构(内省确认): SubscriptionCurrencyPrice { currency, priceInfo { amount taxCategory trialAmount } },没有顶层 amount
  const data = await waffoGraphql(env,
    `query ($id: String!) { store(id: $id) { id name status subscriptionProducts {
       id name status billingPeriod hasProdVersion metadata prices { currency priceInfo { amount } } } } }`, { id: cfg.store_id });
  // 摊平成前端/对比用的 { amount, currency }
  const list = (data?.store?.subscriptionProducts as any[]) || [];
  return list.map(p => ({
    ...p,
    // 兼容两种形态: 线上 priceInfo.amount / 旧版与测试桩的顶层 amount
    prices: (p.prices || []).map((x: any) => ({ amount: x?.priceInfo?.amount ?? x?.amount ?? '', currency: x?.currency ?? '' })),
  }));
}

async function remoteWebhooks(env: Env, cfg: WaffoConfig): Promise<Array<{ id: string; channel: string; url: string; events: string[]; testMode: boolean }>> {
  const data = await waffoGraphql(env,
    `query ($id: String!) { store(id: $id) { storeWebhooks { id channel url events testMode } } }`, { id: cfg.store_id });
  return (data?.store?.storeWebhooks as any[]) || [];
}

// 本地保存的产品号:存在 settings 的 waffo_products 里 { month, year }
async function productIds(env: Env, _cfg: WaffoConfig): Promise<{ month: string; year: string }> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('waffo_products')
    .first<{ value: string }>();
  let v: any = {};
  try { v = row?.value ? JSON.parse(row.value) : {}; } catch { v = {}; }
  return { month: String(v.month || ''), year: String(v.year || '') };
}

async function saveProductIds(env: Env, ids: { month: string; year: string }): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO settings(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).bind('waffo_products', JSON.stringify(ids)).run();
}

// 让远端产品与运营配置里的定价保持一致:缺 → 创建并发布;价格变了 → 更新(新版本)并发布
export async function waffoSyncProducts(env: Env): Promise<{ month: string; year: string; created: string[]; updated: string[] }> {
  const cfg = await getWaffoConfig(env);
  if (!waffoReady(cfg)) throw new Error('尚未配置支付凭据');
  const pricing = peekAppConfig(env).pricing;
  const site = peekAppConfig(env).site;
  const ids = await productIds(env, cfg);
  const remote = await remoteProducts(env, cfg);
  const byId = new Map(remote.map(p => [p.id, p]));
  const created: string[] = [], updated: string[] = [];
  const targets: Array<{ key: 'month' | 'year'; period: db.BillingPeriod; billing: 'monthly' | 'yearly'; name: string; price: number }> = [
    { key: 'month', period: 'month', billing: 'monthly', name: `${site.name} · 订阅版(月付)`, price: pricing.monthly_price },
    { key: 'year', period: 'year', billing: 'yearly', name: `${site.name} · 订阅版(年付)`, price: pricing.yearly_price },
  ];
  for (const t of targets) {
    if (t.key === 'year' && !pricing.yearly_enabled && !ids.year) continue;
    const want = { [pricing.currency]: { amount: money(t.price), taxCategory: 'saas' } };
    // 认领产品: ① 本地保存的 id → ② metadata(app=mail-alias + period,改名/换库也不会重复创建)→ ③ 同名同周期
    let pid = ids[t.key];
    let found = pid ? byId.get(pid) : undefined;
    if (!found) {
      const byMeta = remote.find(p => {
        try { const m = JSON.parse(String(p.metadata || '{}')); return m?.app === 'mail-alias' && m?.period === t.key; }
        catch { return false; }
      });
      if (byMeta) { pid = byMeta.id; found = byMeta; }
    }
    if (!found) {
      const same = remote.find(p => p.name === t.name && (p.billingPeriod || '').toLowerCase().startsWith(t.billing.slice(0, 5)));
      if (same) { pid = same.id; found = same; }
    }
    if (!found) {
      const r = await waffoRequest(env, 'POST', CREATE_PRODUCT_PATH, {
        storeId: cfg.store_id, name: t.name, billingPeriod: t.billing, prices: want,
        description: `${site.name} 订阅版,${t.key === 'month' ? '按月' : '按年'}自动续费,可随时取消。`,
        successUrl: baseUrl(env) + '/pricing?upgraded=1',
        metadata: { app: 'mail-alias', period: t.key },
      });
      const product = r?.data?.product || r?.product;
      pid = product?.id;
      if (!pid) throw new Error('创建产品失败: ' + JSON.stringify(r).slice(0, 300));
      created.push(t.name);
    } else {
      const cur = String(found.prices?.find((p: any) => p.currency === pricing.currency)?.amount ?? '');
      if (cur !== money(t.price) || found.name !== t.name) {
        await waffoRequest(env, 'POST', UPDATE_PRODUCT_PATH, {
          id: pid!, name: t.name, billingPeriod: t.billing, prices: want,
          successUrl: baseUrl(env) + '/pricing?upgraded=1',
        });
        updated.push(t.name);
      }
    }
    await ensureProductPublished(env, cfg, pid!);
    ids[t.key] = pid;
  }
  await saveProductIds(env, ids);
  return { ...ids, created, updated };
}

// 发布语义(线上实测):
//   · prod 密钥: create / update 直接生成正式版本(hasProdVersion=true),publish 会报「No test version found」——不需要也不可行
//   · test 密钥: create / update 只生成 test 版本,需 publish 推到 prod
// 所以以远端 hasProdVersion 为准: 已有正式版本直接返回;没有才 publish,publish 失败后再查一次仍没有正式版本才报错
async function ensureProductPublished(env: Env, cfg: WaffoConfig, pid: string): Promise<void> {
  const hasProd = async () => {
    const data = await waffoGraphql(env,
      `query ($id: String!) { store(id: $id) { subscriptionProducts { id hasProdVersion } } }`, { id: cfg.store_id });
    const p = ((data?.store?.subscriptionProducts as any[]) || []).find(x => x.id === pid);
    return !!p?.hasProdVersion;
  };
  if (await hasProd()) return;
  try {
    await waffoRequest(env, 'POST', PUBLISH_PRODUCT_PATH, { id: pid });
  } catch (e) {
    if (/no test version/i.test((e as Error).message) && await hasProd()) return;
    throw e;
  }
  if (!(await hasProd())) throw new Error('产品尚未发布到正式环境(发布后仍无正式版本)');
}

function baseUrl(env: Env): string {
  return (env.BASE_URL || '').replace(/\/+$/, '');
}

export function webhookUrl(env: Env): string { return baseUrl(env) + '/api/waffo/webhook'; }

// 注册(或确认已存在)接收全部事件的 HTTP Webhook;返回 webhook id
export async function waffoEnsureWebhook(env: Env): Promise<{ id: string; created: boolean }> {
  const cfg = await getWaffoConfig(env);
  if (!waffoReady(cfg)) throw new Error('尚未配置支付凭据');
  const url = webhookUrl(env);
  const existing = await remoteWebhooks(env, cfg);
  const hit = existing.find(w => w.channel === 'http' && w.url === url && !!w.testMode === (cfg.env === 'test'));
  if (hit) return { id: hit.id, created: false };
  const r = await waffoRequest(env, 'POST', ADD_WEBHOOK_PATH, {
    storeId: cfg.store_id, channel: 'http', url, events: WAFFO_EVENTS_ALL, testMode: cfg.env === 'test',
  });
  const webhook = r?.data?.webhook || r?.webhook;
  const id = webhook?.id || r?.id;
  if (!id) throw new Error('注册 Webhook 失败: ' + JSON.stringify(r).slice(0, 300));
  return { id: String(id), created: true };
}

// 诊断:远端商店 / 产品 / Webhook 现状(任何一步失败都不抛,带 error 返回)
export async function waffoRemoteStatus(env: Env): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  try {
    const cfg = await getWaffoConfig(env);
    if (!waffoReady(cfg)) return { error: '尚未配置支付凭据' };
    const [products, webhooks] = await Promise.all([remoteProducts(env, cfg), remoteWebhooks(env, cfg)]);
    const data = await waffoGraphql(env, 'query ($id: String!) { store(id: $id) { id name status isLive payinStatus } }', { id: cfg.store_id });
    out.store = data?.store || null;
    out.products = products;
    out.webhooks = webhooks;
  } catch (e) {
    out.error = (e as Error).message;
  }
  return out;
}

// ============ 下单 ============
// 创建托管结账会话,返回结账页 URL;本地落一条 created 订单,回调按 metadata.user_id / 订单号找回用户
function checkoutSessionInfo(data: Record<string, any>): db.CheckoutInfo {
  return {
    checkoutUrl: data?.checkoutUrl || data?.checkout_url || null,
    sessionId: data?.sessionId || data?.session_id || null,
    expiresAt: data?.expiresAt || data?.expires_at || null,
  };
}

// 真正创建 Waffo 结账会话,返回会话信息(不落本地订单)。
async function newCheckoutSession(
  env: Env, userId: string, period: db.BillingPeriod, promotionCode?: string | null,
): Promise<{ url: string; info: db.CheckoutInfo; productId: string; amount: string; currency: string }> {
  const cfg = await getWaffoConfig(env);
  if (!waffoReady(cfg)) throw new Error('站长尚未开通在线支付');
  const pricing = peekAppConfig(env).pricing;
  if (period === 'year' && !pricing.yearly_enabled) throw new Error('未开放年付');
  const ids = await productIds(env, cfg);
  const productId = period === 'year' ? ids.year : ids.month;
  if (!productId) throw new Error('支付产品尚未初始化,请联系站长在后台点击「同步产品」');
  const payload: Record<string, unknown> = {
    productId, currency: pricing.currency,
    // 固定英文结账页:中文界面会把 USD 自动换算成人民币并展示汇率,容易让用户误以为
    // 实付人民币金额。本站以美元计价,只显示美元。
    language: 'en',
    successUrl: baseUrl(env) + '/pricing?upgraded=1',
    metadata: { user_id: userId },
    orderMerchantExternalId: (USER_EXT_PREFIX + userId).slice(0, 128),
  };
  // 优惠券:用户填了码就锁定它(不允许在 Waffo 结账页更换);没填则打开结账页的码输入框。
  // promotionCode 与 couponId / allowPromotionCodes 互斥,不能同时传。
  const code = (promotionCode || '').trim();
  if (code) payload.promotionCode = code.toUpperCase();
  else payload.allowPromotionCodes = true;
  const r = await waffoRequest(env, 'POST', CREATE_SESSION_PATH, payload);
  const data = r?.data && typeof r.data === 'object' ? r.data : r;
  const info = checkoutSessionInfo(data);
  if (!info.checkoutUrl) throw new Error('创建结账会话失败: ' + JSON.stringify(r).slice(0, 300));
  return {
    url: String(info.checkoutUrl), info, productId,
    amount: money(period === 'year' ? pricing.yearly_price : pricing.monthly_price),
    currency: pricing.currency,
  };
}

export async function createCheckout(env: Env, userId: string, period: db.BillingPeriod, buyerEmail?: string | null, promotionCode?: string | null): Promise<{ url: string; orderId: string }> {
  const s = await newCheckoutSession(env, userId, period, promotionCode);
  // 把会话信息一起落库 —— 这是续付链接与状态同步的基础。
  const order = await db.createOrder(env, userId, period, s.productId, s.amount, s.currency, s.info);
  return { url: s.url, orderId: order.id };
}

// 为待支付订单重新生成结账链接(旧会话 24h 过期后用户可继续支付)。
// 只更新会话信息,不新建订单 —— 订单号、金额、套餐、优惠券锁定保持不变。
export async function recreateCheckout(
  env: Env, order: db.OrderRow, promotionCode?: string | null,
): Promise<{ url: string; expiresAt: string | null }> {
  const s = await newCheckoutSession(env, order.user_id, order.period, promotionCode);
  await db.updateOrderCheckout(env, order.id, s.info);
  return { url: s.url, expiresAt: s.info.expiresAt || null };
}

// 主动同步待支付订单状态:按 externalId(ma-user-<userId>)反查平台订阅订单,
// 已支付的复用 handleWaffoEvent 的授权逻辑发放权益,会话过期的本地标记 expired。
// 返回 { checked, paid, expired }。
export async function syncPendingOrders(env: Env): Promise<{ checked: number; paid: number; expired: number }> {
  const pending = await db.listPendingOrders(env);
  const result = { checked: pending.length, paid: 0, expired: 0 };
  if (!pending.length) return result;
  const cfg = await getWaffoConfig(env);
  if (!waffoReady(cfg)) return result;

  // 按用户分组,每个用户一次 GraphQL 查询(用 externalId 精确匹配)
  const byUser = new Map<string, db.OrderRow[]>();
  for (const o of pending) {
    if (!byUser.has(o.user_id)) byUser.set(o.user_id, []);
    byUser.get(o.user_id)!.push(o);
  }
  const now = Date.now();
  for (const [userId, orders] of byUser) {
    let platformOrders: Record<string, any>[] = [];
    try {
      const data = await waffoGraphql(env,
        // 注意:SubscriptionOrder 类型没有 productId 字段(只有 productVersionId / subscriptionProduct),
        // 周期从 billingPeriod 推断即可,别查 productId —— 线上 GraphQL 会直接报错。
        `query ($ext: StringFilter) { subscriptionOrders(limit: 50, filter: { orderMerchantExternalId: $ext }) {
          id status billingPeriod currentPeriodEnd createdAt orderMerchantExternalId metadata
        } }`,
        { ext: { eq: USER_EXT_PREFIX + userId } });
      platformOrders = (data?.subscriptionOrders || []) as Record<string, any>[];
    } catch (e) {
      console.error('[waffo] syncPendingOrders query failed:', (e as Error).message);
      continue;
    }
    const paidPlatform = platformOrders.filter(po =>
      ['active', 'paid', 'trialing', 'succeeded'].includes(String(po.status || '').toLowerCase()));
    const claimed = new Set<string>(); // 已配对到本地订单的平台订单号,避免一个平台订单授权多笔
    for (const order of orders) {
      // 会话已过期且平台上没有对应订单 —— 标记 expired(仍可续付重新生成链接)。
      // 兜底:老订单没有 checkout_expires_at,按创建时间 + 24h(Waffo 会话有效期)判断,
      // 否则这批订单会永远停在 created,前端看起来「从不过期」。
      const deadline = order.checkout_expires_at
        ? Date.parse(order.checkout_expires_at)
        : (Date.parse(order.created_at) || 0) + 24 * 3600 * 1000;
      const sessionExpired = !!deadline && deadline < now;
      const localTs = Date.parse(order.created_at) || 0;
      // 时间就近配对:选创建时间离本地订单最近、且尚未被认领的平台订单
      const platformPaid = paidPlatform
        .filter(po => !claimed.has(String(po.id)))
        .sort((a, b) => Math.abs((Date.parse(a.createdAt) || 0) - localTs) - Math.abs((Date.parse(b.createdAt) || 0) - localTs))[0];
      if (platformPaid) {
        claimed.add(String(platformPaid.id));
        // 先把本地订单精确绑定到平台订单号:handleWaffoEvent 的 upsert 才能更新原订单而不是新建
        await db.bindOrderWaffoId(env, order.id, String(platformPaid.id));
        // 构造一个合成事件,交给统一事件处理器发放权益(它自带幂等去重)
        const ev = {
          id: 'sync-order-' + platformPaid.id,
          eventType: 'subscription.activated',
          eventId: String(platformPaid.id),
          data: {
            orderId: String(platformPaid.id),
            billingPeriod: platformPaid.billingPeriod,
            // 用本地订单的产品号判断月/年付最准(平台类型无 productId 字段)
            productId: order.waffo_product_id || undefined,
            currentPeriodEnd: platformPaid.currentPeriodEnd,
            // 以本地 userId 为准:平台 metadata 可能缺失,externalId 已精确锁定用户
            orderMetadata: { ...(safeParseMeta(platformPaid.metadata) || {}), user_id: userId },
            orderMerchantExternalId: USER_EXT_PREFIX + userId,
          },
        };
        try {
          const r = await handleWaffoEvent(env, ev);
          if (!String(r).startsWith('duplicate') && r !== 'no_user') result.paid++;
        } catch (e) {
          console.error('[waffo] sync grant failed:', (e as Error).message);
        }
      } else if (sessionExpired) {
        await db.setOrderStatus(env, order.id, 'expired');
        result.expired++;
      }
    }
  }
  return result;
}

function safeParseMeta(v: unknown): Record<string, unknown> | undefined {
  if (!v || typeof v !== 'string') return undefined;
  try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : undefined; } catch { return undefined; }
}

// ============ 优惠券 / 促销码 ============
// 平台语义:优惠券只有 redeemBy + maxRedemptions 两个总量限制;金额/次数/过期由商家后台创建时设定。
// 用户结账时输入的是券码(coupon.code 或 promotion code),createCheckout 会作为 promotionCode 锁定。
export interface CouponInput {
  name: string;
  code?: string;
  kind: 'fixed' | 'percent';
  amount?: number;
  percent?: number;
  maxRedemptions?: number | null;
  expiresAt?: string | null;
  duration?: 'once' | 'repeating' | 'forever';
  durationInPeriods?: number | null;
}

const COUPON_FIELDS = `id name code status redeemable notRedeemableReason discountType percentOff
  amountOff { amount currency } duration durationInPeriods productIds
  maxRedemptions timesRedeemed redeemBy createdAt`;

function normalizeCoupon(c: any): any {
  const list = c?.amountOff;
  const amountOff: Record<string, string> = {};
  const put = (currency: string, v: unknown) => {
    const s = String(v ?? '');
    // GraphQL 的 Money.amount 是分为单位整数("1900"),创建接口的回显可能是展示格式("19.00")。
    // 统一成展示格式,避免后台把 $19 显示成 1900 USD。
    amountOff[currency] = s && !s.includes('.') && /^\d+$/.test(s) ? (Number(s) / 100).toFixed(2) : s;
  };
  if (Array.isArray(list)) for (const m of list) if (m?.currency) put(m.currency, m.amount);
  else if (list && typeof list === 'object') for (const [k, v] of Object.entries(list)) put(k, v);
  return { ...c, amountOff };
}

export async function listCoupons(env: Env): Promise<any[]> {
  const cfg = await getWaffoConfig(env);
  if (!waffoReady(cfg)) throw new Error('尚未配置支付凭据');
  const r = await waffoGraphql(
    env,
    `query ($id: String!) { coupons(storeId: $id, limit: 100, offset: 0) { ${COUPON_FIELDS} } }`,
    { id: cfg.store_id },
  );
  return (r?.coupons || []).map(normalizeCoupon);
}

export async function createCoupon(env: Env, input: CouponInput): Promise<any> {
  const cfg = await getWaffoConfig(env);
  if (!waffoReady(cfg)) throw new Error('尚未配置支付凭据');
  const pricing = peekAppConfig(env).pricing;
  const discount = input.kind === 'fixed'
    ? { type: 'fixed_amount', amountOff: { [pricing.currency]: money(Number(input.amount)) } }
    : { type: 'percentage', percentOff: Number(input.percent) };
  const ids = await productIds(env, cfg);
  const payload: Record<string, unknown> = {
    storeId: cfg.store_id,
    name: input.name,
    discount,
    duration: input.duration || 'once',
    productIds: Object.values(ids).filter(Boolean),
    maxRedemptions: input.maxRedemptions ?? null,
    redeemBy: input.expiresAt || null,
  };
  if (input.code) payload.code = input.code.trim().toUpperCase();
  if (input.duration === 'repeating') payload.durationInPeriods = input.durationInPeriods || 1;
  const r = await waffoRequest(env, 'POST', CREATE_COUPON_PATH, payload);
  const coupon = r?.data?.coupon || r?.coupon;
  if (!coupon?.id) throw new Error('创建优惠券失败: ' + JSON.stringify(r).slice(0, 300));
  return normalizeCoupon(coupon);
}

export async function deactivateCoupon(env: Env, id: string): Promise<any> {
  const r = await waffoRequest(env, 'POST', DEACTIVATE_COUPON_PATH, { id });
  const coupon = r?.data?.coupon || r?.coupon;
  return normalizeCoupon(coupon || { id });
}

// 用户结账前验证券码:只返回展示用的折扣信息,不下单、不锁定名额。
// 真正的可用性由 createCheckout 的 promotionCode 交给平台再次校验。
export async function validateCoupon(env: Env, rawCode: string): Promise<{
  valid: boolean; code: string; reason?: string;
  kind?: 'fixed' | 'percent'; amount?: number; percent?: number;
  maxRedemptions?: number | null; timesRedeemed?: number;
}> {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return { valid: false, code, reason: '请输入优惠券码' };
  const cfg = await getWaffoConfig(env);
  if (!waffoReady(cfg)) return { valid: false, code, reason: '站长尚未开通在线支付' };
  const r = await waffoGraphql(env,
    `query ($id: String!, $code: String!) {
       coupons(storeId: $id, limit: 5, offset: 0, filter: { code: { eq: $code } }) { ${COUPON_FIELDS} }
     }`,
    { id: cfg.store_id, code },
  );
  const c = normalizeCoupon((r?.coupons || [])[0] || {});
  if (!c?.id) return { valid: false, code, reason: '优惠券不存在' };
  if (String(c.status || '').toLowerCase() !== 'active') return { valid: false, code, reason: '优惠券已停用' };
  if (c.redeemable === false) return { valid: false, code, reason: c.notRedeemableReason || '优惠券不可使用' };
  if (c.redeemBy && new Date(c.redeemBy).getTime() < Date.now()) return { valid: false, code, reason: '优惠券已过期' };
  if (c.maxRedemptions != null && Number(c.timesRedeemed || 0) >= Number(c.maxRedemptions)) {
    return { valid: false, code, reason: '优惠券已被领完' };
  }
  const currency = peekAppConfig(env).pricing.currency;
  if (String(c.discountType || '').includes('fixed')) {
    const amount = Number((c.amountOff || {})[currency]);
    if (!Number.isFinite(amount) || amount <= 0) return { valid: false, code, reason: '优惠券不支持当前币种' };
    return { valid: true, code, kind: 'fixed', amount, maxRedemptions: c.maxRedemptions, timesRedeemed: c.timesRedeemed };
  }
  const percent = Number(c.percentOff);
  if (!Number.isFinite(percent) || percent <= 0) return { valid: false, code, reason: '优惠券折扣无效' };
  return { valid: true, code, kind: 'percent', percent, maxRedemptions: c.maxRedemptions, timesRedeemed: c.timesRedeemed };
}
