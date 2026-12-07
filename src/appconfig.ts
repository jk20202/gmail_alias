// v3 SaaS: 运营配置中心(管理员热更新)
//
// 设计目标: 凡是「运营会改的数值」—— 定价、套餐权益、资源默认策略、收信参数、
// Webhook 参数、别名规则 —— 一律存数据库,由管理员在后台修改,改完立刻生效,
// 不需要改代码、提交、部署。
//
// 存储与生效方式:
//   - 整份配置以 JSON 存在 settings 表的 app_config 一行(复用 getSetting/setSetting 的表)
//   - 进程内单份缓存: 读取走 peekAppConfig()(同步,零 IO);保存时整体替换缓存
//     单进程部署下「保存即生效」,不存在多副本缓存不一致
//   - 深合并默认值: 以后代码里新增字段,老数据自动补默认值,不需要迁移脚本
//
// ⚠ 本文件不得 import ./db —— db.ts 为了按套餐生效需要反过来 import 这里,
//   否则形成循环依赖。所以这里直接用 env.DB 写 SQL。
import type { Env, AccessPolicy, PlanId } from './types';

export const PLAN_IDS: readonly PlanId[] = ['free', 'pro'];
export const ACCESS_POLICIES: readonly AccessPolicy[] = ['private', 'public', 'subscriber'];

export const ACCESS_POLICY_LABEL: Record<AccessPolicy, string> = {
  private: '仅自己',
  public: '公开免费',
  subscriber: '仅订阅用户',
};

// 单个套餐的权益。数量类字段约定: 0 = 不限制。
export interface PlanLimits {
  label: string;                    // 套餐显示名(首页定价、账户页都会用)
  max_active_aliases: number;       // 同时生效的别名数
  alias_ttl_hours: number;          // 别名有效期(小时)
  alias_renewable: boolean;         // 是否允许手动续期
  max_mail_accounts: number;        // 可托管主邮箱数
  max_domains: number;              // 可托管域名数(此项 0 = 不可托管)
  max_webhooks: number;             // Webhook 订阅数
  use_subscriber_resources: boolean; // 能否使用「仅订阅用户」的邮箱/域名
  share_resources: boolean;         // 能否把自己的邮箱/域名公开给别人用
}

export interface AppConfig {
  site: {
    name: string;
    tagline: string;
    support_email: string;
  };
  pricing: {
    currency: string;               // ISO 货币代码,如 USD
    symbol: string;                 // 展示符号,如 $
    monthly_price: number;
    yearly_price: number;
    yearly_enabled: boolean;
  };
  plans: Record<PlanId, PlanLimits>;
  resources: {
    mailbox_default_access: AccessPolicy;  // 新托管邮箱的默认策略
    domain_default_access: AccessPolicy;   // 新托管域名的默认策略
    allow_user_share: boolean;              // 总开关: 是否允许非管理员公开自己的资源
  };
  mail: {
    forward_address: string;        // 统一转发地址(用户在自己邮箱里把邮件转发到它)
    recv_domain: string;            // 收信域名
    catchall_account_id: string;    // 归属失败时的兜底邮箱 id;留空 = 拒收并记入收信诊断
    raw_max_mb: number;             // 单封邮件原始内容上限(MiB)
    smtp_hostname: string;          // 自建 SMTP 的主机名(托管域名的 MX 指向它),如 mx1.koola.cc.cd
    hosted_domains_enabled: boolean;// 是否开放用户自助托管域名
  };
  alias: {
    unsupported_domains: string[];  // 不支持加号别名的邮箱域名(QQ/163 等),每行一个
    label_min_len: number;
    label_max_len: number;
  };
  webhook: {
    dedup_ttl_seconds: number;      // 同一封邮件对同一订阅的去重窗口
    timeout_ms: number;             // 单次推送超时
  };
  verification: {
    enabled: boolean;               // 是否开启托管目标健康检查
    interval_minutes: number;       // 检查间隔(分钟),0 = 每次 cron 都检查
    webhook_url: string;            // 状态变为「失效」时向该地址推送告警 JSON;留空 = 不推送
  };
}

