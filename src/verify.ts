// 托管目标健康检查(邮箱 / 域名)
//
// 设计原则:
//   · 纯业务逻辑,不 import 任何 Node 模块 —— IMAP 连接测试由 Node 运行时注入
//   · 检查失败 => 状态 invalid,立即停止收信(邮件归属和共享列表都会过滤)
//   · 检查恢复 => 自动回到 active,不需要管理员手工干预(管理员主动停用的除外)
//   · 状态发生 invalid 跃迁时写操作日志,并向管理员配置的 Webhook 推一条告警
import type { Env } from './types';
import * as db from './db';
import { peekAppConfig } from './appconfig';
import * as domains from './domains';

type ImapTester = (cfg: { host: string; port: number; username: string; password: string }) => Promise<true>;
let imapTester: ImapTester | null = null;
export function setVerifyImapTester(fn: ImapTester): void { imapTester = fn; }

export interface HostingVerifyResult {
  id: string;
  kind: 'mail_account' | 'domain';
  target: string;
  ok: boolean;
  reason: string;
  status: string;
  verified_at: string | null;
  last_checked_at: string;
}

async function notifyInvalid(env: Env, kind: string, target: string, reason: string): Promise<void> {
  const url = (peekAppConfig(env).verification.webhook_url || '').trim();
  if (!url) return;
  try {
    const ac = typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
      ? { signal: (AbortSignal as any).timeout(8000) as AbortSignal }
      : {};
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'hosting_target_invalid',
        kind, target, reason,
        site: peekAppConfig(env).site.name,
        at: new Date().toISOString(),
      }),
      ...ac,
    });
  } catch (e) {
    console.warn('[verify] 告警 Webhook 推送失败:', (e as Error).message);
  }
}

/** 手动或单个检查。force=true 时忽略检查间隔(管理员点「立即验证」) */
export async function verifyOne(
  env: Env, kind: 'mail_account' | 'domain', id: string, force = false,
): Promise<HostingVerifyResult | null> {
  const now = new Date().toISOString();
  if (kind === 'domain') {
    const all = await db.listAllDomains(env);
    const row = all.find(d => d.id === id);
    if (!row) return null;
    if (!force && row.status === 'disabled') return null;
    const check = await domains.checkDomainMx(env, row.domain);
    const wasInvalid = row.status === 'invalid';
    let status = row.status;
    if (check.ok) {
      if (row.status === 'pending' || wasInvalid) status = 'active';
    } else if (row.status !== 'disabled') {
      status = 'invalid';
    }
    await db.updateDomain(env, id, {
      status,
      checkedAt: now,
      mxVerifiedAt: check.ok ? now : row.mx_verified_at,
    });
    if (status === 'invalid' && !wasInvalid) {
      await db.addLog(env, row.user_id, row.username || '', row.domain, 'verify_domain_invalid',
        `域名健康检查失败,已停用: ${check.reason}`);
      void notifyInvalid(env, 'domain', row.domain, check.reason);
    }
    return {
      id, kind, target: row.domain, ok: check.ok, reason: check.reason,
      status, verified_at: check.ok ? now : row.mx_verified_at, last_checked_at: now,
    };
  }

  const accounts = await db.adminListAllAccounts(env);
  const row = accounts.find(a => a.id === id);
  if (!row) return null;
  if (!force && (row.status === 'disabled')) return null;
  let ok = true;
  let reason = '';
  if (row.provider === 'imap') {
    const cfg = await db.getImapAccountById(env, id);
    if (!cfg || !imapTester) { ok = false; reason = 'IMAP 连接配置缺失或验证器不可用'; }
    else {
      try {
        await imapTester({ host: cfg.host, port: cfg.port, username: cfg.username, password: cfg.password });
      } catch (e) {
        ok = false;
        reason = (e as Error).message || 'IMAP 登录失败';
      }
    }
  } else if (row.provider === 'forward') {
    ok = !!row.forward_address;
    reason = ok ? '' : '缺少专属转发地址';
  }
  const wasInvalid = row.status === 'invalid';
  let status: string = row.status || 'active';
  if (ok && wasInvalid) status = 'active';
  else if (!ok && status !== 'disabled') status = 'invalid';
  await db.updateMailAccountVerification(env, id, {
    status,
    checkedAt: now,
    verifiedAt: ok ? now : row.verified_at || null,
    error: ok ? null : reason.slice(0, 300),
  });
  if (status === 'invalid' && !wasInvalid) {
    await db.addLog(env, row.owner_id, row.owner_username || '', row.email, 'verify_mailbox_invalid',
      `邮箱健康检查失败,已停用: ${reason}`);
    void notifyInvalid(env, 'mail_account', row.email, reason);
  }
  return {
    id, kind, target: row.email, ok, reason, status,
    verified_at: ok ? now : (row as any).verified_at || null,
    last_checked_at: now,
  };
}

/** cron 批量检查:按管理员配置的间隔执行,失败不抛异常影响其他定时任务 */
export async function verifyHostingTargets(env: Env): Promise<{ checked: number; failed: number }> {
  const cfg = peekAppConfig(env).verification;
  if (!cfg.enabled) return { checked: 0, failed: 0 };
  const intervalMs = Math.max(0, Number(cfg.interval_minutes) || 0) * 60000;
  try {
    const last = Number((await env.KV.get('verify:last_run')) || 0) || 0;
    if (Date.now() - last < intervalMs) return { checked: 0, failed: 0 };
    await env.KV.put('verify:last_run', String(Date.now()));
  } catch { /* KV 不可用则本轮跳过,不影响业务 */ }

  const [accounts, domainRows] = await Promise.all([
    db.adminListAllAccounts(env), db.listAllDomains(env),
  ]);
  const targets: Array<{ kind: 'mail_account' | 'domain'; id: string }> = [
    ...accounts.filter(a => a.status !== 'disabled').map(a => ({ kind: 'mail_account' as const, id: a.id })),
    ...domainRows.filter(d => d.status !== 'disabled').map(d => ({ kind: 'domain' as const, id: d.id })),
  ];
  const results = await Promise.allSettled(targets.map(t => verifyOne(env, t.kind, t.id)));
  const failed = results.filter(r => r.status === 'fulfilled' && r.value && !r.value.ok).length;
  return { checked: targets.length, failed };
}
