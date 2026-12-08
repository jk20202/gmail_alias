// v3 SaaS: 用户自助托管域名
//
// 模型: 一个托管域名 = 一个 provider='domain' 的 catch-all 邮箱 + 一条 domains 记录。
//   - 邮箱的别名模板固定为 "{label}@{domain}",所以「别名」就是任意前缀的地址(hello@your.com)
//   - 域名内没有命中别名的地址 → 整域兜底进域名邮箱(resolveOwner 的 2.5 步)
//   - 其余一切(三态访问策略、读信鉴权、数量限制)直接复用邮箱那套,不需要特判
//
// 生效条件: 域名的 MX 记录指向运营配置里的 SMTP 主机名(mail.smtp_hostname),由内置 SMTP(server/smtp.ts)收信。
// MX 查询通过 setMxResolver 注入(Workers / Node 各自实现),未注入时一律视为「待验证」。

import type { Env, AccessPolicy } from './types';
import * as db from './db';
import { peekAppConfig, planLimitsFor, canSetAccessPolicy } from './appconfig';
import { randomHex } from './utils';

type MxResolver = (hostname: string) => Promise<Array<{ exchange: string; priority: number }>>;
let mxResolver: MxResolver | null = null;
export function setMxResolver(f: MxResolver | null): void { mxResolver = f; }

export const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