// 默认值 = 「管理员从未改过」时的行为。数值仅作初始占位,以管理员后台为准。
export const DEFAULT_APP_CONFIG: AppConfig = {
  site: {
    name: '中转邮局',
    tagline: '一个收件箱，管住所有别名 · 邮件聚合查询 · Webhook 实时推送',
    support_email: '',
  },
  pricing: {
    currency: 'USD',
    symbol: '$',
    monthly_price: 19,
    yearly_price: 190,
    yearly_enabled: true,
  },
  plans: {
    free: {
      label: '免费版',
      max_active_aliases: 5,
      alias_ttl_hours: 1,
      alias_renewable: true,
      max_mail_accounts: 1,
      max_domains: 0,
      max_webhooks: 2,
      use_subscriber_resources: false,
      share_resources: true,
    },
    pro: {
      label: '订阅版',
      max_active_aliases: 50,
      alias_ttl_hours: 24,
      alias_renewable: true,
      max_mail_accounts: 0,
      max_domains: 3,
      max_webhooks: 10,
      use_subscriber_resources: true,
      share_resources: true,
    },
  },
  resources: {
    mailbox_default_access: 'private',
    domain_default_access: 'private',
    allow_user_share: true,
  },
  mail: {
    forward_address: '',
    recv_domain: '',
    catchall_account_id: '',
    raw_max_mb: 25,
    smtp_hostname: '',
    hosted_domains_enabled: true,
  },
  alias: {
    unsupported_domains: [
      'qq.com', '163.com', '126.com', 'yeah.net', 'foxmail.com',
      'sina.com', 'sina.cn', 'sohu.com', 'aliyun.com', '139.com', '189.cn', 'tom.com',
    ],
    label_min_len: 1,
    label_max_len: 32,
  },
  webhook: {
    dedup_ttl_seconds: 3600,
    timeout_ms: 10000,
  },
  verification: {
    enabled: true,
    interval_minutes: 60,
    webhook_url: '',
  },
};

// ============ 字段规范(校验 + 后台表单共用同一份定义) ============
export type FieldType = 'string' | 'number' | 'boolean' | 'access' | 'string_list';
export interface ConfigFieldSpec {
  path: string;                       // 'plans.free.max_active_aliases'
  label: string;                      // 中文名
  type: FieldType;
  min?: number;
  max?: number;
  maxLen?: number;
  help?: string;
  unit?: string;
}

const PLAN_FIELDS: Array<ConfigFieldSpec & { path: string }> = [
  { path: '.label', label: '套餐名称', type: 'string', maxLen: 30 },
  { path: '.max_active_aliases', label: '同时生效的别名', type: 'number', min: 0, max: 100000, unit: '个', help: '0 = 不限制' },
  { path: '.alias_ttl_hours', label: '别名有效期', type: 'number', min: 1, max: 8760, unit: '小时' },
  { path: '.alias_renewable', label: '允许手动续期', type: 'boolean' },
  { path: '.max_mail_accounts', label: '托管主邮箱', type: 'number', min: 0, max: 100000, unit: '个', help: '0 = 不限制' },
  { path: '.max_domains', label: '托管域名', type: 'number', min: 0, max: 100000, unit: '个', help: '0 = 不可托管(留空即关闭该套餐的域名功能)' },
  { path: '.max_webhooks', label: 'Webhook 订阅', type: 'number', min: 0, max: 100000, unit: '个', help: '0 = 不限制' },
  { path: '.use_subscriber_resources', label: '使用「仅订阅用户」的邮箱与域名', type: 'boolean' },
  { path: '.share_resources', label: '可将自己的邮箱 / 域名公开给别人', type: 'boolean' },
];

function planSpecs(plan: PlanId, planLabel: string): ConfigFieldSpec[] {
  return PLAN_FIELDS.map(f => ({ ...f, path: `plans.${plan}${f.path}`, label: planLabel + ' · ' + f.label }));
}

