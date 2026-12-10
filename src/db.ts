// D1 数据访问层 - 封装所有 SQL 操作
import type { Env, SafeUser, SafeMailAccount, MailAccountRaw, Alias, AliasStatus, Webhook, WebhookTarget, WebhookDelivery, UserAlias, EmailRow } from './types';
import { sha256, randomHex, maskToken, nowISO, buildAliasFull, decrypt, encrypt, splitEmail } from './utils';
import { planLimitsFor, aliasTtlMs, isUnsupportedAliasDomain } from './appconfig';
import { authorizeMailAccount, accessOf } from './authz';

const SESSION_TTL_DAYS = 7;
const LOG_RETENTION_DAYS = 30;
const LOG_MAX_RECORDS = 20000; // 日志最大记录数,超过则舍弃旧的

// ============ 多别名业务常量 ============
// ⚠ v3 起这两个常量**只用于老数据迁移**,运行时的别名数量上限 / 有效期一律按用户套餐走:
//   planLimitsFor(env, userId) + aliasTtlMs(limits)  (src/appconfig.ts,管理员后台可改)
// 以前写死在这里,导致改个数字就要提交 + 部署。
export const MAX_ACTIVE_ALIASES = 5;            // (仅迁移用)历史默认值
export const ALIAS_TTL_MS = 60 * 60 * 1000;     // (仅迁移用)历史默认值 1 小时
export const ALIAS_HISTORY_KEEP = 30;           // 非收藏别名最多保留条数(历史列表 3 页 x 10 条)
export const ALIAS_HISTORY_PAGE_SIZE = 10;

// ============ Schema 版本迁移 ============
// Cloudflare 自动部署只跑 wrangler deploy,不会执行 schema.sql,
// 因此这里做运行时的一次性迁移(用 KV 记录版本号,避免每次请求都跑 DDL)
// 注意: 每次新增列 / 表,必须 +1 本版本号,否则 ensureSchema 会因 KV 已记录旧版本而直接返回,
// 导致新迁移(如 users.google_client_id)在生产环境永远不执行。
// v8 (2026-09-02): webhook scope 语义重定义
//   alias_all → "整个邮箱" (推该邮箱下所有收信)
//   account   → "别名邮箱" (只推订阅者自己生成的、还活着的别名)
//   旧 alias_all 行为是「只别名」,新 alias_all 是「别名+主邮箱直收」 —— 超集语义可平滑兼容;
//   旧 account 行为是「只主邮箱直收」,新 account 是「只自己存活别名」 —— 语义改变,前端展示需提示。
// v9 (2026-09-02): webhook 推送实时化 + 邮件正文入库 + 账户上次登录
//   users.last_login: 每次登录写入时间戳,前端「基本信息」板块展示
//   emails.body_text: email.ts 入库时 minimal 解析 text/plain 存到这里(限 4KB)
//                     webhook push 直接读这字段做推送卡片,延迟从分钟级降到秒级
//                     同时修复了原 m.body/m.html 留空导致推送卡片永远显示「(无正文)」的问题
// v10 (v3 SaaS): 多租户化
//   users.plan / users.plan_expires_at : 用户套餐(free/pro),到期时间为空 = 不过期
//   mail_accounts.access               : 三态访问策略 private / public / subscriber,
//                                        is_public 沦为 access='public' 的兼容镜像
const SCHEMA_VERSION = '13';