export function normalizeDomain(v: unknown): string {
  return String(v || '').trim().toLowerCase().replace(/\.+$/, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
}

export interface DomainCheck { ok: boolean; reason: string; found: string[]; expected: string }

// 系统自己的域名不允许被用户托管(否则等于把全站收信交给某个用户)
export function isSystemDomain(env: Env, domain: string): boolean {
  const cfg = peekAppConfig(env);
  const sys = [cfg.mail.recv_domain || (env.RECV_DOMAIN || ''), cfg.mail.smtp_hostname, (env.BASE_URL || '').replace(/^https?:\/\//, '').split(/[/:]/)[0]]
    .map(d => String(d || '').toLowerCase()).filter(Boolean);
  return sys.some(s => domain === s || domain.endsWith('.' + s));
}

export function domainsOverlap(a: string, b: string): boolean {
  return a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
}

export function hostedDomainsOpen(env: Env): boolean {
  const cfg = peekAppConfig(env);
  return !!cfg.mail.smtp_hostname && cfg.mail.hosted_domains_enabled;
}

// 查 MX:任一条指向期望主机名即通过
export async function checkDomainMx(env: Env, domain: string): Promise<DomainCheck> {
  const expected = peekAppConfig(env).mail.smtp_hostname.toLowerCase();
  if (!expected) return { ok: false, reason: '站长尚未配置 SMTP 主机名', found: [], expected };
  if (!mxResolver) return { ok: false, reason: 'DNS 查询不可用', found: [], expected };
  let found: Array<{ exchange: string; priority: number }>;
  try { found = await mxResolver(domain); }
  catch { return { ok: false, reason: '查询 MX 失败(域名可能尚未解析)', found: [], expected }; }
  const exchanges = (found || []).map(r => String(r.exchange || '').toLowerCase().replace(/\.+$/, ''));
  const ok = exchanges.some(x => x === expected);
  return { ok, reason: ok ? '' : exchanges.length ? 'MX 未指向本站收信服务器' : '没有 MX 记录', found: exchanges, expected };
}

// 按当前 MX 状态推进域名:pending → active(只前进不后退,避免 DNS 抖动导致域名反复失效)
export async function refreshDomainStatus(env: Env, row: db.DomainRow): Promise<db.DomainRow> {
  const check = await checkDomainMx(env, row.domain);
  if (check.ok && row.status === 'pending') {
    await db.updateDomain(env, row.id, { status: 'active', mxVerifiedAt: new Date().toISOString(), checkedAt: new Date().toISOString() });
    return { ...row, status: 'active', mx_verified_at: new Date().toISOString() };
  }
  await db.updateDomain(env, row.id, { checkedAt: new Date().toISOString() });
  return { ...row, last_checked_at: new Date().toISOString() };
}

export async function addDomain(
  env: Env, userId: string, rawDomain: string, requestedAccess: AccessPolicy | undefined,
): Promise<{ row: db.DomainRow | null; err?: string; status?: number }> {
  const domain = normalizeDomain(rawDomain);
  if (!DOMAIN_RE.test(domain) || domain.includes('..')) return { row: null, err: '域名格式不正确' };
  if (!hostedDomainsOpen(env)) return { row: null, err: '站长尚未开放自助托管域名' };
  if (isSystemDomain(env, domain)) return { row: null, err: '该域名由系统使用,不能托管' };

  const limits = await planLimitsFor(env, userId);
  const owned = await db.countDomainsOfUser(env, userId);
  // 域名是唯一「0 = 不可以」的数量项:免费版不应能无限托管域名
  if (limits.max_domains <= 0) {
    return { row: null, err: '托管域名是订阅版专属功能,请先升级订阅版' };
  }
  if (owned >= limits.max_domains) {
    return { row: null, err: `当前套餐最多托管 ${limits.max_domains} 个域名` };
  }

  // 冲突:同一域名 / 互为父子域 都不能再托管(否则一方的整域收信会被另一方截走)
  const all = await db.listAllDomains(env);
  const clash = all.find(d => domainsOverlap(d.domain, domain));
  if (clash) return { row: null, err: clash.user_id === userId ? '该域名已托管' : '该域名或其上级 / 子域已被托管' };

  // 已有邮箱落在这个域名下,同样视为冲突(避免精确地址与整域兜底两套归属并存)
  const { results } = await env.DB.prepare(
    "SELECT id FROM mail_accounts WHERE lower(email) LIKE ? LIMIT 1"
  ).bind('%@' + domain).all<{ id: string }>();
  if (results && results.length) return { row: null, err: '已有邮箱使用该域名,不能整域托管' };

  let access: AccessPolicy = requestedAccess || peekAppConfig(env).resources.domain_default_access;
  if (!(await canSetAccessPolicy(env, userId, access))) {
    if (requestedAccess) {
      return { row: null, err: `当前套餐或系统设置不允许设为「${{ private: '仅自己', public: '公开免费', subscriber: '仅订阅用户' }[requestedAccess]}」`, status: 403 };
    }
    access = 'private';
  }

  const id = 'v' + randomHex(4);
  await env.DB.prepare(
    `INSERT INTO mail_accounts
       (id, user_id, provider, email, access_token, refresh_token, token_expires_at, is_public, access,
        created_at, alias_template, notes, supports_alias)
     VALUES(?,?, 'domain', ?, '', '', '', ?, ?, ?, ?, '整域收件(catch-all)', 1)`
  ).bind(id, userId, `postmaster@${domain}`, access === 'public' ? 1 : 0, access, new Date().toISOString(), '{label}@{domain}').run();
  const row = await db.insertDomain(env, userId, domain, id, access);
  return { row: await refreshDomainStatus(env, row) };
}

export async function setDomainAccess(env: Env, userId: string, id: string, access: AccessPolicy): Promise<{ err?: string; status?: number }> {
  const row = await db.getDomain(env, userId, id);
  if (!row) return { err: '域名不存在' };
  if (!(await canSetAccessPolicy(env, userId, access))) {
    return { err: `当前套餐或系统设置不允许设为「${{ private: '仅自己', public: '公开免费', subscriber: '仅订阅用户' }[access]}」`, status: 403 };
  }
  await db.updateDomain(env, id, { access });
  await env.DB.prepare('UPDATE mail_accounts SET access = ?, is_public = ? WHERE id = ?')
    .bind(access, access === 'public' ? 1 : 0, row.mail_account_id).run();
  return {};
}

// 管理员:停用 / 启用(停用后该域名不再收信,列表里仍在)
export async function adminSetDomainStatus(env: Env, id: string, status: 'active' | 'disabled'): Promise<boolean> {
  const row = await env.DB.prepare('SELECT id, status FROM domains WHERE id = ?').bind(id).first<{ id: string; status: string }>();
  if (!row) return false;
  if (status === 'active' && row.status !== 'active') {
    // 重新启用也必须重新通过 MX 校验
    const full = (await db.listAllDomains(env)).find(d => d.id === id)!;
    await db.updateDomain(env, id, { status: 'pending' });
    await refreshDomainStatus(env, { ...full, status: 'pending' });
  } else {
    await db.updateDomain(env, id, { status });
  }
  return true;
}

// 自愈: 修复「domains 有记录但对应的 catch-all 邮箱行丢失」的数据不一致。
// 现象: 托管域名能收信(resolveOwner 的域名兜底走 domains 表),但它出现在不了可用邮箱列表、
// 也无法派生别名 —— 因为列表/鉴权都从 mail_accounts 取,而那一行可能因旧版本清理脚本被删。
// 启动时补建缺失的 catch-all 邮箱(id 用 domain.mail_account_id,与既有别名/归属保持连续)。
export async function repairMissingCatchAll(env: Env): Promise<number> {
  const { results } = await env.DB.prepare('SELECT * FROM domains').all<db.DomainRow>();
  let fixed = 0;
  for (const d of results || []) {
    const existing = await env.DB.prepare('SELECT id FROM mail_accounts WHERE id = ?')
      .bind(d.mail_account_id).first<{ id: string }>();
    if (existing) continue;
    // 归属用户若已被删除,跳过(否则触发外键约束导致启动失败)——这种域名本来也不该再收信
    const owner = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(d.user_id).first<{ id: string }>();
    if (!owner) continue;
    await env.DB.prepare(
      `INSERT OR IGNORE INTO mail_accounts
         (id, user_id, provider, email, forward_address, supports_alias, alias_template,
          notes, is_public, access, status, created_at)
       VALUES(?,?, 'domain', ?, NULL, 1, '{label}@{domain}', '整域收件(catch-all)', ?, ?, 'active', ?)`
    ).bind(
      d.mail_account_id, d.user_id, 'postmaster@' + d.domain,
      d.access === 'public' ? 1 : 0, d.access || 'private', d.created_at || new Date().toISOString(),
    ).run();
    fixed++;
  }
  return fixed;
}

export function domainView(row: db.DomainRow & { username?: string }, mxExpected: string) {
  return {
    id: row.id,
    domain: row.domain,
    status: row.status,
    access: row.access,
    mail_account_id: row.mail_account_id,
    mx_verified_at: row.mx_verified_at,
    last_checked_at: row.last_checked_at,
    created_at: row.created_at,
    username: row.username,
    mx_expected: mxExpected,
  };
}