export const CONFIG_FIELD_SPECS: ConfigFieldSpec[] = [
  { path: 'site.name', label: '站点名称', type: 'string', min: 1, maxLen: 60 },
  { path: 'site.tagline', label: '站点副标题', type: 'string', maxLen: 120 },
  { path: 'site.support_email', label: '联系邮箱', type: 'string', maxLen: 120 },
  { path: 'pricing.currency', label: '货币代码', type: 'string', min: 3, max: 3, maxLen: 3, help: 'ISO 代码,如 USD' },
  { path: 'pricing.symbol', label: '货币符号', type: 'string', maxLen: 4 },
  { path: 'pricing.monthly_price', label: '月付价格', type: 'number', min: 0, max: 1000000 },
  { path: 'pricing.yearly_price', label: '年付价格', type: 'number', min: 0, max: 1000000 },
  { path: 'pricing.yearly_enabled', label: '开放年付', type: 'boolean' },
  ...planSpecs('free', '免费版'),
  ...planSpecs('pro', '订阅版'),
  { path: 'resources.mailbox_default_access', label: '新托管邮箱默认策略', type: 'access' },
  { path: 'resources.domain_default_access', label: '新托管域名默认策略', type: 'access' },
  { path: 'resources.allow_user_share', label: '允许普通用户公开自己的资源', type: 'boolean', help: '关闭后只有管理员能设为「公开免费 / 仅订阅用户」' },
  { path: 'mail.forward_address', label: '统一转发地址', type: 'string', maxLen: 200, help: '用户在自己邮箱里把邮件自动转发到这个地址' },
  { path: 'mail.recv_domain', label: '收信域名', type: 'string', maxLen: 200 },
  { path: 'mail.catchall_account_id', label: '兜底邮箱 ID', type: 'string', maxLen: 64, help: '归属失败的邮件交给它;留空 = 拒收并记入收信诊断(多租户建议留空)' },
  { path: 'mail.raw_max_mb', label: '单封邮件上限', type: 'number', min: 1, max: 100, unit: 'MiB' },
  { path: 'mail.smtp_hostname', label: 'SMTP 主机名', type: 'string', maxLen: 200, help: '用户把托管域名的 MX 指向它(需有 A 记录到本服务器),留空 = 不开放自助托管域名' },
  { path: 'mail.hosted_domains_enabled', label: '开放用户自助托管域名', type: 'boolean' },
  { path: 'alias.unsupported_domains', label: '不支持别名的邮箱域名', type: 'string_list', help: '每行一个,如 qq.com' },
  { path: 'alias.label_min_len', label: '别名标签最短长度', type: 'number', min: 1, max: 64, unit: '字符' },
  { path: 'alias.label_max_len', label: '别名标签最长长度', type: 'number', min: 1, max: 64, unit: '字符' },
  { path: 'webhook.dedup_ttl_seconds', label: '推送去重窗口', type: 'number', min: 60, max: 86400, unit: '秒' },
  { path: 'webhook.timeout_ms', label: '单次推送超时', type: 'number', min: 1000, max: 120000, unit: '毫秒' },
  { path: 'verification.enabled', label: '开启托管目标健康检查', type: 'boolean', help: '定期验证托管邮箱能否登录、托管域名 MX 是否仍指向本站;失效后自动停用,不再收信' },
  { path: 'verification.interval_minutes', label: '健康检查间隔', type: 'number', min: 0, max: 10080, unit: '分钟', help: '0 = 每分钟检查' },
  { path: 'verification.webhook_url', label: '失效告警 Webhook', type: 'string', maxLen: 300, help: '托管目标由正常变为失效时 POST 一条 JSON 告警;留空 = 不推送' },
];