export async function ensureSchema(env: Env): Promise<void> {
  try {
    const cur = await env.KV.get('schema_version');
    if (cur === SCHEMA_VERSION) return;
  } catch {
    return; // KV 不可用时不阻塞请求
  }

  const ddl: string[] = [
    // 多别名表:一个用户可同时拥有多个别名,支持收藏/过期/历史
    `CREATE TABLE IF NOT EXISTS user_aliases (
      id              TEXT PRIMARY KEY,
      user_id         TEXT NOT NULL,
      mail_account_id TEXT NOT NULL,
      label           TEXT NOT NULL,
      full            TEXT NOT NULL,
      is_favorite     INTEGER NOT NULL DEFAULT 0,
      status          TEXT NOT NULL DEFAULT 'active',
      expires_at      TEXT,
      last_used_at    TEXT NOT NULL,
      created_at      TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_user_aliases_unique
       ON user_aliases(user_id, full)`,
    `CREATE INDEX IF NOT EXISTS idx_user_aliases_user
       ON user_aliases(user_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_user_aliases_used
       ON user_aliases(user_id, last_used_at)`,
  ];
  for (const sql of ddl) {
    try { await env.DB.prepare(sql).run(); } catch { /* 已存在则忽略 */ }
  }

  // webhooks 增加推送格式字段(旧库无此列,失败即说明已存在)
  try {
    await env.DB.prepare(`ALTER TABLE webhooks ADD COLUMN format TEXT NOT NULL DEFAULT 'card'`).run();
  } catch { /* 列已存在 */ }

  // ===== v2 (2026-09) 一订阅多邮箱: webhook_targets 多对多表 =====
  // 历史结构用单 webhooks.mail_account_id + scope,这里改成多对多关联表,
  // 旧 webhooks 表里的 mail_account_id/scope/target_alias 三列保留为兼容字段,
  // 旧数据未迁时由 listWebhooks() 做 fallback 单元素 targets。
  //
  // 旧列清理放在最后(见下方「回填 -> 清理」顺序),这里不提前 DROP。
  const webhookTargetsDdl: string[] = [
    `CREATE TABLE IF NOT EXISTS webhook_targets (
      webhook_id      TEXT NOT NULL,
      mail_account_id TEXT NOT NULL,
      scope           TEXT NOT NULL DEFAULT 'alias_all',
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (webhook_id, mail_account_id),
      FOREIGN KEY (webhook_id) REFERENCES webhooks(id) ON DELETE CASCADE,
      FOREIGN KEY (mail_account_id) REFERENCES mail_accounts(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_webhook_targets_account ON webhook_targets(mail_account_id)`,
  ];
  for (const sql of webhookTargetsDdl) {
    try { await env.DB.prepare(sql).run(); } catch { /* 已存在 */ }
  }

  // 旧订阅数据回填:老库每条 webhook 只有一个 mail_account_id + scope,
  // 迁成 webhook_targets 一行。必须在 DROP COLUMN 之前做,否则老数据丢失。
  // 幂等(INSERT OR IGNORE),重复执行无副作用。
  // 新库没有这些旧列;先探测再执行,否则每次启动都会在日志里刷三条 "no such column"。
  if (await hasLegacyWebhookAccountColumn(env)) {
    try {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO webhook_targets(webhook_id, mail_account_id, scope)
         SELECT id, mail_account_id, COALESCE(NULLIF(scope,''), 'alias_all')
           FROM webhooks
          WHERE mail_account_id IS NOT NULL AND mail_account_id != ''`
      ).run();
    } catch { /* 旧列已不存在或表已清理,忽略 */ }
  }

  // 老订阅若落到了已被删除的邮箱上(外键失效行),回填后 targets 仍为空,
  // 前端会显示为「未选择邮箱」。这里不做额外处理,交给用户在界面上重新勾选。

  // 回填完成后再尝试清理老列:它们带 NOT NULL + FOREIGN KEY,会阻止新结构 INSERT。
  // SQLite 3.35+ 支持 DROP COLUMN;D1 若不支持就忽略 —— createWebhookWithTargets()
  // 已能兼容老结构(写入真实存在的 mail_account_id),不影响功能。
  if (await hasLegacyWebhookAccountColumn(env)) {
    for (const dropSql of [
      'DROP COLUMN mail_account_id',
      'DROP COLUMN scope',
      'DROP COLUMN target_alias',
    ]) {
      try { await env.DB.prepare(`ALTER TABLE webhooks ${dropSql}`).run(); }
      catch { /* 老 D1 不支持 DROP COLUMN 或列不存在,忽略 */ }
    }
  }

  // mail_accounts 增加 IMAP(应用密码)绑定字段(旧库无此列,失败即说明已存在)
  // 全部可空: OAuth 账号不受影响; IMAP 账号用前四项, access_token 等留空字符串
  for (const col of [
    'ALTER TABLE mail_accounts ADD COLUMN imap_host TEXT',
    'ALTER TABLE mail_accounts ADD COLUMN imap_port INTEGER',
    'ALTER TABLE mail_accounts ADD COLUMN imap_user TEXT',
    'ALTER TABLE mail_accounts ADD COLUMN imap_pass TEXT',
  ]) {
    try { await env.DB.prepare(col).run(); } catch { /* 列已存在 */ }
  }

  // users 表增加 per-user Google OAuth 凭据(每个用户自行填写,与系统设置完全解耦)
  // 这样普通用户在「绑定 Gmail」弹窗内即可填写 / 修改自己的 Client ID / Secret,
  // 不会因一次填错而被全局配置卡死,也无需进入系统设置
  for (const col of [
    'ALTER TABLE users ADD COLUMN google_client_id TEXT',
    'ALTER TABLE users ADD COLUMN google_client_secret TEXT',
  ]) {
    try { await env.DB.prepare(col).run(); } catch { /* 列已存在 */ }
  }

  // mail_accounts 增加「别名规则模板」(per-account 别名生成规则,支持 {local}/{domain}/{label})
  // 不同邮箱服务商别名形式不同: 微软 / 2925 用加号,部分自建域名用 catch-all;
  // 该列允许每个绑定账号单独配置,打破此前全局硬编码 "+" 的限制。
  try {
    await env.DB.prepare('ALTER TABLE mail_accounts ADD COLUMN alias_template TEXT').run();
  } catch { /* 列已存在 */ }

  // mail_accounts 增加「用户备注」列(编辑弹窗里给邮箱加备注用,如"工作邮箱/主收信箱")
  try {
    await env.DB.prepare('ALTER TABLE mail_accounts ADD COLUMN notes TEXT').run();
  } catch { /* 列已存在 */ }

  // ===== v2: 邮件转发聚合所需字段/表 =====
  // forward_address: 该邮箱的「专属转发地址」。用户在原邮箱(Gmail/Outlook/QQ等)里把邮件
  //   自动转发到这个地址,系统凭信封收件人即可判定邮件归属哪个邮箱。
  // supports_alias: 该邮箱是否支持别名。默认 0(不支持)—— 不支持时只能直接选中该邮箱,
  //   不能生成别名;置 1 后才允许按 alias_template 生成别名。
  for (const col of [
    'ALTER TABLE mail_accounts ADD COLUMN forward_address TEXT',
    'ALTER TABLE mail_accounts ADD COLUMN supports_alias INTEGER NOT NULL DEFAULT 0',
  ]) {
    try { await env.DB.prepare(col).run(); } catch { /* 列已存在 */ }
  }
  // forward_address 不再要求唯一(所有邮箱共用统一地址 alle@域名),改为普通索引
  try {
    await env.DB.prepare('DROP INDEX IF EXISTS idx_mail_accounts_forward').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_mail_accounts_forward ON mail_accounts(forward_address)').run();
  } catch { /* 已存在或无权限 */ }

  // 同时确保 users 表的 google_client_id/secret 列已存在(旧部署可能因 SCHEMA_VERSION 早退而未执行)
  try {
    await env.DB.prepare('ALTER TABLE users ADD COLUMN google_client_id TEXT').run();
  } catch { /* 列已存在 */ }
  try {
    await env.DB.prepare('ALTER TABLE users ADD COLUMN google_client_secret TEXT').run();
  } catch { /* 列已存在 */ }

  // emails: 已接收邮件。只存「元数据 + R2 对象 key」,不存正文 —— 正文/附件由前端
  // 下载 raw 后用 postal-mime 在浏览器解析,避免 Worker 解析 MIME 超出免费套餐 10ms CPU。
  const emailDdl: string[] = [
    `CREATE TABLE IF NOT EXISTS emails (
      id              TEXT PRIMARY KEY,
      account_id      TEXT NOT NULL,
      alias_id        TEXT,
      message_id      TEXT,
      subject         TEXT,
      from_name       TEXT,
      from_address    TEXT,
      delivered_to    TEXT,
      recipient       TEXT,
      cc              TEXT,
      sent_at         INTEGER NOT NULL DEFAULT 0,
      size            INTEGER NOT NULL DEFAULT 0,
      raw_key         TEXT,
      has_attachments INTEGER NOT NULL DEFAULT 0,
      read            INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_emails_account_sent ON emails(account_id, sent_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_emails_alias_sent ON emails(alias_id, sent_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_emails_account_read ON emails(account_id, read)`,
  ];
  for (const sql of emailDdl) {
    try { await env.DB.prepare(sql).run(); } catch { /* 已存在则忽略 */ }
  }

  // ===== v9: 实时推送 + 正文入库 + 上次登录 =====
  // users.last_login: 登录时间戳(ISO),前端基本信息板块展示;login 后写
  try {
    await env.DB.prepare('ALTER TABLE users ADD COLUMN last_login TEXT').run();
  } catch { /* 列已存在 */ }
  // emails.body_text: text/plain 解析后的正文(限 ~4KB);webhook push 直接读
  // emails.body_status: 0=未解析/跳过 1=成功 -1=解析失败(raw 拉取或 MIME 不识别)
  for (const col of [
    'ALTER TABLE emails ADD COLUMN body_text TEXT',
    'ALTER TABLE emails ADD COLUMN body_status INTEGER NOT NULL DEFAULT 0',
  ]) {
    try { await env.DB.prepare(col).run(); } catch { /* 列已存在 */ }
  }

  // 迁移旧版单别名数据 -> user_aliases(给 1 小时有效期,避免一升级就全部过期)
  // 注意:时间统一用 JS 生成的 ISO 字符串,不能用 SQLite 的 datetime('now')(格式不同会导致比较失效)
  try {
    const iso = nowISO();
    const exp = new Date(Date.now() + ALIAS_TTL_MS).toISOString();
    await env.DB.prepare(
      `INSERT OR IGNORE INTO user_aliases
         (id, user_id, mail_account_id, label, full, is_favorite, status, expires_at, last_used_at, created_at)
       SELECT lower(hex(randomblob(6))), a.user_id, a.mail_account_id, a.label, a.full, 0, 'active',
              ?, ?, ?
       FROM aliases a`
    ).bind(exp, iso, iso).run();
  } catch { /* 旧表不存在则跳过 */ }

  // ===== v10: SaaS 多租户 —— 用户套餐 + 邮箱三态访问策略 =====
  for (const col of [
    'ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT \'free\'',
    'ALTER TABLE users ADD COLUMN plan_expires_at TEXT',
    'ALTER TABLE mail_accounts ADD COLUMN access TEXT NOT NULL DEFAULT \'private\'',
    'CREATE INDEX IF NOT EXISTS idx_mail_accounts_access ON mail_accounts(access)',
  ]) {
    try { await env.DB.prepare(col).run(); } catch { /* 列/索引已存在 */ }
  }
  // 老数据:原来 is_public=1 的邮箱 → public,其余 private
  try {
    await env.DB.prepare(
      `UPDATE mail_accounts SET access = 'public' WHERE is_public = 1 AND access <> 'public'`
    ).run();
  } catch { /* ignore */ }

  // ===== v11: 订单 / 支付回调去重 / 托管域名 / 已保存的共享邮箱 =====
  for (const ddl of [
    `CREATE TABLE IF NOT EXISTS orders (
      id                TEXT PRIMARY KEY,
      user_id           TEXT NOT NULL,
      period            TEXT NOT NULL,             -- month | year
      waffo_order_id    TEXT UNIQUE,
      waffo_product_id  TEXT,
      amount            TEXT,
      currency          TEXT,
      status            TEXT NOT NULL DEFAULT 'created',  -- created | paid | canceled | refunded | past_due
      created_at        TEXT NOT NULL,
      paid_at           TEXT,
      expires_at        TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS waffo_events (
      id          TEXT PRIMARY KEY,                -- 平台投递记录 id,用于幂等去重
      event_type  TEXT,
      order_id    TEXT,
      user_id     TEXT,
      result      TEXT,
      created_at  TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS domains (
      id               TEXT PRIMARY KEY,
      user_id          TEXT NOT NULL,
      domain           TEXT NOT NULL UNIQUE,
      mail_account_id  TEXT NOT NULL,              -- 对应的 catch-all 邮箱(provider = 'domain')
      status           TEXT NOT NULL DEFAULT 'pending',  -- pending(待 MX 生效) | active | disabled(管理员停用)
      access           TEXT NOT NULL DEFAULT 'private',
      mx_verified_at   TEXT,
      last_checked_at  TEXT,
      created_at       TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_domains_user ON domains(user_id)`,
    `CREATE TABLE IF NOT EXISTS mail_account_saves (
      user_id          TEXT NOT NULL,
      mail_account_id  TEXT NOT NULL,
      created_at       TEXT NOT NULL,
      PRIMARY KEY(user_id, mail_account_id)
    )`,
  ]) {
    try { await env.DB.prepare(ddl).run(); } catch { /* 已存在 */ }
  }

  // ===== v12: 托管目标统一状态 / 定期验证 =====
  // status: active(可用) | disabled(管理员停用) | invalid(验证失败,自动停用)
  for (const col of [
    `ALTER TABLE mail_accounts ADD COLUMN status TEXT NOT NULL DEFAULT 'active'`,
    'ALTER TABLE mail_accounts ADD COLUMN verified_at TEXT',
    'ALTER TABLE mail_accounts ADD COLUMN last_checked_at TEXT',
    'ALTER TABLE mail_accounts ADD COLUMN last_check_error TEXT',
    'CREATE INDEX IF NOT EXISTS idx_mail_accounts_status ON mail_accounts(status)',
  ]) {
    try { await env.DB.prepare(col).run(); } catch { /* 列/索引已存在 */ }
  }

  // ===== v13: 订单结账会话信息(用于续付 + 状态同步) =====
  // create-session 只返回 sessionId / checkoutUrl / expiresAt,不返回平台订单号;
  // 之前没保存这些,导致待支付订单既无法续付、也无法主动同步状态。
  for (const col of [
    'ALTER TABLE orders ADD COLUMN checkout_url TEXT',
    'ALTER TABLE orders ADD COLUMN checkout_session_id TEXT',
    'ALTER TABLE orders ADD COLUMN checkout_expires_at TEXT',
  ]) {
    try { await env.DB.prepare(col).run(); } catch { /* 列已存在 */ }
  }

  try {
    await env.KV.put('schema_version', SCHEMA_VERSION);
  } catch { /* ignore */ }
}

// ============ 转换函数 (DB 行 -> 安全对象) ============
interface UserRow {
  id: string; username: string; password: string; api_key: string;
  is_admin: number; disabled: number; created_at: string;
  last_login?: string | null;
}
interface MailAccountRow {
  id: string; user_id: string; provider: string; email: string;
  access_token: string; refresh_token: string; token_expires_at: string;
  is_public: number; created_at: string;
  imap_host?: string | null; imap_port?: number | null;
  imap_user?: string | null; imap_pass?: string | null;
  alias_template?: string | null;
  notes?: string | null;
  // v2: 专属转发地址 / 是否支持别名
  forward_address?: string | null;
  supports_alias?: number | null;
  // v3: 三态访问策略(迁移后一定有;类型上保持可选是为了兼容迁移中途的读取)
  access?: string | null;
  // v12: 托管状态 / 健康检查
  status?: string | null;
  verified_at?: string | null;
  last_checked_at?: string | null;
  last_check_error?: string | null;
}
interface AliasRow {
  user_id: string; mail_account_id: string; label: string;
  full: string; updated_at: string;
}
interface SessionRow { token: string; user_id: string; expires_at: string; }
interface LogRow {
  id: number; user_id: string; username: string; target: string;
  action: string; detail: string; created_at: string;
}
interface WebhookRow {
  id: string; user_id: string;
  url: string; secret: string | null; events: string; is_active: number; created_at: string;
  format?: string | null;
}
// webhook_targets 关联行(内部用)
interface WebhookTargetJoinRow {
  webhook_id: string;
  mail_account_id: string;
  scope: string;
  // JOIN mail_accounts + users 带回展示信息
  mail_account_email: string;
  mail_account_provider: string;
  owner_id: string;
  owner_username: string;
}
// 历史兼容:webhooks 表里旧列 mail_account_id / scope(/ target_alias) —
// 仅当 webhook_targets 表里查不到该 webhook_id 时做 fallback 读取。
interface WebhookLegacyRow {
  mail_account_id: string | null;
  scope: string | null;
  target_alias: string | null;
}
interface UserAliasRow {
  id: string; user_id: string; mail_account_id: string; label: string; full: string;
  is_favorite: number; status: string; expires_at: string | null; last_used_at: string; created_at: string;
}

// 安全邮箱账号(脱敏)
function toSafeMailAccount(row: MailAccountRow): SafeMailAccount {
  const provider = row.provider as 'gmail' | 'outlook' | 'imap';
  return {
    id: row.id,
    provider,
    email: row.email,
    is_public: row.is_public === 1,
    access: accessOf(row),
    created_at: row.created_at,
    // IMAP(应用密码)绑定: 有密文即视为已配置,但绝不回显明文/密文
    token_masked: provider === 'imap'
      ? (row.imap_pass ? '应用密码' : '')
      : maskToken(row.access_token || ''),
    // 别名规则模板 / 备注 / IMAP 连接(供前端编辑弹窗预填;不含密码)
    alias_template: row.alias_template || null,
    notes: row.notes || '',
    // v2: 专属转发地址(用户在原邮箱设置转发到该地址) + 是否支持别名
    forward_address: row.forward_address || null,
    supports_alias: row.supports_alias === 1,
    imap_host: row.imap_host || null,
    imap_port: row.imap_port || null,
    status: row.status || 'active',
    verified_at: row.verified_at || null,
    last_checked_at: row.last_checked_at || null,
    last_check_error: row.last_check_error || null,
  };
}

// 完整用户(含邮箱账号 + 别名) - 脱敏版本
async function toSafeUser(env: Env, row: UserRow): Promise<SafeUser> {
  const accounts = await env.DB.prepare(
    'SELECT * FROM mail_accounts WHERE user_id = ? ORDER BY created_at'
  ).bind(row.id).all<MailAccountRow>();

  // 主别名:优先取 user_aliases 中生效的第一个,没有则回退旧 aliases 表(平滑过渡)
  const activeRow = await env.DB.prepare(
    `SELECT ua.*, ma.email, ma.provider
       FROM user_aliases ua JOIN mail_accounts ma ON ma.id = ua.mail_account_id
      WHERE ua.user_id = ? AND ua.status = 'active'
      ORDER BY ua.is_favorite DESC, ua.last_used_at DESC LIMIT 1`
  ).bind(row.id).first<UserAliasRow & { email: string; provider: string }>();

  let alias: Alias | null = null;
  if (activeRow) {
    alias = {
      mail_account_id: activeRow.mail_account_id,
      label: activeRow.label,
      full: activeRow.full,
      updated_at: activeRow.last_used_at,
    };
  } else {
    const aliasRow = await env.DB.prepare(
      'SELECT * FROM aliases WHERE user_id = ?'
    ).bind(row.id).first<AliasRow>();
    if (aliasRow) {
      alias = {
        mail_account_id: aliasRow.mail_account_id,
        label: aliasRow.label,
        full: aliasRow.full,
        updated_at: aliasRow.updated_at,
      };
    }
  }

  const cntRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM user_aliases WHERE user_id = ? AND status = 'active'`
  ).bind(row.id).first<{ cnt: number }>();

  return {
    id: row.id,
    username: row.username,
    api_key: row.api_key,
    is_admin: row.is_admin === 1,
    disabled: row.disabled === 1,
    mail_accounts: (accounts.results || []).map(toSafeMailAccount),
    alias,
    active_alias_count: cntRow?.cnt || 0,
    created_at: row.created_at,
    last_login: row.last_login || null,
    // v3: 套餐信息。plan_active 由服务端算好(管理员恒为 true)。
    plan: (row as UserRow & { plan?: string | null }).plan === 'pro' ? 'pro' : 'free',
    plan_expires_at: (row as UserRow & { plan_expires_at?: string | null }).plan_expires_at || null,
    plan_active: row.is_admin === 1 || (
      (row as UserRow & { plan?: string | null }).plan === 'pro'
      && planNotExpired((row as UserRow & { plan_expires_at?: string | null }).plan_expires_at)
    ),
  };
}

function planNotExpired(iso: string | null | undefined): boolean {
  if (!iso) return true;
  const t = new Date(iso).getTime();
  return !Number.isNaN(t) && t > Date.now();
}

// ============ 初始化(默认管理员) ============
export async function initDB(env: Env): Promise<void> {
  const exists = await env.DB.prepare('SELECT id FROM users WHERE username = ?')
    .bind(env.ADMIN_USERNAME).first<{ id: string }>();
  if (exists) return;
  const id = randomHex(4);
  const password = await sha256(env.ADMIN_PASSWORD);
  const apiKey = randomHex(16);
  await env.DB.prepare(
    'INSERT INTO users(id, username, password, api_key, is_admin) VALUES(?,?,?,?,1)'
  ).bind(id, env.ADMIN_USERNAME, password, apiKey).run();
}

// ============ 用户 CRUD ============
export async function getUserById(env: Env, userId: string): Promise<SafeUser | null> {
  const row = await env.DB.prepare('SELECT * FROM users WHERE id = ?')
    .bind(userId).first<UserRow>();
  return row ? toSafeUser(env, row) : null;
}

// ---- 轻量用户查询(热路径优化) ----
// toSafeUser() 内部有 3 次关联查询(mail_accounts / 主别名 / 别名计数),
// 每个请求都跑会显著拖慢响应。绝大多数接口其实只需要 id / username / is_admin,
// 因此这里提供一个不带关联数据的版本,并加 isolate 级内存缓存。
export interface BasicUser {
  id: string;
  username: string;
  is_admin: boolean;
  disabled: boolean;
  created_at: string;
  last_login?: string | null;
  plan: 'free' | 'pro';
  plan_expires_at: string | null;
  plan_active: boolean;
}

const userCache = new Map<string, { user: BasicUser; ts: number }>();
const USER_CACHE_TTL = 30_000; // 30 秒

export async function getUserBasic(env: Env, userId: string): Promise<BasicUser | null> {
  const hit = userCache.get(userId);
  if (hit && Date.now() - hit.ts < USER_CACHE_TTL) return hit.user;
  const row = await env.DB.prepare(
    'SELECT id, username, is_admin, disabled, created_at, last_login, plan, plan_expires_at FROM users WHERE id = ?'
  ).bind(userId).first<{ id: string; username: string; is_admin: number; disabled: number; created_at: string; last_login?: string | null; plan?: string | null; plan_expires_at?: string | null }>();
  if (!row) return null;
  const user: BasicUser = {
    id: row.id,
    username: row.username,
    is_admin: row.is_admin === 1,
    disabled: row.disabled === 1,
    created_at: row.created_at,
    last_login: row.last_login || null,
    plan: row.plan === 'pro' ? 'pro' : 'free',
    plan_expires_at: row.plan_expires_at || null,
    plan_active: row.is_admin === 1 || (row.plan === 'pro' && planNotExpired(row.plan_expires_at)),
  };
  userCache.set(userId, { user, ts: Date.now() });
  return user;
}

// 用户信息变更后调用,避免读到旧缓存
export function invalidateUserCache(userId: string): void {
  userCache.delete(userId);
}

export async function getUserByUsername(env: Env, username: string): Promise<UserRow | null> {
  return env.DB.prepare('SELECT * FROM users WHERE username = ?')
    .bind(username).first<UserRow>();
}

export async function getUserByApiKey(env: Env, apiKey: string): Promise<SafeUser | null> {
  const row = await env.DB.prepare('SELECT * FROM users WHERE api_key = ?')
    .bind(apiKey).first<UserRow>();
  return row ? toSafeUser(env, row) : null;
}

export async function getUserRawByApiKey(env: Env, apiKey: string): Promise<UserRow | null> {
  return env.DB.prepare('SELECT * FROM users WHERE api_key = ?')
    .bind(apiKey).first<UserRow>();
}

export async function listUsers(env: Env): Promise<SafeUser[]> {
  const { results } = await env.DB.prepare('SELECT * FROM users ORDER BY created_at').all<UserRow>();
  return Promise.all((results || []).map(r => toSafeUser(env, r)));
}

export async function createUser(env: Env, username: string, password: string, isAdmin = false): Promise<SafeUser | null> {
  const existing = await getUserByUsername(env, username);
  if (existing) return null;
  const id = randomHex(4);
  const hashed = await sha256(password);
  const apiKey = randomHex(16);
  await env.DB.prepare(
    'INSERT INTO users(id, username, password, api_key, is_admin) VALUES(?,?,?,?,?)'
  ).bind(id, username, hashed, apiKey, isAdmin ? 1 : 0).run();
  return getUserById(env, id);
}

// 更新用户: 支持用户名/密码/管理员/禁用状态 (管理员编辑功能)
export async function updateUser(env: Env, userId: string, opts: {
  username?: string; password?: string; isAdmin?: boolean; disabled?: boolean;
}): Promise<SafeUser | null> {
  if (opts.username !== undefined) {
    await env.DB.prepare('UPDATE users SET username = ? WHERE id = ?')
      .bind(opts.username, userId).run();
  }
  if (opts.password !== undefined) {
    const hashed = await sha256(opts.password);
    await env.DB.prepare('UPDATE users SET password = ? WHERE id = ?')
      .bind(hashed, userId).run();
  }
  if (opts.isAdmin !== undefined) {
    await env.DB.prepare('UPDATE users SET is_admin = ? WHERE id = ?')
      .bind(opts.isAdmin ? 1 : 0, userId).run();
  }
  if (opts.disabled !== undefined) {
    await env.DB.prepare('UPDATE users SET disabled = ? WHERE id = ?')
      .bind(opts.disabled ? 1 : 0, userId).run();
  }
  invalidateUserCache(userId);
  return getUserById(env, userId);
}

// v3: 管理员设置用户套餐。expiresAt 为 null = 不过期(手动授予)。
// 这就是「我可自定义设置某个用户是否要付费订阅」的入口;Waffo 支付回调最终也落到这里。
export async function setUserPlan(
  env: Env, userId: string, plan: 'free' | 'pro', expiresAt: string | null,
): Promise<SafeUser | null> {
  if (expiresAt) {
    const t = new Date(expiresAt).getTime();
    if (Number.isNaN(t)) throw new Error('到期时间格式无效');
    expiresAt = new Date(t).toISOString();
  }
  await env.DB.prepare('UPDATE users SET plan = ?, plan_expires_at = ? WHERE id = ?')
    .bind(plan, plan === 'pro' ? expiresAt : null, userId).run();
  invalidateUserCache(userId);
  return getUserById(env, userId);
}

export async function deleteUser(env: Env, userId: string): Promise<boolean> {
  if (userId === 'admin') return false;
  const r = await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
  return r.meta.changes > 0;
}

export async function regenerateApiKey(env: Env, userId: string): Promise<SafeUser | null> {
  const apiKey = randomHex(16);
  await env.DB.prepare('UPDATE users SET api_key = ? WHERE id = ?')
    .bind(apiKey, userId).run();
  return getUserById(env, userId);
}

// 更新用户最后登录时间(每次 authLogin 成功后调用)
export async function touchLastLogin(env: Env, userId: string): Promise<void> {
  try {
    await env.DB.prepare('UPDATE users SET last_login = ? WHERE id = ?')
      .bind(new Date().toISOString(), userId).run();
    invalidateUserCache(userId);
  } catch { /* 旧部署无 last_login 列时失败一次,不影响登录主流程 */ }
}

// ============ Session ============
export async function createSession(env: Env, userId: string): Promise<string> {
  const token = randomHex(24);
  const expires = new Date(Date.now() + SESSION_TTL_DAYS * 86400 * 1000).toISOString();
  await env.DB.prepare(
    'INSERT INTO sessions(token, user_id, expires_at) VALUES(?,?,?)'
  ).bind(token, userId, expires).run();
  // KV 缓存加速校验
  await env.KV.put(`sess:${token}`, userId, { expirationTtl: SESSION_TTL_DAYS * 86400 });
  return token;
}

export async function getSessionUser(env: Env, token: string): Promise<SafeUser | null> {
  if (!token) return null;
  // KV 优先
  const cachedUserId = await env.KV.get(`sess:${token}`);
  let userId = cachedUserId;
  if (!userId) {
    const row = await env.DB.prepare(
      'SELECT * FROM sessions WHERE token = ? AND expires_at > ?'
    ).bind(token, nowISO()).first<SessionRow>();
    if (!row) return null;
    userId = row.user_id;
  }
  const user = await getUserById(env, userId);
  if (!user) {
    // 用户已被删除,清掉 session
    await env.KV.delete(`sess:${token}`);
    await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
  }
  return user;
}

// 热路径最轻量版:只把 session 解析成 userId,不做用户表查询。
// KV 未命中时查一次 D1 并回填 KV(与会话有效期一致),后续请求即可零 D1 命中。
export async function getSessionUserId(env: Env, token: string): Promise<string | null> {
  if (!token) return null;
  const cachedUserId = await env.KV.get(`sess:${token}`);
  if (cachedUserId) return cachedUserId;
  const row = await env.DB.prepare(
    'SELECT user_id FROM sessions WHERE token = ? AND expires_at > ?'
  ).bind(token, nowISO()).first<{ user_id: string }>();
  if (!row) return null;
  await env.KV.put(`sess:${token}`, row.user_id, { expirationTtl: SESSION_TTL_DAYS * 86400 });
  return row.user_id;
}

export async function deleteSession(env: Env, token: string): Promise<void> {
  await env.KV.delete(`sess:${token}`);
  await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
}

// ============ 邮箱账号 ============
export async function listMailAccounts(env: Env, userId: string): Promise<SafeMailAccount[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM mail_accounts WHERE user_id = ? ORDER BY created_at'
  ).bind(userId).all<MailAccountRow>();
  return (results || []).map(toSafeMailAccount);
}

// 「用户能不能用这个邮箱」的唯一入口 —— 内部走 src/authz.ts:
//   自己的 / 公开免费的 → 可用;仅订阅用户的 → 订阅生效才可用;别人的私有邮箱 → null。
// ⚠ 不要再在别处写 `OR is_public = 1` 就地判定。
export async function getMailAccountRaw(env: Env, userId: string, accountId: string): Promise<MailAccountRaw | null> {
  const d = await authorizeMailAccount(env, userId, accountId);
  if (!d.ok || !d.account) return null;
  return d.account as unknown as MailAccountRaw;
}

export async function getMailAccountById(env: Env, accountId: string): Promise<MailAccountRaw | null> {
  const row = await env.DB.prepare('SELECT * FROM mail_accounts WHERE id = ?')
    .bind(accountId).first<MailAccountRow>();
  return row ? (row as unknown as MailAccountRaw) : null;
}

// 按 user + provider + email 查询(用于 OAuth 重新授权时 upsert,避免重复绑定)
export async function getMailAccountByUserAndEmail(env: Env, userId: string, provider: string, email: string): Promise<MailAccountRow | null> {
  return env.DB.prepare(
    'SELECT * FROM mail_accounts WHERE user_id = ? AND provider = ? AND email = ?'
  ).bind(userId, provider, email).first<MailAccountRow>();
}

// 列出用户可用的邮箱(自己的 + 公开免费的 + 订阅生效时的「仅订阅用户」邮箱),不含 token。
// v3 收口:共享邮箱在「创建别名」时直接可选,不再需要用户手动「查找 / 保存」。
// 因此订阅专属邮箱也进这个列表 —— 但**每一个**都逐个过 authz:
//   免费用户/订阅过期 → authorizeMailAccount 返回 ok=false,自动剔除;
//   策略已改回 private 的 → 同样剔除。看不到就是看不到,不暴露存在性。
export async function listAvailableAccounts(env: Env, userId: string): Promise<Array<SafeMailAccount & { owner: string; is_own: boolean }>> {
  const { results } = await env.DB.prepare(
    `SELECT ma.*, u.username AS owner_name, u.id AS owner_id
     FROM mail_accounts ma JOIN users u ON ma.user_id = u.id
     WHERE COALESCE(ma.status, 'active') = 'active'
       AND (ma.user_id = ? OR ma.access = 'public' OR (ma.access IS NULL AND ma.is_public = 1)
     OR ma.access = 'subscriber'
     OR ma.id IN (SELECT mail_account_id FROM mail_account_saves WHERE user_id = ?))
     ORDER BY ma.created_at`
  ).bind(userId, userId).all<MailAccountRow & { owner_name: string; owner_id: string }>();
  // 所有共享邮箱逐个过 authz:private 剔除、订阅过期的看不到 subscriber、失效邮箱剔除。
  const out: Array<SafeMailAccount & { owner: string; is_own: boolean }> = [];
  for (const r of results || []) {
    const shared = r.owner_id !== userId && r.access !== 'public' && !(r.access === null && r.is_public === 1);
    if (shared) {
      const d = await authorizeMailAccount(env, userId, r.id);
      if (!d.ok) continue;
    }
    out.push({ ...toSafeMailAccount(r), owner: r.owner_name, is_own: r.owner_id === userId });
  }
  return out;
}

// 管理员:列出所有
export async function adminListAllAccounts(env: Env): Promise<Array<SafeMailAccount & { owner_id: string; owner_username: string }>> {
  const { results } = await env.DB.prepare(
    `SELECT ma.*, u.username AS owner_name, u.id AS owner_id
     FROM mail_accounts ma JOIN users u ON ma.user_id = u.id
     ORDER BY u.username, ma.created_at`
  ).all<MailAccountRow & { owner_name: string; owner_id: string }>();
  return (results || []).map(r => ({
    ...toSafeMailAccount(r),
    owner_id: r.owner_id,
    owner_username: r.owner_name,
  }));
}

// 新增账号(OAuth 绑定后调用)
export async function addMailAccount(
  env: Env, userId: string, provider: 'gmail' | 'outlook', email: string,
  accessToken: string, refreshToken: string, expiresAt: string, isPublic = false,
  aliasTemplate?: string | null
): Promise<void> {
  const prefix = provider === 'gmail' ? 'g' : 'm';
  const id = prefix + randomHex(4);
  // Gmail / Outlook 原生支持加号别名,OAuth 托管后默认开启,无需用户再去设置里打开
  await env.DB.prepare(
    `INSERT INTO mail_accounts(id, user_id, provider, email, access_token, refresh_token, token_expires_at, is_public, supports_alias, alias_template)
     VALUES(?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    id, userId, provider, email, accessToken, refreshToken, expiresAt,
    isPublic ? 1 : 0, 1, aliasTemplate || '{local}+{label}@{domain}',
  ).run();
}

export async function updateMailAccountToken(
  env: Env, accountId: string, accessToken: string, refreshToken: string, expiresAt: string
): Promise<void> {
  await env.DB.prepare(
    'UPDATE mail_accounts SET access_token = ?, refresh_token = ?, token_expires_at = ? WHERE id = ?'
  ).bind(accessToken, refreshToken, expiresAt, accountId).run();
}

// ============ IMAP(应用密码)绑定 ============
// 解密后的 IMAP 连接配置(内部使用)
export interface ImapConfig {
  id: string;
  user_id: string;
  email: string;
  host: string;
  port: number;
  username: string;
  password: string;      // 已解密
  is_public: boolean;
}

// 新增或更新 IMAP 账号(按 user_id + provider('imap') + email upsert)
// imap_pass 为已加密字符串; access_token/refresh_token/token_expires_at 对 IMAP 无意义,留空
// aliasTemplate: 该账号的别名生成规则(留空则用默认加号形式)
export async function addImapAccount(
  env: Env, userId: string, email: string,
  imapHost: string, imapPort: number, imapUser: string, encPass: string, isPublic = false,
  aliasTemplate?: string | null
): Promise<string> {
  const existing = await env.DB.prepare(
    'SELECT * FROM mail_accounts WHERE user_id = ? AND provider = ? AND email = ?'
  ).bind(userId, 'imap', email).first<MailAccountRow>();
  if (existing) {
    await env.DB.prepare(
      `UPDATE mail_accounts
          SET imap_host = ?, imap_port = ?, imap_user = ?, imap_pass = ?, is_public = ?, alias_template = ?
        WHERE id = ?`
    ).bind(imapHost, imapPort, imapUser, encPass, isPublic ? 1 : 0, aliasTemplate || null, existing.id).run();
    return existing.id;
  }
  const id = 'i' + randomHex(4);
  await env.DB.prepare(
    `INSERT INTO mail_accounts
       (id, user_id, provider, email, access_token, refresh_token, token_expires_at, is_public, imap_host, imap_port, imap_user, imap_pass, alias_template)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    id, userId, 'imap', email, '', '', '', isPublic ? 1 : 0,
    imapHost, imapPort, imapUser, encPass, aliasTemplate || null
  ).run();
  return id;
}

// 取 IMAP 账号连接配置(解密 imap_pass); 不存在或字段不全返回 null
export async function getImapAccountById(env: Env, accountId: string): Promise<ImapConfig | null> {
  const row = await env.DB.prepare(
    `SELECT id, user_id, email, imap_host, imap_port, imap_user, imap_pass, is_public
       FROM mail_accounts WHERE id = ?`
  ).bind(accountId).first<{
    id: string; user_id: string; email: string;
    imap_host: string | null; imap_port: number | null;
    imap_user: string | null; imap_pass: string | null; is_public: number;
  }>();
  if (!row || !row.imap_host || !row.imap_pass) return null;
  let password = '';
  try { password = await decrypt(row.imap_pass, env); }
  catch { return null; }
  return {
    id: row.id,
    user_id: row.user_id,
    email: row.email,
    host: row.imap_host,
    port: row.imap_port || 993,
    username: row.imap_user || row.email,
    password,
    is_public: row.is_public === 1,
  };
}

// 写入访问策略的唯一出口: access 与 is_public 镜像同时更新,避免两列各说各话。
// 调用方负责先用 appconfig.canSetAccessPolicy() 校验「有没有权限设成这个策略」。
async function writeMailAccountAccess(env: Env, accountId: string, access: string, ownerCheck?: string): Promise<void> {
  const isPublic = access === 'public' ? 1 : 0;
  if (ownerCheck) {
    await env.DB.prepare('UPDATE mail_accounts SET access = ?, is_public = ? WHERE id = ? AND user_id = ?')
      .bind(access, isPublic, accountId, ownerCheck).run();
  } else {
    await env.DB.prepare('UPDATE mail_accounts SET access = ?, is_public = ? WHERE id = ?')
      .bind(access, isPublic, accountId).run();
  }
}

// 兼容旧签名: 只传 is_public 时映射为 public / private
export async function updateMailAccount(env: Env, userId: string, accountId: string, isPublic?: boolean, access?: string): Promise<void> {
  if (access !== undefined) {
    await writeMailAccountAccess(env, accountId, access, userId);
  } else if (isPublic !== undefined) {
    await writeMailAccountAccess(env, accountId, isPublic ? 'public' : 'private', userId);
  }
}

// 更新邮箱的「别名规则模板 / 备注」等配置(不涉及重新授权)
// 仅改这两项时前端走 PATCH,无需重走连接/授权流程
export async function updateMailAccountConfig(
  env: Env, userId: string, accountId: string,
  opts: { aliasTemplate?: string | null; notes?: string | null },
): Promise<void> {
  const sets: string[] = [];
  const binds: any[] = [];
  if (opts.aliasTemplate !== undefined) { sets.push('alias_template = ?'); binds.push(opts.aliasTemplate || null); }
  if (opts.notes !== undefined) { sets.push('notes = ?'); binds.push(opts.notes || null); }
  if (!sets.length) return;
  binds.push(accountId, userId);
  await env.DB.prepare(`UPDATE mail_accounts SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`)
    .bind(...binds).run();
}

// 托管目标健康状态(v12):active 可用 / disabled 管理员停用 / invalid 验证失败自动停用
export async function updateMailAccountVerification(
  env: Env, accountId: string,
  patch: { status?: string; verifiedAt?: string | null; checkedAt?: string | null; error?: string | null },
): Promise<void> {
  const sets: string[] = [];
  const binds: any[] = [];
  if (patch.status !== undefined) { sets.push('status = ?'); binds.push(patch.status); }
  if (patch.verifiedAt !== undefined) { sets.push('verified_at = ?'); binds.push(patch.verifiedAt); }
  if (patch.checkedAt !== undefined) { sets.push('last_checked_at = ?'); binds.push(patch.checkedAt); }
  if (patch.error !== undefined) { sets.push('last_check_error = ?'); binds.push(patch.error); }
  if (!sets.length) return;
  binds.push(accountId);
  await env.DB.prepare(`UPDATE mail_accounts SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run();
}

export async function adminUpdateMailAccount(env: Env, accountId: string, isPublic?: boolean, access?: string): Promise<void> {
  if (access !== undefined) {
    await writeMailAccountAccess(env, accountId, access);
  } else if (isPublic !== undefined) {
    await writeMailAccountAccess(env, accountId, isPublic ? 'public' : 'private');
  }
}

export async function deleteMailAccount(env: Env, userId: string, accountId: string): Promise<boolean> {
  const r = await env.DB.prepare('DELETE FROM mail_accounts WHERE id = ? AND user_id = ?')
    .bind(accountId, userId).run();
  if (r.meta.changes > 0) {
    // 关联别名清除
    await env.DB.prepare('DELETE FROM aliases WHERE mail_account_id = ?').bind(accountId).run();
    await env.DB.prepare('DELETE FROM user_aliases WHERE mail_account_id = ?').bind(accountId).run();
    return true;
  }
  return false;
}

export async function adminDeleteMailAccount(env: Env, accountId: string): Promise<boolean> {
  const r = await env.DB.prepare('DELETE FROM mail_accounts WHERE id = ?').bind(accountId).run();
  if (r.meta.changes > 0) {
    await env.DB.prepare('DELETE FROM aliases WHERE mail_account_id = ?').bind(accountId).run();
    await env.DB.prepare('DELETE FROM user_aliases WHERE mail_account_id = ?').bind(accountId).run();
    return true;
  }
  return false;
}

// ============ 别名 ============
export async function getAlias(env: Env, userId: string): Promise<Alias | null> {
  const row = await env.DB.prepare('SELECT * FROM aliases WHERE user_id = ?')
    .bind(userId).first<AliasRow>();
  return row ? { mail_account_id: row.mail_account_id, label: row.label, full: row.full, updated_at: row.updated_at } : null;
}

export async function setAlias(env: Env, userId: string, mailAccountId: string, label: string): Promise<{ alias: Alias | null; err?: string }> {
  // 校验邮箱可用(自己或公开)
  // 鉴权统一走 authz(自己的 / 公开免费 / 订阅生效时的「仅订阅用户」)
  const account = await getMailAccountRaw(env, userId, mailAccountId);
  if (!account) return { alias: null, err: '未找到指定的邮箱或无权使用' };

  // 不支持别名收信的域名(QQ/163 等): 绑定可读信,但禁止创建别名
  const accDomain = splitEmail(account.email).domain;
  if (isUnsupportedAliasDomain(env, accDomain)) {
    return { alias: null, err: '该邮箱域名不支持别名收信,无法创建别名(仅可读取该收件箱)' };
  }

  const full = buildAliasFull(account.email, label, account.alias_template || null);
  if (!full) return { alias: null, err: '别名生成失败,邮箱格式错误' };

  await env.DB.prepare(
    `INSERT INTO aliases(user_id, mail_account_id, label, full, updated_at) VALUES(?,?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET mail_account_id=excluded.mail_account_id, label=excluded.label, full=excluded.full, updated_at=excluded.updated_at`
  ).bind(userId, mailAccountId, label, full, nowISO()).run();

  const alias = await getAlias(env, userId);
  return { alias };
}

export async function clearAlias(env: Env, userId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM aliases WHERE user_id = ?').bind(userId).run();
}

// 管理员为指定用户设置别名 (复用 setAlias 逻辑,不校验所有权,由调用方保证邮箱存在)
export async function adminSetAlias(env: Env, userId: string, mailAccountId: string, label: string): Promise<{ alias: Alias | null; err?: string }> {
  const account = await env.DB.prepare('SELECT * FROM mail_accounts WHERE id = ?').bind(mailAccountId).first<MailAccountRow>();
  if (!account) return { alias: null, err: '未找到指定的邮箱' };
  const full = buildAliasFull(account.email, label, account.alias_template || null);
  if (!full) return { alias: null, err: '别名生成失败,邮箱格式错误' };
  await env.DB.prepare(
    `INSERT INTO aliases(user_id, mail_account_id, label, full, updated_at) VALUES(?,?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET mail_account_id=excluded.mail_account_id, label=excluded.label, full=excluded.full, updated_at=excluded.updated_at`
  ).bind(userId, mailAccountId, label, full, nowISO()).run();
  return { alias: await getAlias(env, userId) };
}

// ==================== 多别名管理 ====================

function toUserAlias(r: UserAliasRow & { email?: string; provider?: string }): UserAlias {
  const remain = r.expires_at ? Date.parse(r.expires_at) - Date.now() : 0;
  return {
    id: r.id,
    user_id: r.user_id,
    mail_account_id: r.mail_account_id,
    label: r.label,
    full: r.full,
    is_favorite: r.is_favorite === 1,
    status: (r.status as UserAlias['status']) || 'active',
    expires_at: r.expires_at,
    last_used_at: r.last_used_at,
    created_at: r.created_at,
    email: r.email,
    provider: (r.provider as 'gmail' | 'outlook') || undefined,
    remain_ms: r.status === 'active' ? Math.max(0, remain) : 0,
  };
}

// 把已到期仍标记为 active 的别名置为 expired(惰性过期,无需后台任务)
export async function expireStaleAliases(env: Env, userId?: string): Promise<void> {
  const sql = userId
    ? `UPDATE user_aliases SET status='expired'
        WHERE status='active' AND user_id = ? AND expires_at IS NOT NULL AND expires_at < ?`
    : `UPDATE user_aliases SET status='expired'
        WHERE status='active' AND expires_at IS NOT NULL AND expires_at < ?`;
  const stmt = env.DB.prepare(sql);
  await (userId ? stmt.bind(userId, nowISO()) : stmt.bind(nowISO())).run();
}

// 历史裁剪:收藏的永久保留,其余只保留最近 ALIAS_HISTORY_KEEP 条
export async function pruneAliasHistory(env: Env, userId: string): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM user_aliases
      WHERE user_id = ? AND is_favorite = 0 AND status <> 'active'
        AND id NOT IN (
          SELECT id FROM user_aliases
           WHERE user_id = ? AND is_favorite = 0 AND status <> 'active'
           ORDER BY last_used_at DESC LIMIT ?
        )`
  ).bind(userId, userId, ALIAS_HISTORY_KEEP).run();
}

// 生效中的别名(自动剔除已过期)
export async function listActiveAliases(env: Env, userId: string): Promise<UserAlias[]> {
  await expireStaleAliases(env, userId);
  const { results } = await env.DB.prepare(
    `SELECT ua.*, ma.email, ma.provider
       FROM user_aliases ua JOIN mail_accounts ma ON ma.id = ua.mail_account_id
      WHERE ua.user_id = ? AND ua.status = 'active'
      ORDER BY ua.is_favorite DESC, ua.last_used_at DESC`
  ).bind(userId).all<UserAliasRow & { email: string; provider: string }>();
  return (results || []).map(toUserAlias);
}

export async function getAllAliases(env: Env, userId: string): Promise<UserAlias[]> {
  const { results } = await env.DB.prepare(
    `SELECT ua.*, ma.email, ma.provider
       FROM user_aliases ua JOIN mail_accounts ma ON ma.id = ua.mail_account_id
      WHERE ua.user_id = ?
      ORDER BY ua.is_favorite DESC, ua.last_used_at DESC`
  ).bind(userId).all<UserAliasRow & { email: string; provider: string }>();
  return (results || []).map(toUserAlias);
}

export async function getAliasRowById(env: Env, userId: string, aliasId: string): Promise<UserAlias | null> {
  const row = await env.DB.prepare(
    `SELECT ua.*, ma.email, ma.provider
       FROM user_aliases ua JOIN mail_accounts ma ON ma.id = ua.mail_account_id
      WHERE ua.id = ? AND ua.user_id = ?`
  ).bind(aliasId, userId).first<UserAliasRow & { email: string; provider: string }>();
  return row ? toUserAlias(row) : null;
}

export async function countActiveAliases(env: Env, userId: string): Promise<number> {
  await expireStaleAliases(env, userId);
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM user_aliases WHERE user_id = ? AND status = 'active'`
  ).bind(userId).first<{ cnt: number }>();
  return row?.cnt || 0;
}

// 创建别名:校验邮箱可用 + 生效数量上限 + full 唯一
export async function createUserAlias(
  env: Env, userId: string, mailAccountId: string, label: string
): Promise<{ alias: UserAlias | null; err?: string }> {
  // 鉴权统一走 authz(自己的 / 公开免费 / 订阅生效时的「仅订阅用户」)
  const account = await getMailAccountRaw(env, userId, mailAccountId);
  if (!account) return { alias: null, err: '未找到指定的邮箱或无权使用' };

  // 不支持别名收信的域名(QQ/163 等): 绑定可读信,但禁止创建别名
  // v3: 清单在管理员后台可改(src/appconfig.ts),不再写死在代码里
  const accDomain = splitEmail(account.email).domain;
  if (isUnsupportedAliasDomain(env, accDomain)) {
    return { alias: null, err: '该邮箱域名不支持别名收信,无法创建别名(仅可读取该收件箱)' };
  }

  const full = buildAliasFull(account.email, label, account.alias_template || null);
  if (!full) return { alias: null, err: '别名生成失败,邮箱格式错误' };

  await expireStaleAliases(env, userId);
  // 套餐限制: 同时生效别名数 + 有效期,均来自管理员后台配置
  const limits = await planLimitsFor(env, userId);
  const active = await countActiveAliases(env, userId);
  if (limits.max_active_aliases > 0 && active >= limits.max_active_aliases) {
    return { alias: null, err: `可创建邮箱已达到当前套餐上限(${limits.max_active_aliases}个),请先停用或删除一个` };
  }

  const dup = await env.DB.prepare(
    'SELECT id FROM user_aliases WHERE user_id = ? AND full = ?'
  ).bind(userId, full).first<{ id: string }>();

  const now = nowISO();
  const expiresAt = new Date(Date.now() + aliasTtlMs(limits)).toISOString();
  if (dup) {
    // 已存在同名别名 -> 直接重新启用(续期)
    await env.DB.prepare(
      `UPDATE user_aliases SET status='active', expires_at=?, last_used_at=?, mail_account_id=? WHERE id=?`
    ).bind(expiresAt, now, mailAccountId, dup.id).run();
    return { alias: await getAliasRowById(env, userId, dup.id) };
  }

  const id = 'a' + randomHex(6);
  await env.DB.prepare(
    `INSERT INTO user_aliases(id, user_id, mail_account_id, label, full, is_favorite, status, expires_at, last_used_at, created_at)
     VALUES(?,?,?,?,?,0,'active',?,?,?)`
  ).bind(id, userId, mailAccountId, label, full, expiresAt, now, now).run();

  await pruneAliasHistory(env, userId);
  return { alias: await getAliasRowById(env, userId, id) };
}

// 恢复启用(历史别名重新收件):同样受上限约束
export async function restoreAlias(
  env: Env, userId: string, aliasId: string
): Promise<{ alias: UserAlias | null; err?: string }> {
  const row = await env.DB.prepare(
    'SELECT * FROM user_aliases WHERE id = ? AND user_id = ?'
  ).bind(aliasId, userId).first<UserAliasRow>();
  if (!row) return { alias: null, err: '别名不存在' };

  await expireStaleAliases(env, userId);
  const limits = await planLimitsFor(env, userId);
  if (row.status !== 'active') {
    const active = await countActiveAliases(env, userId);
    if (limits.max_active_aliases > 0 && active >= limits.max_active_aliases) {
      return { alias: null, err: `可创建邮箱已达到当前套餐上限(${limits.max_active_aliases}个),请先停用或删除一个` };
    }
  }
  const expiresAt = new Date(Date.now() + aliasTtlMs(limits)).toISOString();
  await env.DB.prepare(
    `UPDATE user_aliases SET status='active', expires_at=?, last_used_at=? WHERE id=? AND user_id=?`
  ).bind(expiresAt, nowISO(), aliasId, userId).run();
  await pruneAliasHistory(env, userId);
  return { alias: await getAliasRowById(env, userId, aliasId) };
}

// 续期:再延一个套餐有效期
export async function renewAlias(
  env: Env, userId: string, aliasId: string
): Promise<{ alias: UserAlias | null; err?: string }> {
  const row = await env.DB.prepare(
    'SELECT status FROM user_aliases WHERE id = ? AND user_id = ?'
  ).bind(aliasId, userId).first<{ status: string }>();
  if (!row) return { alias: null, err: '别名不存在' };
  if (row.status !== 'active') return { alias: null, err: '别名已失效,请点击恢复启用' };
  const limits = await planLimitsFor(env, userId);
  if (!limits.alias_renewable) return { alias: null, err: '当前套餐不支持手动续期' };
  const expiresAt = new Date(Date.now() + aliasTtlMs(limits)).toISOString();
  await env.DB.prepare(
    `UPDATE user_aliases SET expires_at=?, last_used_at=? WHERE id=? AND user_id=?`
  ).bind(expiresAt, nowISO(), aliasId, userId).run();
  return { alias: await getAliasRowById(env, userId, aliasId) };
}

// 停用(暂停收件),但保留在历史列表中
export async function deactivateAlias(env: Env, userId: string, aliasId: string): Promise<boolean> {
  const r = await env.DB.prepare(
    `UPDATE user_aliases SET status='archived', expires_at=NULL WHERE id=? AND user_id=?`
  ).bind(aliasId, userId).run();
  return r.meta.changes > 0;
}

export async function deleteAlias(env: Env, userId: string, aliasId: string): Promise<boolean> {
  const r = await env.DB.prepare('DELETE FROM user_aliases WHERE id = ? AND user_id = ?')
    .bind(aliasId, userId).run();
  return r.meta.changes > 0;
}

export async function setAliasFavorite(
  env: Env, userId: string, aliasId: string, favorite: boolean
): Promise<boolean> {
  const r = await env.DB.prepare(
    'UPDATE user_aliases SET is_favorite = ? WHERE id = ? AND user_id = ?'
  ).bind(favorite ? 1 : 0, aliasId, userId).run();
  return r.meta.changes > 0;
}

// 刷新使用时间(查询命中时调用,用于历史列表排序)
export async function touchAliases(env: Env, userId: string, aliasIds: string[]): Promise<void> {
  if (!aliasIds.length) return;
  const now = nowISO();
  for (const id of aliasIds) {
    await env.DB.prepare('UPDATE user_aliases SET last_used_at = ? WHERE id = ? AND user_id = ?')
      .bind(now, id, userId).run();
  }
}

// 历史列表:收藏置顶 + 最近使用降序,支持别名地址/标签/主邮箱模糊搜索 + 分页
export async function listAliasHistory(
  env: Env, userId: string, keyword: string, page: number, pageSize = ALIAS_HISTORY_PAGE_SIZE
): Promise<{ list: UserAlias[]; total: number; page: number; page_size: number; total_pages: number }> {
  await expireStaleAliases(env, userId);
  const kw = (keyword || '').trim().toLowerCase();
  const where = kw
    ? `WHERE ua.user_id = ? AND (lower(ua.full) LIKE ? OR lower(ua.label) LIKE ? OR lower(ma.email) LIKE ?)`
    : `WHERE ua.user_id = ?`;
  const like = `%${kw}%`;
  const countStmt = env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM user_aliases ua JOIN mail_accounts ma ON ma.id = ua.mail_account_id ${where}`
  );
  const countRow = await (kw ? countStmt.bind(userId, like, like, like) : countStmt.bind(userId))
    .first<{ cnt: number }>();
  const total = countRow?.cnt || 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const offset = (safePage - 1) * pageSize;

  const listStmt = env.DB.prepare(
    `SELECT ua.*, ma.email, ma.provider
       FROM user_aliases ua JOIN mail_accounts ma ON ma.id = ua.mail_account_id
       ${where}
      ORDER BY ua.is_favorite DESC, ua.last_used_at DESC
      LIMIT ? OFFSET ?`
  );
  const { results } = await (kw
    ? listStmt.bind(userId, like, like, like, pageSize, offset)
    : listStmt.bind(userId, pageSize, offset)
  ).all<UserAliasRow & { email: string; provider: string }>();

  return {
    list: (results || []).map(toUserAlias),
    total,
    page: safePage,
    page_size: pageSize,
    total_pages: totalPages,
  };
}

// ============ 使用日志 ============
export async function addLog(env: Env, userId: string, username: string, target: string, action: string, detail: string): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO usage_logs(user_id, username, target, action, detail) VALUES(?,?,?,?,?)'
  ).bind(userId, username, target, action, detail).run();
  // 清理过期日志 (30天前)
  const cutoff = new Date(Date.now() - LOG_RETENTION_DAYS * 86400 * 1000).toISOString();
  await env.DB.prepare('DELETE FROM usage_logs WHERE created_at < ?').bind(cutoff).run();
  // 清理超量日志: 仅保留最新的 LOG_MAX_RECORDS 条
  await env.DB.prepare(
    `DELETE FROM usage_logs WHERE id NOT IN (
      SELECT id FROM usage_logs ORDER BY id DESC LIMIT ?
    )`
  ).bind(LOG_MAX_RECORDS).run();
}

export async function listLogs(env: Env, limit = 500): Promise<LogRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM usage_logs ORDER BY created_at DESC LIMIT ?'
  ).bind(limit).all<LogRow>();
  return results || [];
}

// 分页查询日志(每页 100 条,支持跳转)
export async function listLogsPaged(env: Env, page: number, pageSize = 100): Promise<{ logs: LogRow[]; total: number; page: number; page_size: number; total_pages: number }> {
  const offset = Math.max(0, (page - 1) * pageSize);
  const countRow = await env.DB.prepare('SELECT COUNT(*) as cnt FROM usage_logs').first<{ cnt: number }>();
  const total = countRow?.cnt || 0;
  const { results } = await env.DB.prepare(
    'SELECT * FROM usage_logs ORDER BY created_at DESC LIMIT ? OFFSET ?'
  ).bind(pageSize, offset).all<LogRow>();
  return {
    logs: results || [],
    total,
    page,
    page_size: pageSize,
    total_pages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

// 直接更新密码 hash (用户自助修改密码时调用)
export async function updateUserPassword(env: Env, userId: string, passwordHash: string): Promise<void> {
  await env.DB.prepare('UPDATE users SET password = ? WHERE id = ?')
    .bind(passwordHash, userId).run();
}

export async function statsSummary(env: Env): Promise<{ total_calls: number; by_user: Record<string, number>; by_alias: Record<string, number> }> {
  const logs = await listLogs(env, 10000);
  const byUser: Record<string, number> = {};
  const byAlias: Record<string, number> = {};
  for (const l of logs) {
    byUser[l.username] = (byUser[l.username] || 0) + 1;
    const a = l.target || '(无别名)';
    byAlias[a] = (byAlias[a] || 0) + 1;
  }
  return { total_calls: logs.length, by_user: byUser, by_alias: byAlias };
}

// ============ Webhook ============
// 2026-09 改造: 一订阅多邮箱( webhook_targets 多对多 )。
// 旧 webhooks.mail_account_id / scope / target_alias 三列保留为历史兼容列,
// 列表读取时若 webhook_targets 为空则 try/catch 读旧列 fallback,避免破坏旧数据。
//
// WebhookTarget / Webhook 接口在 types.ts 定义。
// helper: 把 webhooks 行的 targets JOIN 出来,并对旧数据做 fallback
async function webhookWithTargets(env: Env, row: WebhookRow, viewerUserId: string | null): Promise<Webhook> {
  // 主路径: webhook_targets JOIN mail_accounts + users(为前端展示邮箱地址与归属)
  const { results } = await env.DB.prepare(
    `SELECT wt.mail_account_id, wt.scope,
            ma.email AS mail_account_email, ma.user_id AS owner_id, u.username AS owner_username
       FROM webhook_targets wt
       JOIN mail_accounts ma ON ma.id = wt.mail_account_id
       JOIN users u ON u.id = ma.user_id
      WHERE wt.webhook_id = ?`
  ).bind(row.id).all<{
    mail_account_id: string;
    scope: string;
    mail_account_email: string;
    owner_id: string;
    owner_username: string;
  }>();
  let targets: WebhookTarget[] = (results || []).map(r => ({
    mail_account_id: r.mail_account_id,
    scope: r.scope === 'account' ? 'account' : 'alias_all',
    mail_account_email: r.mail_account_email,
    is_own: viewerUserId ? r.owner_id === viewerUserId : undefined,
  }));

  // 兜底:旧库 webhooks.mail_account_id / scope(/ target_alias) 三列还没迁过来时,
  // 读这一行做单元素 targets。新部署 schema.sql 不写这两列,该 SELECT 会抛错,忽略即可。
  if (!targets.length) {
    try {
      const leg = await env.DB.prepare(
        'SELECT mail_account_id, scope FROM webhooks WHERE id = ?'
      ).bind(row.id).first<{ mail_account_id: string | null; scope: string | null }>();
      if (leg && leg.mail_account_id) {
        const ma = await env.DB.prepare(
          `SELECT ma.email, ma.user_id
             FROM mail_accounts ma WHERE ma.id = ?`
        ).bind(leg.mail_account_id).first<{ email: string; user_id: string }>();
        if (ma) {
          targets = [{
            mail_account_id: leg.mail_account_id,
            scope: leg.scope === 'account' ? 'account' : 'alias_all',
            mail_account_email: ma.email,
            is_own: viewerUserId ? ma.user_id === viewerUserId : undefined,
          }];
        }
      }
    } catch { /* 旧列不存在,直接空 targets */ }
  }

  return {
    id: row.id,
    user_id: row.user_id,
    url: row.url,
    secret: row.secret,
    events: row.events,
    format: row.format || 'card',
    is_active: row.is_active === 1,
    created_at: row.created_at,
    targets,
  };
}

// 创建 webhook 订阅(同时写入 targets)
export async function createWebhookWithTargets(
  env: Env, userId: string, opts: {
    url: string;
    secret: string | null;
    events: string;
    format: string;
    targets: { mail_account_id: string; scope: 'alias_all' | 'account' }[];
  },
): Promise<string> {
  const id = 'w' + randomHex(4);
  // 兼容旧 webhooks.mail_account_id NOT NULL + FOREIGN KEY 列:
  // 已部署的 D1 里该列仍在(NOT NULL 且 REFERENCES mail_accounts(id)),老结构 INSERT
  // 不带它会失败;而写空串又会触发 FOREIGN KEY 约束失败。因此回退时必须写入一个
  // **真实存在**的主邮箱 ID —— 取第一个 target(语义上该订阅确实监听了这个邮箱)。
  let inserted = false;
  try {
    await env.DB.prepare(
      `INSERT INTO webhooks(id, user_id, url, secret, events, format, is_active)
       VALUES(?,?,?,?,?,?,1)`
    ).bind(id, userId, opts.url, opts.secret, opts.events, opts.format).run();
    inserted = true;
  } catch { /* 老 schema:mail_account_id NOT NULL,退回再试 */ }
  if (!inserted) {
    let legacyAccountId = opts.targets[0]?.mail_account_id || '';
    if (!legacyAccountId) {
      // 理论上路由层已校验 targets 非空,这里只是兜底:挑一个自己的邮箱
      const anyAcct = await env.DB.prepare(
        'SELECT id FROM mail_accounts WHERE user_id = ? LIMIT 1'
      ).bind(userId).first<{ id: string }>();
      legacyAccountId = anyAcct?.id || '';
    }
    await env.DB.prepare(
      `INSERT INTO webhooks(id, user_id, mail_account_id, url, secret, events, format, is_active)
       VALUES(?,?,?,?,?,?,?,1)`
    ).bind(id, userId, legacyAccountId, opts.url, opts.secret, opts.events, opts.format).run();
  }
  for (const t of opts.targets) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO webhook_targets(webhook_id, mail_account_id, scope)
       VALUES(?,?,?)`
    ).bind(id, t.mail_account_id, t.scope).run();
  }
  return id;
}

// 全量更新一个 webhook(url/secret/events/format/is_active + targets 全替换)
export async function updateWebhookFull(
  env: Env, id: string, userId: string, opts: {
    url?: string;
    secret?: string | null;
    events?: string;
    format?: string;
    isActive?: boolean;
    targets?: { mail_account_id: string; scope: 'alias_all' | 'account' }[];
  },
): Promise<boolean> {
  const sets: string[] = [];
  const binds: any[] = [];
  if (opts.url !== undefined) { sets.push('url = ?'); binds.push(opts.url); }
  if (opts.secret !== undefined) { sets.push('secret = ?'); binds.push(opts.secret); }
  if (opts.events !== undefined) { sets.push('events = ?'); binds.push(opts.events); }
  if (opts.format !== undefined) { sets.push('format = ?'); binds.push(opts.format); }
  if (opts.isActive !== undefined) { sets.push('is_active = ?'); binds.push(opts.isActive ? 1 : 0); }

  let ok = true;
  if (sets.length) {
    binds.push(id, userId);
    const r = await env.DB.prepare(
      `UPDATE webhooks SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`
    ).bind(...binds).run();
    ok = (r.meta?.changes || 0) > 0;
  }

  if (opts.targets !== undefined) {
    // 全替换: 先删后加
    await env.DB.prepare('DELETE FROM webhook_targets WHERE webhook_id = ?').bind(id).run();
    for (const t of opts.targets) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO webhook_targets(webhook_id, mail_account_id, scope)
         VALUES(?,?,?)`
      ).bind(id, t.mail_account_id, t.scope).run();
    }
  }
  return ok;
}

// 仅修改激活状态(保留兼容)
/* eslint-disable @typescript-eslint/no-unused-vars */
export async function toggleWebhook(env: Env, id: string, userId: string, active: boolean): Promise<boolean> {
  const r = await env.DB.prepare('UPDATE webhooks SET is_active = ? WHERE id = ? AND user_id = ?')
    .bind(active ? 1 : 0, id, userId).run();
  return r.meta.changes > 0;
}

export async function updateWebhookFormat(env: Env, id: string, userId: string, format: string): Promise<boolean> {
  try {
    const r = await env.DB.prepare('UPDATE webhooks SET format = ? WHERE id = ? AND user_id = ?')
      .bind(format, id, userId).run();
    return r.meta.changes > 0;
  } catch {
    return false; // 旧库无 format 列
  }
}

// 列出该用户全部 webhook(JOIN targets)
export async function listWebhooks(env: Env, userId: string): Promise<Webhook[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM webhooks WHERE user_id = ? ORDER BY created_at DESC'
  ).bind(userId).all<WebhookRow>();
  return Promise.all((results || []).map(r => webhookWithTargets(env, r, userId)));
}

// 单条 webhook 详情(含 targets)。读不到或不属于该用户返回 null。
export async function getWebhookById(env: Env, id: string, userId: string): Promise<Webhook | null> {
  const row = await env.DB.prepare(
    'SELECT * FROM webhooks WHERE id = ? AND user_id = ?'
  ).bind(id, userId).first<WebhookRow>();
  return row ? webhookWithTargets(env, row, userId) : null;
}

export async function deleteWebhook(env: Env, id: string, userId: string): Promise<boolean> {
  // webhook_targets 上已设 ON DELETE CASCADE,自动级联清;webhook_deliveries 同样级联
  const r = await env.DB.prepare('DELETE FROM webhooks WHERE id = ? AND user_id = ?')
    .bind(id, userId).run();
  return r.meta.changes > 0;
}

// 旧 webhooks.mail_account_id 列只在 v2 迁移来的库里才有;新库没有。先探测再查,避免每封邮件 / 每分钟 cron 都抛「no such column」
async function hasLegacyWebhookAccountColumn(env: Env): Promise<boolean> {
  try {
    const col = await env.DB.prepare("SELECT name FROM pragma_table_info('webhooks') WHERE name = 'mail_account_id'").first<{ name: string }>();
    return !!col;
  } catch { return false; }
}

// 给定账号 ID,找出所有活跃 webhook(含其 targets)。推送轮询用。
// 主路径: webhook_targets JOIN; 兼容: 旧 webhooks.mail_account_id 列直接匹配。
export async function getWebhooksForAccount(env: Env, accountId: string): Promise<Webhook[]> {
  // 主路径
  const { results } = await env.DB.prepare(
    `SELECT w.* FROM webhooks w
       JOIN webhook_targets wt ON wt.webhook_id = w.id
      WHERE wt.mail_account_id = ? AND w.is_active = 1`
  ).bind(accountId).all<WebhookRow>();
  let list: Webhook[] = await Promise.all((results || []).map(r => webhookWithTargets(env, r, null)));
  // 兼容旧 webhooks.mail_account_id 列直接匹配
  // 注意: 老库该列仍存在时,新订阅会同时命中两条路径(webhook_targets + 旧列),
  // 必须按 id 去重,否则同一封邮件会被重复推送两次。
  const seen = new Set(list.map(w => w.id));
  if (await hasLegacyWebhookAccountColumn(env)) try {
    const { results: leg } = await env.DB.prepare(
      `SELECT * FROM webhooks WHERE mail_account_id = ? AND is_active = 1`
    ).bind(accountId).all<WebhookRow>();
    for (const r of leg || []) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      list.push(await webhookWithTargets(env, r, null));
    }
  } catch { /* 旧列不存在 */ }
  return list;
}

