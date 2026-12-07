// v3 SaaS: 资源访问鉴权的**唯一入口**
//
// 铁律: 任何「用户 X 能不能用邮箱/域名 Y」的判断都必须调用这里,禁止在业务代码里再写
//       `WHERE id = ? AND (user_id = ? OR is_public = 1)` 这类就地判定 ——
//       v2 就是因为三处各写各的,公开邮箱被任意用户拿去建别名、整箱读信。
//
// 判定规则(邮箱与域名共用 canUseSharedResource):
//   归属者本人            → 允许
//   private   仅自己      → 拒绝
//   public    公开免费    → 允许(所有登录用户)
//   subscriber 仅订阅用户 → 订阅生效才允许;免费用户拒绝
//
// 对外提示: 「不存在」与「无权限」返回同一句话,不暴露资源是否存在,
//           避免别人拿接口当探测器去枚举订阅专属资源。
import type { Env, AccessPolicy } from './types';
import { getPlanState, peekAppConfig, ACCESS_POLICIES, isAccessPolicy } from './appconfig';

export interface ResourceLike {
  id: string;
  user_id: string;
  access?: string | null;
  is_public?: number | boolean;
}

// 统一对外话术:查不到与无权限完全一致
export const RESOURCE_UNAVAILABLE_MSG = '该邮箱不可用';

export function accessOf(resource: ResourceLike): AccessPolicy {
  if (resource.access && isAccessPolicy(resource.access)) return resource.access;
  // 兼容老数据:只有 is_public 镜像
  return resource.is_public === 1 || resource.is_public === true ? 'public' : 'private';
}

// 「别人能否使用某个策略为 policy 的资源」—— 归属者本人不经过这里
export async function canUseSharedResource(env: Env, userId: string, policy: AccessPolicy): Promise<boolean> {
  if (policy === 'public') return true;
  if (policy === 'subscriber') {
    const state = await getPlanState(env, userId);
    return state.active && peekAppConfig(env).plans[state.plan].use_subscriber_resources;
  }
  return false;
}

export interface MailAccountDecision {
  ok: boolean;
  account: Record<string, unknown> | null;
  access: AccessPolicy | null;
  is_own: boolean;
  // 内部诊断用,**不要**原样返回给前端
  reason: 'ok' | 'not_found' | 'private' | 'subscription_required';
}

export async function authorizeMailAccount<T extends Record<string, unknown> = Record<string, unknown>>(
  env: Env, userId: string, accountId: string,
): Promise<MailAccountDecision & { account: T | null }> {
  if (!accountId) return { ok: false, account: null, access: null, is_own: false, reason: 'not_found' };
  const row = await env.DB.prepare('SELECT * FROM mail_accounts WHERE id = ?')
    .bind(accountId).first<T>();
  if (!row) return { ok: false, account: null, access: null, is_own: false, reason: 'not_found' };
  const st = String((row as Record<string, unknown>).status || 'active');
  if (st === 'disabled' || st === 'invalid') {
    return { ok: false, account: null, access: null, is_own: false, reason: 'not_found' };
  }
  const access = accessOf(row as unknown as ResourceLike);
  if ((row as unknown as ResourceLike).user_id === userId) {
    return { ok: true, account: row, access, is_own: true, reason: 'ok' };
  }
  const usable = await canUseSharedResource(env, userId, access);
  if (!usable) {
    return {
      ok: false, account: null, access, is_own: false,
      reason: access === 'subscriber' ? 'subscription_required' : 'private',
    };
  }
  return { ok: true, account: row, access, is_own: false, reason: 'ok' };
}

// 读信权限: 邮箱归属者 / 管理员 可读整箱;
// 其他人只能读「投递到自己名下别名」的邮件 —— 即使邮箱是公开的,也看不到主邮箱直收与他人别名的邮件。
// 这是 v2 「公开邮箱被整箱读走」问题的收口点。
export async function canReadEmail(
  env: Env, user: { id: string; is_admin?: boolean }, email: { account_id: string; alias_id: string | null },
): Promise<boolean> {
  if (user.is_admin) return true;
  const acct = await env.DB.prepare('SELECT user_id FROM mail_accounts WHERE id = ?')
    .bind(email.account_id).first<{ user_id: string }>();
  if (!acct) return false;
  if (acct.user_id === user.id) return true;
  if (!email.alias_id) return false;
  const alias = await env.DB.prepare('SELECT user_id FROM user_aliases WHERE id = ?')
    .bind(email.alias_id).first<{ user_id: string }>();
  return alias?.user_id === user.id;
}

// 可出现在「可用列表」里的邮箱 id 集合: 自己的 + 公开免费的。
// subscriber 策略的资源**故意不在这里** —— 只能通过 lookup / 直接带 id 按需校验。
export async function listableMailAccountIds(env: Env, userId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT id FROM mail_accounts WHERE user_id = ? OR access = 'public' OR (access IS NULL AND is_public = 1)`
  ).bind(userId).all<{ id: string }>();
  return (results || []).map(r => r.id);
}

export { ACCESS_POLICIES };