// ============ 工具 ============
function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function setPath(obj: unknown, path: string, value: unknown): void {
  const segs = path.split('.');
  let cur = obj as Record<string, unknown>;
  for (let i = 0; i < segs.length - 1; i++) {
    if (cur[segs[i]] === null || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {};
    cur = cur[segs[i]] as Record<string, unknown>;
  }
  cur[segs[segs.length - 1]] = value;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

export function isAccessPolicy(v: unknown): v is AccessPolicy {
  return typeof v === 'string' && (ACCESS_POLICIES as readonly string[]).indexOf(v) >= 0;
}

// 把一个输入值按字段规范转成合法值;不合法返回 null(表示拒绝)。
export function coerceField(spec: ConfigFieldSpec, raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  const where = spec.label;
  if (spec.type === 'number') {
    const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof n !== 'number' || !Number.isFinite(n)) return { ok: false, error: `${where}: 必须是数字` };
    const v = Math.round(n * 100) / 100;
    if (spec.min !== undefined && v < spec.min) return { ok: false, error: `${where}: 不能小于 ${spec.min}` };
    if (spec.max !== undefined && v > spec.max) return { ok: false, error: `${where}: 不能大于 ${spec.max}` };
    return { ok: true, value: v };
  }
  if (spec.type === 'boolean') {
    if (typeof raw !== 'boolean') return { ok: false, error: `${where}: 必须是开关值` };
    return { ok: true, value: raw };
  }
  if (spec.type === 'access') {
    if (!isAccessPolicy(raw)) return { ok: false, error: `${where}: 无效的访问策略` };
    return { ok: true, value: raw };
  }
  if (spec.type === 'string_list') {
    const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\n,]/) : null;
    if (!arr) return { ok: false, error: `${where}: 格式错误` };
    const list: string[] = [];
    for (const item of arr) {
      const s = String(item).trim().toLowerCase().replace(/^@/, '');
      if (!s) continue;
      if (s.length > 190 || !/^[a-z0-9.-]+$/.test(s)) return { ok: false, error: `${where}: 「${s}」不是合法域名` };
      if (list.indexOf(s) < 0) list.push(s);
    }
    if (list.length > 500) return { ok: false, error: `${where}: 条目过多` };
    return { ok: true, value: list };
  }
  // string
  if (raw === null || raw === undefined) return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: `${where}: 必须是文本` };
  const s = raw.trim();
  if (spec.min !== undefined && s.length < spec.min) return { ok: false, error: `${where}: 至少 ${spec.min} 个字符` };
  if (spec.maxLen !== undefined && s.length > spec.maxLen) return { ok: false, error: `${where}: 最多 ${spec.maxLen} 个字符` };
  return { ok: true, value: s };
}

// 基于 base(通常是默认值)套用 patch,只认 CONFIG_FIELD_SPECS 里登记过的字段。
// 返回新对象,不修改入参。任何非法值都会使整体失败(不做部分保存,避免半套配置)。
export function applyConfigPatch(base: AppConfig, patch: unknown): { config: AppConfig; changed: string[] } | { error: string } {
  const out = clone(base);
  const changed: string[] = [];
  if (patch === null || typeof patch !== 'object') return { error: '配置格式错误' };
  for (const spec of CONFIG_FIELD_SPECS) {
    const raw = getPath(patch, spec.path);
    if (raw === undefined) continue;           // 未提交的字段保持原值
    const r = coerceField(spec, raw);
    if (!r.ok) return { error: r.error };
    if (JSON.stringify(getPath(out, spec.path)) !== JSON.stringify(r.value)) changed.push(spec.path);
    setPath(out, spec.path, r.value);
  }
  // 跨字段约束
  if (out.alias.label_min_len > out.alias.label_max_len) {
    return { error: '别名标签最短长度不能大于最长长度' };
  }
  if (out.mail.forward_address && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(out.mail.forward_address)) {
    return { error: '统一转发地址不是合法的邮箱地址' };
  }
  if (out.mail.recv_domain && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(out.mail.recv_domain)) {
    return { error: '收信域名不是合法的域名' };
  }
  if (out.mail.smtp_hostname && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(out.mail.smtp_hostname)) {
    return { error: 'SMTP 主机名不是合法的域名' };
  }
  return { config: out, changed };
}

// ============ 缓存与读写 ============
const STORAGE_KEY = 'app_config';
let cache: AppConfig | null = null;

// 同步读取(零 IO)。要求启动时已 await 过 getAppConfig();未加载时回退默认值。
export function peekAppConfig(_env: Env): AppConfig {
  return cache || DEFAULT_APP_CONFIG;
}