// 查某邮箱账号下当前所有存活的别名 (用于 webhook scope=alias_all / account 时过滤收信)
// 返回的 full 字段已 lower-case,便于大小写不敏感匹配 e.to
//
// userId 提供时: 仅返回该 user_id 在该主邮箱下生成的、且 status=active 的别名。
//   用于新的 "account" scope(别名邮箱),即"只推订阅者自己生成的、还活着的别名"。
// userId 不提供: 返回该邮箱下所有用户的活跃别名 (向后兼容旧的 alias_all scope 取别名集)。
export async function listActiveAliasesForAccount(
  env: Env, mailAccountId: string, userId?: string
): Promise<string[]> {
  const { results } = await env.DB.prepare(
    userId
      ? `SELECT full FROM user_aliases WHERE mail_account_id = ? AND user_id = ? AND status = 'active'`
      : `SELECT full FROM user_aliases WHERE mail_account_id = ? AND status = 'active'`
  ).bind(...(userId ? [mailAccountId, userId] : [mailAccountId])).all<{ full: string }>();
  return (results || []).map(r => r.full.toLowerCase());
}

// v9.1: 推送侧专用 —— 列出某账号下的别名地址,**不按 status 过滤**(只排除已归档)。
//
// 为什么不能复用 listActiveAliasesForAccount(只要 status='active'):
//   别名有 1 小时 TTL,而过期是惰性标记的 —— expireStaleAliases 只在用户打开别名
//   列表页时才把过期行刷成 expired。若推送侧依赖 status='active',就会产生这种荒谬耦合:
//     用户不打开网页  -> 早已过期的别名仍是 active -> 一直推
//     用户打开网页查看 -> 全部刷成 expired,活跃别名归零 -> 订阅静默停摆,再也收不到
//   「邮件发到了我的某个别名」是既成事实,不该因为别名后来过期就漏推。
export async function listAliasAddressesForPush(
  env: Env, mailAccountId: string, userId?: string
): Promise<string[]> {
  const { results } = await env.DB.prepare(
    userId
      ? `SELECT full FROM user_aliases WHERE mail_account_id = ? AND user_id = ? AND status <> 'archived'`
      : `SELECT full FROM user_aliases WHERE mail_account_id = ? AND status <> 'archived'`
  ).bind(...(userId ? [mailAccountId, userId] : [mailAccountId])).all<{ full: string }>();
  return (results || []).map(r => r.full.toLowerCase());
}

// 获取所有有活跃 webhook 的邮箱账号ID (用于定时轮询)
// 同时包含 webhook_targets 与旧 webhooks.mail_account_id 行。
export async function getActiveWebhookAccountIds(env: Env): Promise<string[]> {
  const set = new Set<string>();
  try {
    const { results } = await env.DB.prepare(
      `SELECT DISTINCT wt.mail_account_id AS id FROM webhook_targets wt
         JOIN webhooks w ON w.id = wt.webhook_id
        WHERE w.is_active = 1`
    ).all<{ id: string }>();
    for (const r of results || []) set.add(r.id);
  } catch {}
  // 旧 webhooks.mail_account_id 列只在 v2 迁移来的库里有;先探测列是否存在,避免每分钟 cron 都抛「no such column」
  if (await hasLegacyWebhookAccountColumn(env)) {
    try {
      const { results } = await env.DB.prepare(
        `SELECT DISTINCT mail_account_id AS id FROM webhooks WHERE is_active = 1 AND mail_account_id IS NOT NULL AND mail_account_id != ''`
      ).all<{ id: string }>();
      for (const r of results || []) set.add(r.id);
    } catch {}
  }
  return Array.from(set);
}

export async function logWebhookDelivery(env: Env, webhookId: string, payload: string, status: number, response: string, success: boolean): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO webhook_deliveries(webhook_id, payload, status, response, success) VALUES(?,?,?,?,?)'
  ).bind(webhookId, payload, status, response.slice(0, 1000), success ? 1 : 0).run();
}