export async function getAppConfig(env: Env): Promise<AppConfig> {
  if (cache) return cache;
  let stored: unknown = null;
  try {
    const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?')
      .bind(STORAGE_KEY).first<{ value: string }>();
    if (row?.value) stored = JSON.parse(row.value);
  } catch (e) {
    console.error('load app_config failed, using defaults:', e);
  }
  // 库里没有 / 解析失败 → 全默认;有 → 在默认值之上套用(未知字段与非法值被丢弃)
  const applied = stored ? applyConfigPatch(DEFAULT_APP_CONFIG, stored) : { config: clone(DEFAULT_APP_CONFIG) };
  cache = 'config' in applied ? applied.config : clone(DEFAULT_APP_CONFIG);
  return cache;
}

export async function saveAppConfig(env: Env, config: AppConfig): Promise<void> {
  const final = applyConfigPatch(DEFAULT_APP_CONFIG, config);
  if (!('config' in final)) throw new Error(final.error);
  await env.DB.prepare(
    'INSERT INTO settings(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).bind(STORAGE_KEY, JSON.stringify(final.config)).run();
  cache = final.config;
}

export function resetAppConfigCacheForTest(): void { cache = null; }

// 可以公开给未登录访客的部分(首页定价、套餐对比用)。只挑展示要用的键,
// 其余(收信参数、兜底邮箱、别名规则等)一律不出站。
export function publicAppConfig(cfg: AppConfig) {
  return {
    site: { name: cfg.site.name, tagline: cfg.site.tagline, support_email: cfg.site.support_email },
    pricing: clone(cfg.pricing),
    plans: clone(cfg.plans),
    resources: { allow_user_share: cfg.resources.allow_user_share },
    mail: {
      recv_domain: cfg.mail.recv_domain,
      hosted_domains_enabled: !!cfg.mail.smtp_hostname && cfg.mail.hosted_domains_enabled,
    },
  };
}

// ============ 套餐判定(所有「这个用户能用什么」都从这里出) ============
export interface PlanState {
  plan: PlanId;
  expires_at: string | null;
  active: boolean;       // 订阅是否生效(pro 且未过期;管理员恒为 true)
}

export async function getPlanState(env: Env, userId: string): Promise<PlanState> {
  const row = await env.DB.prepare('SELECT is_admin, plan, plan_expires_at FROM users WHERE id = ?')
    .bind(userId).first<{ is_admin: number; plan?: string | null; plan_expires_at?: string | null }>();
  const plan: PlanId = row?.plan === 'pro' ? 'pro' : 'free';
  const expiresAt = row?.plan_expires_at || null;
  const notExpired = !expiresAt || new Date(expiresAt).getTime() > Date.now();
  const active = row?.is_admin === 1 || (plan === 'pro' && notExpired);
  return { plan: active ? 'pro' : 'free', expires_at: expiresAt, active };
}

export async function planLimitsFor(env: Env, userId: string): Promise<PlanLimits> {
  const state = await getPlanState(env, userId);
  return peekAppConfig(env).plans[state.plan];
}

// 别名有效期(毫秒) —— db.ts 创建 / 恢复 / 续期别名都用这一个口径
export function aliasTtlMs(limits: PlanLimits): number {
  return Math.max(1, limits.alias_ttl_hours) * 3600 * 1000;
}

// 该邮箱域名是否不支持加号别名(配置优先,默认清单兜底)
export function isUnsupportedAliasDomain(env: Env, domain: string): boolean {
  const d = (domain || '').toLowerCase();
  return peekAppConfig(env).alias.unsupported_domains.indexOf(d) >= 0;
}

// ============ 访问策略的写入权限 ============
// 「谁能把资源设成 public / subscriber」与「谁能使用」是两件事:
//   使用 → src/authz.ts;设置 → 这里。
// 管理员随时可以;普通用户需要 总开关 + 自己套餐允许。
export async function canSetAccessPolicy(env: Env, userId: string, policy: AccessPolicy): Promise<boolean> {
  if (policy === 'private') return true;
  const cfg = peekAppConfig(env);
  if (!cfg.resources.allow_user_share) {
    const row = await env.DB.prepare('SELECT is_admin FROM users WHERE id = ?').bind(userId).first<{ is_admin: number }>();
    return row?.is_admin === 1;
  }
  const limits = await planLimitsFor(env, userId);
  return limits.share_resources;
}