// 投递记录(给前端排查「测试显示成功但飞书没收到」之类问题)。
export async function listWebhookDeliveries(env: Env, userId: string, webhookId: string, limit = 30): Promise<WebhookDelivery[]> {
  // 越权防护:webhook 必须归属于当前用户
  const own = await env.DB.prepare(
    'SELECT id FROM webhooks WHERE id = ? AND user_id = ?'
  ).bind(webhookId, userId).first<{ id: string }>();
  if (!own) return [];
  const { results } = await env.DB.prepare(
    'SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT ?'
  ).bind(webhookId, limit).all<WebhookDelivery>();
  return (results || []) as WebhookDelivery[];
}

// 兼容旧 API: 删除某用户的全部 webhook(当前路由不再自动清理, 仅供外部调用)
export async function deleteWebhooksByUser(env: Env, userId: string): Promise<number> {
  const r = await env.DB.prepare('DELETE FROM webhooks WHERE user_id = ?').bind(userId).run();
  return r.meta.changes || 0;
}

// ============ 设置 ============
export async function getSetting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

// ============ v3: 套餐额度相关计数 ============
export async function countMailAccountsOfUser(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM mail_accounts WHERE user_id = ?')
    .bind(userId).first<{ c: number }>();
  return row?.c || 0;
}

export async function countWebhooksOfUser(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM webhooks WHERE user_id = ?')
    .bind(userId).first<{ c: number }>();
  return row?.c || 0;
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO settings(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).bind(key, value).run();
}

// ============ 用户级 Google OAuth 凭据(普通用户自行填写,与系统设置解耦) ============
// 每个用户把自己的 Google 客户端凭据保存在自己的 users 行里;
// 优先级高于环境变量与管理后台全局配置,因此不会因他人/全局填错而被卡死。
export interface UserGoogleCreds { clientId: string; clientSecret: string; }

export async function getUserGoogleCreds(env: Env, userId: string): Promise<UserGoogleCreds | null> {
  const row = await env.DB.prepare(
    'SELECT google_client_id, google_client_secret FROM users WHERE id = ?'
  ).bind(userId).first<{ google_client_id: string | null; google_client_secret: string | null }>();
  if (!row) return null;
  let clientId = '';
  let clientSecret = '';
  if (row.google_client_id) {
    try { clientId = await decrypt(row.google_client_id, env); } catch { clientId = ''; }
  }
  if (row.google_client_secret) {
    try { clientSecret = await decrypt(row.google_client_secret, env); } catch { clientSecret = ''; }
  }
  if (!clientId) return null;
  return { clientId, clientSecret };
}

export async function saveUserGoogleCreds(env: Env, userId: string, clientId: string, clientSecret: string): Promise<void> {
  await env.DB.prepare(
    'UPDATE users SET google_client_id = ?, google_client_secret = ? WHERE id = ?'
  ).bind(
    clientId ? await encrypt(clientId, env) : '',
    clientSecret ? await encrypt(clientSecret, env) : '',
    userId
  ).run();
}

// ==================================================================
// v2: 邮件转发聚合
//   - 全站只有一个统一收信地址(从 UNIFIED_FORWARD_ADDRESS 环境变量读取)
//   - 各邮箱设置「自动转发」到该地址,系统按收件头归属
//   - 邮件元数据入库,原始 .eml 存 R2(正文/附件由浏览器端解析)
// ==================================================================

// 绑定邮箱(v2 免授权)。统一转发地址由环境变量 UNIFIED_FORWARD_ADDRESS 控制,
// 系统不再为每个邮箱生成专属地址。
export async function addForwardAccount(
  env: Env, userId: string, email: string,
  opts: { isPublic?: boolean; access?: string; supportsAlias?: boolean; aliasTemplate?: string | null; notes?: string | null } = {},
): Promise<{ id: string; forward_address: string | null }> {
  const id = 'v' + randomHex(4);
  // 不再生成 per-account 专属地址;统一地址由 env.UNIFIED_FORWARD_ADDRESS 提供
  const unifiedAddr = (env.UNIFIED_FORWARD_ADDRESS || '').trim() || null;
  const access = opts.access || (opts.isPublic === true ? 'public' : 'private');
  await env.DB.prepare(
    `INSERT INTO mail_accounts
       (id, user_id, provider, email, access_token, refresh_token, token_expires_at,
        is_public, access, created_at, alias_template, notes, forward_address, supports_alias)
     VALUES(?,?, 'forward', ?, '', '', '', ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, userId, email,
    access === 'public' ? 1 : 0,
    access,
    nowISO(),
    opts.aliasTemplate || null,
    opts.notes || null,
    unifiedAddr,
    opts.supportsAlias === true ? 1 : 0,
  ).run();
  return { id, forward_address: unifiedAddr };
}

// 更新转发邮箱的「别名开关 / 公开共享 / 别名规则 / 备注 / 专属转发地址」
// forward_address 允许自定义(例如用户已在原邮箱配置了 alle@域名),但必须在系统内唯一,
// 否则两封信的信封收件人相同会导致归属判定歧义。
export async function updateForwardAccountConfig(
  env: Env, userId: string, accountId: string,
  opts: {
    supportsAlias?: boolean; isPublic?: boolean; access?: string; aliasTemplate?: string | null;
    notes?: string | null; forwardAddress?: string | null;
  },
): Promise<{ forwardAddressTaken?: boolean }> {
  const sets: string[] = [];
  const binds: any[] = [];
  let forwardAddressTaken = false;

  if (opts.forwardAddress !== undefined) {
    const addr = (opts.forwardAddress || '').trim().toLowerCase();
    if (addr) {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr)) throw new Error('转发地址格式无效');
      const dup = await env.DB.prepare(
        'SELECT id FROM mail_accounts WHERE forward_address = ? AND id != ?'
      ).bind(addr, accountId).first<{ id: string }>();
      if (dup) {
        // 已被别的邮箱占用:忽略本次修改并回报,不抛错(其它字段照常保存)
        forwardAddressTaken = true;
      } else {
        sets.push('forward_address = ?'); binds.push(addr);
      }
    }
  }
  if (opts.supportsAlias !== undefined) { sets.push('supports_alias = ?'); binds.push(opts.supportsAlias ? 1 : 0); }
  if (opts.access !== undefined) { sets.push('access = ?'); binds.push(opts.access); sets.push('is_public = ?'); binds.push(opts.access === 'public' ? 1 : 0); }
  else if (opts.isPublic !== undefined) { sets.push('access = ?'); binds.push(opts.isPublic ? 'public' : 'private'); sets.push('is_public = ?'); binds.push(opts.isPublic ? 1 : 0); }
  if (opts.aliasTemplate !== undefined) { sets.push('alias_template = ?'); binds.push(opts.aliasTemplate); }
  if (opts.notes !== undefined) { sets.push('notes = ?'); binds.push(opts.notes); }
  if (!sets.length) return { forwardAddressTaken };
  binds.push(accountId, userId);
  await env.DB.prepare(
    `UPDATE mail_accounts SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`
  ).bind(...binds).run();
  return { forwardAddressTaken };
}

// 按 ID 查询邮箱的 forward_address(不校验归属,仅用于展示)
export async function getAccountForwardAddress(env: Env, accountId: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT forward_address FROM mail_accounts WHERE id = ?')
    .bind(accountId).first<{ forward_address: string | null }>();
  return row?.forward_address || null;
}

// 把历史数据中 still 有专属地址的邮箱重置为统一转发地址(改了 UNIFIED_FORWARD_ADDRESS 后执行一次)
export async function resetForwardAddressesToUnified(env: Env): Promise<number> {
  const unifiedAddr = (env.UNIFIED_FORWARD_ADDRESS || '').trim();
  if (!unifiedAddr) return 0;
  const { results } = await env.DB.prepare(
    `SELECT id FROM mail_accounts WHERE forward_address IS NULL OR forward_address != ?`
  ).bind(unifiedAddr).all<{ id: string }>();
  const rows = results || [];
  for (const r of rows) {
    await env.DB.prepare('UPDATE mail_accounts SET forward_address = ? WHERE id = ?')
      .bind(unifiedAddr, r.id).run();
  }
  return rows.length;
}

// 收信诊断:列出最近未识别的收件(证明邮件已到达 Worker,但没匹配到任何邮箱)
export async function listUnmatchedEmails(env: Env, limit = 20): Promise<Array<{
  id: string; envelope_to: string | null; header_to: string | null;
  from_address: string | null; subject: string | null; created_at: string;
}>> {
  const { results } = await env.DB.prepare(
    `SELECT id, envelope_to, header_to, from_address, subject, created_at
       FROM email_unmatched ORDER BY created_at DESC LIMIT ?`
  ).bind(limit).all<any>();
  return (results || []) as any;
}

// 收信自检:给一个收件地址,回报它能否被归属到某个邮箱(不实际收信,纯查询)
export async function probeRecipient(
  env: Env, addr: string,
  viewer?: { id: string; is_admin?: boolean },
): Promise<{ addr: string; matched: 'alias' | 'account' | 'forward' | null; accountId: string | null; accountEmail: string | null; aliasId: string | null }> {
  const a = (addr || '').trim().toLowerCase();
  let out: { addr: string; matched: 'alias' | 'account' | 'forward' | null; accountId: string | null; accountEmail: string | null; aliasId: string | null };
  const alias = await env.DB.prepare(
    "SELECT id, mail_account_id FROM user_aliases WHERE lower(full) = ? AND status = 'active'"
  ).bind(a).first<{ id: string; mail_account_id: string }>();
  if (alias) {
    const acc = await env.DB.prepare('SELECT email FROM mail_accounts WHERE id = ?')
      .bind(alias.mail_account_id).first<{ email: string }>();
    out = { addr: a, matched: 'alias', accountId: alias.mail_account_id, accountEmail: acc?.email || null, aliasId: alias.id };
  } else {
    const acc2 = await env.DB.prepare('SELECT id, email FROM mail_accounts WHERE lower(email) = ?')
      .bind(a).first<{ id: string; email: string }>();
    if (acc2) {
      out = { addr: a, matched: 'account', accountId: acc2.id, accountEmail: acc2.email, aliasId: null };
    } else {
      const acc3 = await env.DB.prepare('SELECT id, email FROM mail_accounts WHERE lower(forward_address) = ?')
        .bind(a).first<{ id: string; email: string }>();
      out = acc3
        ? { addr: a, matched: 'forward', accountId: acc3.id, accountEmail: acc3.email, aliasId: null }
        : { addr: a, matched: null, accountId: null, accountEmail: null, aliasId: null };
    }
  }
  // v3: 自检结果会暴露「某个地址是否已登记、属于哪个邮箱」。只能看到自己有权使用的邮箱,
  //     其余一律按「未登记」回答 —— 与 authz 的「不存在 = 无权限」口径一致。
  if (out.accountId && viewer && !viewer.is_admin) {
    const d = await authorizeMailAccount(env, viewer.id, out.accountId);
    if (!d.ok || !d.is_own) {
      return { addr: a, matched: null, accountId: null, accountEmail: null, aliasId: null };
    }
  }
  return out;
}

// v3: 用户在某些邮箱(通常是别人的)下拥有的全部别名 id —— 用于把读信范围收窄到「自己的别名」
export async function listAliasIdsOnAccounts(env: Env, userId: string, accountIds: string[]): Promise<string[]> {
  if (!accountIds.length) return [];
  const ph = accountIds.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT id FROM user_aliases WHERE user_id = ? AND status <> 'archived' AND mail_account_id IN (${ph})`
  ).bind(userId, ...accountIds).all<{ id: string }>();
  return (results || []).map(r => r.id);
}

// v3: 在一批邮件 id 里筛出「投递到该用户自己别名」的那些(别人邮箱里的邮件只能动这些)
export async function filterEmailIdsByAliasOwner(env: Env, userId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const ph = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(
    `SELECT e.id FROM emails e JOIN user_aliases ua ON ua.id = e.alias_id
      WHERE ua.user_id = ? AND e.id IN (${ph})`
  ).bind(userId, ...ids).all<{ id: string }>();
  return (results || []).map(r => r.id);
}

// 统计指定别名/邮箱的未读邮件数(用于前端小板块红点)
export async function countUnreadByScope(
  env: Env,
  aliasIds: string[],
  accountIds: string[],
): Promise<{ aliases: Record<string, number>; accounts: Record<string, number> }> {
  const aliases: Record<string, number> = {};
  const accounts: Record<string, number> = {};
  if (aliasIds.length) {
    const ph = aliasIds.map(() => '?').join(',');
    const { results } = await env.DB.prepare(
      `SELECT alias_id, COUNT(*) AS c FROM emails
        WHERE alias_id IN (${ph}) AND read = 0
        GROUP BY alias_id`
    ).bind(...aliasIds).all<{ alias_id: string; c: number }>();
    for (const r of results || []) aliases[r.alias_id] = r.c;
  }
  if (accountIds.length) {
    const ph = accountIds.map(() => '?').join(',');
    const { results } = await env.DB.prepare(
      `SELECT account_id, COUNT(*) AS c FROM emails
        WHERE account_id IN (${ph}) AND alias_id IS NULL AND read = 0
        GROUP BY account_id`
    ).bind(...accountIds).all<{ account_id: string; c: number }>();
    for (const r of results || []) accounts[r.account_id] = r.c;
  }
  return { aliases, accounts };
}

function toMailAccountRaw(row: MailAccountRow): MailAccountRaw {
  return {
    id: row.id,
    user_id: row.user_id,
    provider: (row.provider as MailAccountRaw['provider']) || 'forward',
    email: row.email,
    access_token: row.access_token || '',
    refresh_token: row.refresh_token || '',
    token_expires_at: row.token_expires_at || '',
    is_public: row.is_public === 1,
    created_at: row.created_at,
    forward_address: row.forward_address || null,
    supports_alias: row.supports_alias ?? 0,
    alias_template: row.alias_template || null,
    imap_host: row.imap_host || null,
    imap_port: row.imap_port || null,
    imap_user: row.imap_user || null,
    imap_pass: row.imap_pass || null,
  };
}

// 按「专属转发地址」定位邮箱(信封收件人命中,最可靠的兜底判定)
export async function getAccountByForwardAddress(env: Env, addr: string): Promise<MailAccountRaw | null> {
  const row = await env.DB.prepare('SELECT * FROM mail_accounts WHERE forward_address = ?')
    .bind(addr).first<MailAccountRow>();
  return row ? toMailAccountRaw(row) : null;
}

// 按主邮箱地址定位(转发邮件保留了原始收件人时命中)
export async function getAccountByEmail(env: Env, email: string): Promise<MailAccountRaw | null> {
  const row = await env.DB.prepare('SELECT * FROM mail_accounts WHERE email = ?')
    .bind(email).first<MailAccountRow>();
  return row ? toMailAccountRaw(row) : null;
}

// 按别名完整地址定位别名(仅返回生效中的)
export async function getAliasByFull(env: Env, full: string): Promise<UserAlias | null> {
  const row = await env.DB.prepare(
    `SELECT * FROM user_aliases WHERE full = ? AND status = 'active'`
  ).bind(full).first<UserAliasRow>();
  if (!row) return null;
  return {
    id: row.id,
    user_id: row.user_id,
    mail_account_id: row.mail_account_id,
    label: row.label,
    full: row.full,
    is_favorite: row.is_favorite === 1,
    status: row.status as AliasStatus,
    expires_at: row.expires_at,
    last_used_at: row.last_used_at,
    created_at: row.created_at,
  };
}

// 写入一封已接收邮件(Email Worker 调用;同 message_id 重复收信会被忽略)
export async function insertEmail(env: Env, row: EmailRow): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO emails
       (id, account_id, alias_id, message_id, subject, from_name, from_address,
        delivered_to, recipient, cc, sent_at, size, raw_key, has_attachments, read, created_at,
        body_text, body_status)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?)`
  ).bind(
    row.id, row.account_id, row.alias_id, row.message_id, row.subject,
    row.from_name, row.from_address, row.delivered_to, row.recipient, row.cc,
    row.sent_at, row.size, row.raw_key, row.has_attachments, row.created_at,
    row.body_text ?? null,
    row.body_status ?? 0,
  ).run();
}

// 邮件列表查询(只查元数据,不解析 MIME —— 保证免费套餐 10ms CPU 内完成)
export interface ListEmailsOpts {
  accountIds: string[];            // 允许查看的邮箱(自己的 + 公开的)
  accountId?: string;              // 指定某个邮箱
  aliasId?: string;                // 指定某个别名
  // v3 权限收口: sharedAccountIds 里的邮箱**不属于查询者本人**,只能看投递到
  // aliasIdsForShared(查询者在这些邮箱下的别名)的邮件 —— 不允许整箱读别人的邮箱。
  sharedAccountIds?: string[];
  aliasIdsForShared?: string[];
  q?: string;                      // 模糊搜索(主题/发件人/收件人)
  startTime?: string;
  endTime?: string;
  unreadOnly?: boolean;
  limit: number;
  offset: number;
}

export async function listEmails(env: Env, opts: ListEmailsOpts): Promise<{ rows: EmailRow[]; total: number }> {
  if (!opts.accountIds.length) return { rows: [], total: 0 };
  const where: string[] = [`account_id IN (${opts.accountIds.map(() => '?').join(',')})`];
  const binds: any[] = [...opts.accountIds];

  // 别人的邮箱: 限定到自己的别名(没有别名就一封都看不到)
  const shared = (opts.sharedAccountIds || []).filter(id => opts.accountIds.indexOf(id) >= 0);
  if (shared.length) {
    const aliasIds = opts.aliasIdsForShared || [];
    where.push(
      `(account_id NOT IN (${shared.map(() => '?').join(',')})`
      + (aliasIds.length ? ` OR alias_id IN (${aliasIds.map(() => '?').join(',')}))` : ')'),
    );
    binds.push(...shared, ...aliasIds);
  }

  if (opts.accountId) { where.push('account_id = ?'); binds.push(opts.accountId); }
  if (opts.aliasId) { where.push('alias_id = ?'); binds.push(opts.aliasId); }
  if (opts.unreadOnly) where.push('read = 0');

  if (opts.startTime) {
    const t = Math.floor(Date.parse(opts.startTime) / 1000);
    if (!isNaN(t)) { where.push('sent_at >= ?'); binds.push(t); }
  }
  if (opts.endTime) {
    const t = Math.floor(Date.parse(opts.endTime) / 1000);
    if (!isNaN(t)) { where.push('sent_at <= ?'); binds.push(t); }
  }
  if (opts.q) {
    const like = `%${opts.q}%`;
    where.push('(subject LIKE ? OR from_address LIKE ? OR from_name LIKE ? OR recipient LIKE ? OR delivered_to LIKE ?)');
    binds.push(like, like, like, like, like);
  }

  const whereSql = where.join(' AND ');
  const cnt = await env.DB.prepare(`SELECT COUNT(*) AS c FROM emails WHERE ${whereSql}`)
    .bind(...binds).first<{ c: number }>();
  const { results } = await env.DB.prepare(
    `SELECT * FROM emails WHERE ${whereSql} ORDER BY sent_at DESC, created_at DESC LIMIT ? OFFSET ?`
  ).bind(...binds, opts.limit, opts.offset).all<EmailRow>();

  return { rows: results || [], total: cnt?.c || 0 };
}

export async function getEmailRow(env: Env, id: string): Promise<EmailRow | null> {
  return await env.DB.prepare('SELECT * FROM emails WHERE id = ?').bind(id).first<EmailRow>();
}

// 按 id 批量取邮件行(管理员删除邮件前,先拿 raw_key 以便清理 R2)
export async function getEmailRowsByIds(env: Env, ids: string[]): Promise<EmailRow[]> {
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT * FROM emails WHERE id IN (${ids.map(() => '?').join(',')})`
  ).bind(...ids).all<EmailRow>();
  return results || [];
}

// 管理员物理删除邮件(D1 行)。R2 原始对象由调用方按 raw_key 另行清理。
export async function deleteEmails(env: Env, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const r = await env.DB.prepare(
    `DELETE FROM emails WHERE id IN (${ids.map(() => '?').join(',')})`
  ).bind(...ids).run();
  return r.meta?.changes || 0;
}

// 标记已读(按邮件 id)
export async function markEmailRead(env: Env, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const r = await env.DB.prepare(
    `UPDATE emails SET read = 1 WHERE id IN (${ids.map(() => '?').join(',')})`
  ).bind(...ids).run();
  return r.meta?.changes || 0;
}

// ============ v11: 订单 ============
export type BillingPeriod = 'month' | 'year';

// 创建一条待支付订单;支付平台回调到达后按 waffo_order_id 回填并置为 paid
export interface CheckoutInfo {
  checkoutUrl?: string | null;
  sessionId?: string | null;
  expiresAt?: string | null;
}
export async function createOrder(
  env: Env, userId: string, period: BillingPeriod, productId: string, amount: string, currency: string,
  checkout?: CheckoutInfo,
): Promise<{ id: string }> {
  const id = 'o' + randomHex(6);
  await env.DB.prepare(
    `INSERT INTO orders(id, user_id, period, waffo_product_id, amount, currency, status, created_at, checkout_url, checkout_session_id, checkout_expires_at)
     VALUES(?,?,?,?,?,?,'created',?,?,?,?)`
  ).bind(id, userId, period, productId, amount, currency, nowISO(),
    checkout?.checkoutUrl || null, checkout?.sessionId || null, checkout?.expiresAt || null).run();
  return { id };
}
export function validBillingPeriod(v: unknown): v is BillingPeriod { return v === 'month' || v === 'year'; }

export interface OrderRow {
  id: string; user_id: string; period: BillingPeriod; waffo_order_id: string | null;
  waffo_product_id: string | null; amount: string | null; currency: string | null;
  status: string; created_at: string; paid_at: string | null; expires_at: string | null;
  checkout_url: string | null; checkout_session_id: string | null; checkout_expires_at: string | null;
}

export type OrderView = OrderRow & { pay_deadline: string | null; expired: boolean };

// 把订单转成前端展示视图:补上真实支付截止时间。
// 优先用结账会话的 checkout_expires_at;老订单没有该字段时按 created_at + 24h(Waffo 会话有效期)兜底,
// 否则「待支付」订单永远看不到截止时间,看起来像从不过期。
export function orderView(o: OrderRow): OrderView {
  const dl = o.checkout_expires_at
    || (o.created_at ? new Date(Date.parse(o.created_at) + 24 * 3600 * 1000).toISOString() : null);
  return {
    ...o,
    pay_deadline: dl,
    expired: o.status === 'created' && !!dl && Date.parse(dl) < Date.now(),
  };
}

export async function listOrdersOfUser(env: Env, userId: string): Promise<OrderView[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 100'
  ).bind(userId).all<OrderRow>();
  return (results || []).map(orderView);
}

// 按本地订单号查,强制带 user_id —— 防止用户 A 续付/查看用户 B 的订单
export async function getOrderOfUser(env: Env, userId: string, orderId: string): Promise<OrderRow | null> {
  return env.DB.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?')
    .bind(orderId, userId).first<OrderRow>();
}

// 更新订单的结账会话信息(续付时重新生成链接)
export async function updateOrderCheckout(
  env: Env, orderId: string, info: CheckoutInfo,
): Promise<void> {
  await env.DB.prepare(
    'UPDATE orders SET checkout_url = ?, checkout_session_id = ?, checkout_expires_at = ? WHERE id = ?'
  ).bind(info.checkoutUrl || null, info.sessionId || null, info.expiresAt || null, orderId).run();
}

// 把本地待支付订单精确绑定到平台订单号(状态同步时先绑定,再走事件授权),
// 仅当本地尚未绑定任何平台订单号时执行 —— 避免误绑到别的订单。
export async function bindOrderWaffoId(
  env: Env, orderId: string, waffoOrderId: string,
): Promise<boolean> {
  const r = await env.DB.prepare(
    `UPDATE orders SET waffo_order_id = ? WHERE id = ? AND waffo_order_id IS NULL`
  ).bind(waffoOrderId, orderId).run();
  const ch = (r.meta as { changes?: number | bigint } | undefined)?.changes ?? 0;
  return Number(ch) > 0;
}

// 标记订单状态(状态同步用)
export async function setOrderStatus(
  env: Env, orderId: string, status: string, paidAt?: string | null, expiresAt?: string | null,
): Promise<void> {
  const sets = ['status = ?'];
  const vals: unknown[] = [status];
  if (paidAt !== undefined) { sets.push('paid_at = ?'); vals.push(paidAt); }
  if (expiresAt !== undefined) { sets.push('expires_at = ?'); vals.push(expiresAt); }
  vals.push(orderId);
  await env.DB.prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
}

// 列出所有待支付订单(状态同步用,按用户分组)
export async function listPendingOrders(env: Env): Promise<OrderRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM orders WHERE status = 'created' AND user_id IS NOT NULL ORDER BY created_at DESC LIMIT 500"
  ).all<OrderRow>();
  return results || [];
}

export async function adminListOrders(env: Env): Promise<Array<OrderView & { username: string }>> {
  const { results } = await env.DB.prepare(
    `SELECT o.*, u.username FROM orders o JOIN users u ON u.id = o.user_id ORDER BY o.created_at DESC LIMIT 300`
  ).all<OrderRow & { username: string }>();
  return (results || []).map(o => ({ ...orderView(o), username: o.username }));
}

// 按 Waffo 订单号找本地订单;找不到且给了 userId + period 时新建一条(回调先于本地落库的场景)
export async function upsertOrderByWaffoId(
  env: Env, waffoOrderId: string, patch: {
    userId?: string; period?: BillingPeriod; productId?: string; amount?: string; currency?: string;
    status?: string; paidAt?: string | null; expiresAt?: string | null;
  },
): Promise<OrderRow | null> {
  const existing = await env.DB.prepare('SELECT * FROM orders WHERE waffo_order_id = ?')
    .bind(waffoOrderId).first<OrderRow>();
  if (!existing) {
    if (!patch.userId || !patch.period) return null;
    const id = 'o' + randomHex(6);
    await env.DB.prepare(
      `INSERT OR IGNORE INTO orders(id, user_id, period, waffo_order_id, waffo_product_id, amount, currency, status, created_at, paid_at, expires_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(id, patch.userId, patch.period, waffoOrderId, patch.productId || null, patch.amount || null,
      patch.currency || null, patch.status || 'created', nowISO(), patch.paidAt || null, patch.expiresAt || null).run();
    return env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first<OrderRow>();
  }
  const sets: string[] = [];
  const vals: unknown[] = [];
  const put = (col: string, v: unknown) => { if (v !== undefined) { sets.push(`${col}=?`); vals.push(v); } };
  put('status', patch.status); put('paid_at', patch.paidAt); put('expires_at', patch.expiresAt);
  put('amount', patch.amount); put('currency', patch.currency); put('waffo_product_id', patch.productId);
  if (patch.period && !existing.period) put('period', patch.period);
  if (sets.length) {
    vals.push(waffoOrderId);
    await env.DB.prepare(`UPDATE orders SET ${sets.join(', ')} WHERE waffo_order_id = ?`).bind(...vals).run();
  }
  return env.DB.prepare('SELECT * FROM orders WHERE waffo_order_id = ?').bind(waffoOrderId).first<OrderRow>();
}

// ============ v11: 支付回调幂等 ============
// 首次见到该投递返回 true;平台重试同一投递时返回 false(调用方直接 200 忽略)
export async function claimWaffoEvent(env: Env, id: string, eventType: string, orderId: string, userId: string | null): Promise<boolean> {
  const r = await env.DB.prepare(
    'INSERT OR IGNORE INTO waffo_events(id, event_type, order_id, user_id, result, created_at) VALUES(?,?,?,?,?,?)'
  ).bind(id, eventType, orderId, userId, 'pending', nowISO()).run();
  const ch = (r.meta as { changes?: number | bigint } | undefined)?.changes ?? 0;
  return Number(ch) > 0;
}

export async function finishWaffoEvent(env: Env, id: string, result: string): Promise<void> {
  await env.DB.prepare('UPDATE waffo_events SET result = ? WHERE id = ?').bind(result, id).run();
}

export async function findWaffoUser(env: Env, waffoOrderId: string | null, buyerEmail: string | null): Promise<string | null> {
  if (waffoOrderId) {
    const o = await env.DB.prepare('SELECT user_id FROM orders WHERE waffo_order_id = ?')
      .bind(waffoOrderId).first<{ user_id: string }>();
    if (o) return o.user_id;
  }
  if (buyerEmail) {
    // 邮箱兜底:只有当该邮箱恰好是**唯一**一个用户绑定的主邮箱时才敢认
    const { results } = await env.DB.prepare(
      'SELECT DISTINCT user_id FROM mail_accounts WHERE lower(email) = ? LIMIT 2'
    ).bind(buyerEmail.toLowerCase()).all<{ user_id: string }>();
    if (results && results.length === 1) return results[0].user_id;
  }
  return null;
}

// ============ v11: 托管域名 ============
export interface DomainRow {
  id: string; user_id: string; domain: string; mail_account_id: string;
  status: 'pending' | 'active' | 'disabled' | 'invalid'; access: string;
  mx_verified_at: string | null; last_checked_at: string | null; created_at: string;
}

export async function countDomainsOfUser(env: Env, userId: string): Promise<number> {
  const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM domains WHERE user_id = ?').bind(userId).first<{ n: number }>();
  return Number(r?.n || 0);
}

export async function getDomainByName(env: Env, domain: string): Promise<DomainRow | null> {
  return env.DB.prepare('SELECT * FROM domains WHERE domain = ?').bind(domain.toLowerCase()).first<DomainRow>();
}

export async function getDomain(env: Env, userId: string, id: string): Promise<DomainRow | null> {
  return env.DB.prepare('SELECT * FROM domains WHERE id = ? AND user_id = ?').bind(id, userId).first<DomainRow>();
}

export async function insertDomain(env: Env, userId: string, domain: string, mailAccountId: string, access: string): Promise<DomainRow> {
  const id = 'd' + randomHex(5);
  await env.DB.prepare(
    `INSERT INTO domains(id, user_id, domain, mail_account_id, status, access, created_at) VALUES(?,?,?,?, 'pending', ?, ?)`
  ).bind(id, userId, domain, mailAccountId, access, nowISO()).run();
  return (await getDomainByName(env, domain))!;
}

export async function updateDomain(
  env: Env, id: string, patch: { status?: string; access?: string; mxVerifiedAt?: string | null; checkedAt?: string },
): Promise<void> {
  const sets: string[] = []; const vals: unknown[] = [];
  const put = (c: string, v: unknown) => { if (v !== undefined) { sets.push(`${c}=?`); vals.push(v); } };
  put('status', patch.status); put('access', patch.access);
  put('mx_verified_at', patch.mxVerifiedAt); put('last_checked_at', patch.checkedAt);
  if (!sets.length) return;
  vals.push(id);
  await env.DB.prepare(`UPDATE domains SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
}

export async function listDomainsOfUser(env: Env, userId: string): Promise<DomainRow[]> {
  const { results } = await env.DB.prepare('SELECT * FROM domains WHERE user_id = ? ORDER BY created_at DESC')
    .bind(userId).all<DomainRow>();
  return results || [];
}

export async function listAllDomains(env: Env): Promise<Array<DomainRow & { username: string }>> {
  const { results } = await env.DB.prepare(
    `SELECT d.*, u.username FROM domains d JOIN users u ON u.id = d.user_id ORDER BY d.created_at DESC`
  ).all<DomainRow & { username: string }>();
  return results || [];
}

// 生效中的托管域名(pending / disabled 的不收信)
export async function listActiveDomainNames(env: Env): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT domain FROM domains WHERE status = 'active'").all<{ domain: string }>();
  return (results || []).map(r => r.domain);
}

export async function deleteDomain(env: Env, id: string): Promise<void> {
  const row = await env.DB.prepare('SELECT id FROM domains WHERE id = ?').bind(id).first<{ id: string }>();
  if (!row) return;
  await env.DB.prepare('DELETE FROM mail_account_saves WHERE mail_account_id IN (SELECT mail_account_id FROM domains WHERE id = ?)').bind(id).run();
  await env.DB.prepare('DELETE FROM user_aliases WHERE mail_account_id IN (SELECT mail_account_id FROM domains WHERE id = ?)').bind(id).run();
  await env.DB.prepare('DELETE FROM mail_accounts WHERE id IN (SELECT mail_account_id FROM domains WHERE id = ?)').bind(id).run();
  await env.DB.prepare('DELETE FROM domains WHERE id = ?').bind(id).run();
}

// ============ v11: 已保存的共享邮箱 ============
// 用户按地址查到的 public / subscriber 邮箱记在这里,之后与自己的邮箱一起出现在可用列表;
// 每次列出后仍按 authz 重新校验(策略被改回 private 时自动失效,不会越权)。
export async function saveMailAccountForUser(env: Env, userId: string, mailAccountId: string): Promise<void> {
  await env.DB.prepare(
    'INSERT OR IGNORE INTO mail_account_saves(user_id, mail_account_id, created_at) VALUES(?,?,?)'
  ).bind(userId, mailAccountId, nowISO()).run();
}

export async function unsaveMailAccountForUser(env: Env, userId: string, mailAccountId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM mail_account_saves WHERE user_id = ? AND mail_account_id = ?')
    .bind(userId, mailAccountId).run();
}
