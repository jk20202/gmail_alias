// 所有 HTTP 路由处理 - 按模块分组,每个函数接收 ctx 返回 Response
import type { Env, SafeUser, FetchParams, Email, AccessPolicy } from './types';
import * as db from './db';
import {
  buildAuthURL, handleOAuthCallback, checkAccountAuthStatus, startDeviceFlow, pollDeviceFlow,
  startGoogleDeviceFlow, pollGoogleDeviceFlow, getGoogleCreds, saveGoogleCreds, googleConfigStatus,
} from './oauth';
import { fetchEmails, markEmailsRead, markEmailsReadBySender, toEmail } from './emailService';
import { sha256, randomLabel, nowISO, encrypt } from './utils';
import { pollAndPush, sendTestEvent } from './webhook';
import {
  getAppConfig, saveAppConfig, applyConfigPatch, peekAppConfig, planLimitsFor, aliasTtlMs,
  canSetAccessPolicy, getPlanState, CONFIG_FIELD_SPECS, ACCESS_POLICY_LABEL,
  isAccessPolicy, DEFAULT_APP_CONFIG, publicAppConfig, isUnsupportedAliasDomain,
} from './appconfig';
import { authorizeMailAccount, canReadEmail, RESOURCE_UNAVAILABLE_MSG } from './authz';
import { checkOutboundUrl } from './safeurl';
import * as waffo from './waffo';
import * as domains from './domains';
import * as verifyModule from './verify';

// 路由上下文
export interface Ctx {
  env: Env;
  req: Request;
  url: URL;
  user?: SafeUser;        // session 用户(可选)
  rawUser?: SafeUser;     // 用于内部解析凭据 (含 alias 关联)
  body?: any;
}

// ============ 中间件: 提取 session 用户 ============
// 热路径优化: session -> userId(KV 缓存) -> 基础用户(isolate 内存缓存),
// 不再每个请求都跑 toSafeUser() 里的 3 次关联查询(mail_accounts / 主别名 / 别名计数)。
// 需要完整资料(含邮箱列表、别名)的接口请改用 requireSessionFull()。
async function requireSession(ctx: Ctx): Promise<SafeUser> {
  const auth = ctx.req.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) throw new HTTPError(401, '未登录或会话过期');
  const token = auth.slice(7);
  const userId = await db.getSessionUserId(ctx.env, token);
  if (!userId) throw new HTTPError(401, '未登录或会话过期');
  const basic = await db.getUserBasic(ctx.env, userId);
  if (!basic) throw new HTTPError(401, '未登录或会话过期');
  return {
    id: basic.id,
    username: basic.username,
    api_key: '',
    is_admin: basic.is_admin,
    disabled: basic.disabled,
    mail_accounts: [],
    alias: null,
    active_alias_count: 0,
    created_at: basic.created_at,
    last_login: basic.last_login || null,
    plan: basic.plan,
    plan_expires_at: basic.plan_expires_at,
    plan_active: basic.plan_active,
  };
}

// 需要完整用户资料(关联邮箱列表 / 别名)时使用
async function requireSessionFull(ctx: Ctx): Promise<SafeUser> {
  const auth = ctx.req.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) throw new HTTPError(401, '未登录或会话过期');
  const token = auth.slice(7);
  const user = await db.getSessionUser(ctx.env, token);
  if (!user) throw new HTTPError(401, '未登录或会话过期');
  return user;
}

async function requireAdmin(ctx: Ctx): Promise<SafeUser> {
  const user = await requireSession(ctx);
  if (!user.is_admin) throw new HTTPError(403, '需要管理员权限');
  return user;
}

async function requireApiKey(ctx: Ctx): Promise<SafeUser> {
  const key = ctx.url.searchParams.get('key');
  if (!key) throw new HTTPError(401, '缺少 API Key');
  const user = await db.getUserByApiKey(ctx.env, key);
  if (!user) throw new HTTPError(401, '无效的 API Key');
  return user;
}

// 自定义错误
export class HTTPError extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}

// ============ 工具 ============
function ok(data: unknown, msg = 'success') {
  return Response.json({ code: 0, msg, data });
}
function fail(msg: string, status = 400, code = 1) {
  return Response.json({ code, msg, data: null }, { status });
}

// 解析 JSON body
async function parseBody(req: Request): Promise<any> {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

// ============ 页面 ============
const SPA_PAGES = ['/mail', '/account', '/mailbox', '/webhook', '/docs', '/users', '/settings', '/pricing', '/coupons', '/hosting', '/logs', '/login'];

// HTML 统一禁用缓存: 防止 CDN 边缘缓存旧版前端导致登录等功能失效;读完整 body 避免流式截断
async function htmlNoCache(resp: Response): Promise<Response> {
  const body = await resp.arrayBuffer();
  const h = new Headers(resp.headers);
  h.set('Cache-Control', 'no-cache, no-store, must-revalidate, proxy-no-cache');
  h.set('Pragma', 'no-cache');
  h.set('Surrogate-Control', 'no-store');
  h.set('Content-Length', body.byteLength.toString());
  return new Response(body, { status: resp.status, headers: h, statusText: resp.statusText });
}

// 根路径 = 产品落地页(独立页面,未登录访客入口;已登录由落地页脚本跳转到控制台)
export async function landingPage(ctx: Ctx): Promise<Response> {
  const resp = await ctx.env.ASSETS.fetch(new Request('http://localhost/landing.html', { method: 'GET' }));
  return htmlNoCache(resp);
}

export async function indexPage(ctx: Ctx): Promise<Response> {
  // 走 [assets] 绑定,直接 fetch 静态资源
  const url = new URL(ctx.req.url);
  // 归一化: 去掉末尾斜杠,避免 /account/ 这类路径无法匹配
  const p = url.pathname.replace(/\/+$/, '') || '/';
  if (p === '/') return landingPage(ctx);
  // 任意 SPA 子路径(如 /mail /account /settings)都返回 index.html,
  // 使各功能页拥有独立、可分享、可书签、刷新不 404 的 URL
  if (SPA_PAGES.includes(p)) {
    const resp = await ctx.env.ASSETS.fetch(new Request('http://localhost/', { method: 'GET' }));
    return htmlNoCache(resp);
  }
  // 其他静态文件交给 ASSETS
  return ctx.env.ASSETS.fetch(ctx.req);
}

export async function health(ctx: Ctx): Promise<Response> {
  const users = await db.listUsers(ctx.env);
  return ok({ status: 'ok', users: users.length });
}

// ============ Auth ============
export async function authLogin(ctx: Ctx): Promise<Response> {
  const { username, password } = ctx.body;
  if (!username || !password) return fail('账户不存在,或是密码不匹配', 401);
  const raw = await db.getUserByUsername(ctx.env, username);
  if (!raw) return fail('账户不存在,或是密码不匹配', 401);
  const hashed = await sha256(password);
  if (raw.password !== hashed) return fail('账户不存在,或是密码不匹配', 401);
  // 禁用用户禁止登录 (同样返回统一提示,不暴露账户存在性)
  if (raw.disabled === 1) return fail('账户不存在,或是密码不匹配', 401);
  const token = await db.createSession(ctx.env, raw.id);
  // v9: 登录成功后写入 last_login,前端「基本信息」板块展示
  await db.touchLastLogin(ctx.env, raw.id);
  const user = await db.getUserById(ctx.env, raw.id);
  return ok({ session_token: token, user });
}

export async function authRegister(ctx: Ctx): Promise<Response> {
  const allowed = await db.getSetting(ctx.env, 'allow_registration');
  if (allowed !== 'true') return fail('管理员已关闭注册功能', 403);
  const { username, password } = ctx.body;
  if (!username || username.length < 3) return fail('用户名至少3个字符');
  if (!password || password.length < 6) return fail('密码至少6个字符');
  const user = await db.createUser(ctx.env, username, password, false);
  if (!user) return fail('用户名已存在', 409);
  return ok(user);
}

export async function authLogout(ctx: Ctx): Promise<Response> {
  const auth = ctx.req.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) {
    await db.deleteSession(ctx.env, auth.slice(7));
  }
  return ok(null);
}

// 用户自助修改密码
export async function accountChangePassword(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const { old_password, new_password } = ctx.body;
  if (!old_password || !new_password) return fail('请填写原密码和新密码');
  if (new_password.length < 6) return fail('新密码至少 6 个字符');
  const raw = await db.getUserByUsername(ctx.env, user.username);
  if (!raw) return fail('用户不存在', 404);
  const oldHash = await sha256(old_password);
  if (raw.password !== oldHash) return fail('原密码错误', 401);
  const newHash = await sha256(new_password);
  await db.updateUserPassword(ctx.env, user.id, newHash);
  await db.addLog(ctx.env, user.id, user.username, '', 'change_password', '修改了密码');
  return ok(null);
}

export async function authMe(ctx: Ctx): Promise<Response> {
  const user = await requireSessionFull(ctx);
  return ok(user);
}

// ============ Admin ============
export async function adminListUsers(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  const users = await db.listUsers(ctx.env);
  return ok(users);
}

export async function adminCreateUser(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const { username, password, is_admin } = ctx.body;
  const user = await db.createUser(ctx.env, username, password, !!is_admin);
  if (!user) return fail('用户名已存在', 409);
  await db.addLog(ctx.env, admin.id, admin.username, '', 'create_user', `创建了用户 ${username}`);
  return ok(user);
}

export async function adminUpdateUser(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const userId = ctx.url.pathname.split('/')[4];
  const { username, password, is_admin, disabled } = ctx.body;
  // 用户名若修改需校验唯一性
  if (username !== undefined) {
    const exist = await db.getUserByUsername(ctx.env, username);
    if (exist && exist.id !== userId) return fail('用户名已存在', 409);
  }
  const user = await db.updateUser(ctx.env, userId, {
    username, password, isAdmin: is_admin, disabled,
  });
  if (!user) return fail('用户不存在', 404);
  await db.addLog(ctx.env, admin.id, admin.username, '', 'update_user', `更新了用户 ${user.username}`);
  return ok(user);
}

// 管理员为指定用户设置别名 (管理员编辑用户时的别名设置)
// 路径 /api/admin/users/:id/alias
export async function adminSetUserAlias(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const userId = ctx.url.pathname.split('/')[4];
  const { mail_account_id, label } = ctx.body;
  if (!mail_account_id || !label) return fail('邮箱和别名标签必填');
  const result = await db.adminSetAlias(ctx.env, userId, mail_account_id, label);
  if (result.err) return fail(result.err);
  await db.addLog(ctx.env, admin.id, admin.username, '', 'admin_set_alias', `为用户 ${userId} 设置别名 ${result.alias?.full}`);
  return ok(result.alias);
}

export async function adminDeleteUser(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const userId = ctx.url.pathname.split('/')[4];  // 通过 is_admin 字段判断,而非硬编码 id='admin'(因为用户 id 是随机 hex)
  const targetUser = await db.getUserById(ctx.env, userId);
  if (!targetUser) return fail('用户不存在', 404);
  if (targetUser.is_admin) return fail('不能删除管理员账户');
  const ok2 = await db.deleteUser(ctx.env, userId);
  if (!ok2) return fail('用户不存在', 404);
  await db.addLog(ctx.env, admin.id, admin.username, '', 'delete_user', `删除了用户 ${targetUser.username}`);
  return ok(null);
}

export async function adminStats(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  const [summary, accounts] = await Promise.all([
    db.statsSummary(ctx.env),
    db.adminListAllAccounts(ctx.env),
  ]);
  return ok({ summary: { ...summary, mail_account_count: accounts.length } });
}

// 分页查询日志 (每页 100 条)
export async function adminLogs(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  const page = parseInt(ctx.url.searchParams.get('page') || '1', 10);
  const result = await db.listLogsPaged(ctx.env, page, 100);
  return ok(result);
}

export async function adminUpdateSettings(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const { allow_registration } = ctx.body;
  await db.setSetting(ctx.env, 'allow_registration', allow_registration ? 'true' : 'false');
  await db.addLog(ctx.env, admin.id, admin.username, '', 'update_settings', `注册开关: ${allow_registration}`);
  return ok({ allow_registration });
}

export async function adminGetSettings(ctx: Ctx): Promise<Response> {
  const allowed = await db.getSetting(ctx.env, 'allow_registration');
  return ok({ allow_registration: allowed === 'true' });
}

export async function adminListAllAccounts(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  return ok(await db.adminListAllAccounts(ctx.env));
}

// 管理员: 修改任意邮箱的访问策略(三态)。兼容旧前端的 is_public 入参。
export async function adminUpdateAccount(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  // /api/admin/mail_accounts/{id}
  const id = ctx.url.pathname.split('/').pop()!;
  const access = parseAccessInput(ctx.body);
  if (!access) return fail('缺少访问策略');
  await db.adminUpdateMailAccount(ctx.env, id, undefined, access);
  const acct = await db.adminListAllAccounts(ctx.env);
  const target = acct.find(a => a.id === id);
  await db.addLog(ctx.env, admin.id, admin.username, target?.email || id, 'admin_update_account', `访问策略改为「${ACCESS_POLICY_LABEL[access]}」`);
  return ok({ id, access });
}

// v3: 管理员设置用户套餐(「我可自定义设置某个用户是否需要付费订阅」)
// PUT /api/admin/users/:id/plan  { plan: 'free'|'pro', expires_at: ISO | null }
export async function adminSetUserPlan(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const userId = ctx.url.pathname.split('/')[4];
  const plan = ctx.body?.plan;
  if (plan !== 'free' && plan !== 'pro') return fail('套餐只能是 free 或 pro');
  let expiresAt: string | null = null;
  if (plan === 'pro' && ctx.body?.expires_at) {
    const t = new Date(String(ctx.body.expires_at)).getTime();
    if (Number.isNaN(t)) return fail('到期时间格式无效');
    expiresAt = new Date(t).toISOString();
  }
  const target = await db.getUserById(ctx.env, userId);
  if (!target) return fail('用户不存在', 404);
  const user = await db.setUserPlan(ctx.env, userId, plan, expiresAt);
  await db.addLog(
    ctx.env, admin.id, admin.username, target.username, 'set_plan',
    `套餐设为 ${plan === 'pro' ? '订阅版' : '免费版'}${expiresAt ? '(至 ' + expiresAt + ')' : plan === 'pro' ? '(不过期)' : ''}`,
  );
  return ok(user);
}

export async function adminDeleteAccount(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const id = ctx.url.pathname.split('/').pop()!;
  const ok2 = await db.adminDeleteMailAccount(ctx.env, id);
  if (!ok2) return fail('邮箱账号不存在', 404);
  await db.addLog(ctx.env, admin.id, admin.username, '', 'admin_delete_account', `删除了邮箱 ${id}`);
  return ok(null);
}

// ============ Account 自助 ============
export async function accountSelf(ctx: Ctx): Promise<Response> {
  const user = await requireSessionFull(ctx);
  return ok(user);
}

export async function accountRegenApiKey(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const updated = await db.regenerateApiKey(ctx.env, user.id);
  if (!updated) return fail('用户不存在', 404);
  await db.addLog(ctx.env, user.id, user.username, '', 'regen_api_key', '重新生成了API Key');
  return ok(updated);
}

export async function accountListAccounts(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const accounts = await db.listMailAccounts(ctx.env, user.id);
  return ok(accounts);
}

// 启动 OAuth 绑定 (Authorization Code Flow)
// Gmail 默认不再走这条链路(改用 Device Code),此处保留给自建应用使用
export async function accountOAuthStart(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const provider = ctx.url.searchParams.get('provider') as 'gmail' | 'outlook';
  if (provider !== 'gmail' && provider !== 'outlook') return fail('provider 必须为 gmail 或 outlook');
  try {
    const authUrl = await buildAuthURL(ctx.env, user.id, provider);
    return ok({ auth_url: authUrl, provider });
  } catch (e) {
    // 未配置凭据等场景:直接把中文原因返回给前端,不再让用户跳到 Google 的 401 页面
    return fail((e as Error).message);
  }
}

// Gmail: Device Code Flow 授权(推荐,无需回调地址)
// 前端把用户在弹窗内填写的 Client ID / Secret 一并提交;后端:
//  1) 持久化到该用户自己的账号下(便于下次预填;用户级凭据优先级最高)
//  2) 用本次提交(或已保存)的凭据发起设备码,避免被历史全局配置卡死
export async function accountGoogleDeviceStart(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const body = ctx.body || {};
  const cid = typeof body.client_id === 'string' ? body.client_id.trim() : '';
  const sec = typeof body.client_secret === 'string' ? body.client_secret.trim() : '';

  let explicitCreds: { clientId: string; clientSecret: string } | null = null;
  if (cid) {
    // 仅在有值时写入,且不因本次留空而把已保存的 Secret 清空
    const existing = await db.getUserGoogleCreds(ctx.env, user.id);
    const secretToSave = sec || (existing ? existing.clientSecret : '');
    await db.saveUserGoogleCreds(ctx.env, user.id, cid, secretToSave);
    explicitCreds = { clientId: cid, clientSecret: secretToSave };
  }
  // 别名规则模板(可空): 随设备码会话带入,落库到该 Gmail 账号,使 Gmail 可用非 "+" 的别名形式
  const aliasTpl = typeof body.alias_template === 'string' ? body.alias_template.trim() : '';
  try {
    const data = await startGoogleDeviceFlow(ctx.env, user.id, explicitCreds, aliasTpl || null);
    return ok({ ...data, provider: 'gmail' });
  } catch (e) {
    return fail((e as Error).message);
  }
}

export async function accountGoogleDeviceStatus(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const result = await pollGoogleDeviceFlow(ctx.env, user.id);
  return ok(result);
}

// 管理员:查看 / 保存 Google OAuth 凭据(加密落库,优先于环境变量)
export async function adminGetOAuthConfig(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  const status = await googleConfigStatus(ctx.env);
  const hasSecret = !!(await getGoogleCreds(ctx.env))?.clientSecret;
  return ok({ ...status, has_client_secret: hasSecret });
}

// 普通用户:查看自己的 Google OAuth 凭据是否已配置(供绑定弹窗预填)
export async function accountGoogleOAuthStatus(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const own = await db.getUserGoogleCreds(ctx.env, user.id);
  const envId = (ctx.env.GOOGLE_CLIENT_ID || '').trim();
  return ok({
    configured: !!(own || envId),
    // Client ID 非机密,可直接回显便于预填;Secret 不回显(只告知是否已保存)
    client_id: own ? own.clientId : envId,
    has_client_secret: !!(own && own.clientSecret),
    source: own ? 'user' : (envId ? 'env' : ''),
  });
}

// 普通用户:在绑定弹窗内当场提交自己的 Google OAuth 凭据(保存在个人账号下,与系统设置无关)
export async function accountSaveGoogleCreds(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const { client_id, client_secret } = ctx.body || {};
  if (!client_id || typeof client_id !== 'string' || !client_id.trim()) {
    return fail('请填写 Client ID');
  }
  if (!/^[0-9]+-[0-9a-z]+\.apps\.googleusercontent\.com$/i.test(client_id.trim())) {
    return fail('Client ID 格式不正确,应形如 1234567890-xxxx.apps.googleusercontent.com');
  }
  if (!client_secret || typeof client_secret !== 'string' || !client_secret.trim()) {
    return fail('请填写 Client Secret');
  }
  await db.saveUserGoogleCreds(ctx.env, user.id, client_id.trim(), client_secret.trim());
  return ok({ configured: true });
}

export async function adminSaveOAuthConfig(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const { client_id, client_secret } = ctx.body || {};
  if (client_id !== undefined && typeof client_id !== 'string') return fail('参数格式错误');
  if (client_secret !== undefined && typeof client_secret !== 'string') return fail('参数格式错误');
  if (client_id && !/^[0-9]+-[0-9a-z]+\.apps\.googleusercontent\.com$/i.test(client_id.trim())) {
    return fail('Client ID 格式不正确,应形如 1234567890-xxxx.apps.googleusercontent.com');
  }
  await saveGoogleCreds(ctx.env, (client_id || '').trim(), (client_secret || '').trim());
  await db.addLog(ctx.env, admin.id, admin.username, '', 'update_oauth', '更新了 Google OAuth 凭据');
  return ok(await googleConfigStatus(ctx.env));
}

// ============ 多别名 (数量上限 / 有效期按用户套餐,数值来自管理员后台配置) ============
// 所有别名接口统一附带这份套餐视图,前端展示上限、倒计时都用它,不要再读写死常量。
async function planView(ctx: Ctx, userId: string) {
  const [limits, state] = await Promise.all([planLimitsFor(ctx.env, userId), getPlanState(ctx.env, userId)]);
  return {
    plan: state.plan,
    plan_label: limits.label,
    plan_expires_at: state.expires_at,
    plan_active: state.active,
    max: limits.max_active_aliases,
    ttl_ms: aliasTtlMs(limits),
    alias_renewable: limits.alias_renewable,
    max_mail_accounts: limits.max_mail_accounts,
    max_domains: limits.max_domains,
    max_webhooks: limits.max_webhooks,
    // 前端「该邮箱是否支持别名」徽章要用,随套餐视图一起下发,避免前端写死域名清单
    unsupported_domains: peekAppConfig(ctx.env).alias.unsupported_domains.slice(),
  };
}

export async function aliasLimits(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const [active, plan] = await Promise.all([db.listActiveAliases(ctx.env, user.id), planView(ctx, user.id)]);
  return ok({
    ...plan,
    history_keep: db.ALIAS_HISTORY_KEEP,
    history_page_size: db.ALIAS_HISTORY_PAGE_SIZE,
    active_count: active.length,
  });
}

export async function aliasListActive(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const [list, plan] = await Promise.all([db.listActiveAliases(ctx.env, user.id), planView(ctx, user.id)]);
  return ok({ list, ...plan });
}

export async function aliasCreate(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const { mail_account_id, label } = ctx.body || {};
  if (!mail_account_id) return fail('请选择主邮箱');
  if (!label || !String(label).trim()) return fail('别名标签不能为空');
  // v3: 标签长度范围由管理员配置
  const cfg = peekAppConfig(ctx.env).alias;
  const labelStr = String(label).trim();
  if (labelStr.length < cfg.label_min_len || labelStr.length > cfg.label_max_len) {
    return fail(`别名标签长度需在 ${cfg.label_min_len}-${cfg.label_max_len} 个字符之间`);
  }

  // v2: 只有开启「支持别名」的邮箱才能派生别名地址。
  // 该开关默认关闭 —— 关闭时此邮箱只能被直接选中收信,不能生成别名。
  const account = await db.getMailAccountRaw(ctx.env, user.id, mail_account_id);
  if (!account) return fail('无权操作该邮箱', 403);
  if (account.supports_alias !== 1) {
    return fail('该邮箱未开启「支持别名」,请先在邮箱设置中开启后再创建别名');
  }

  const { alias, err } = await db.createUserAlias(ctx.env, user.id, mail_account_id, String(label).trim());
  if (err) return fail(err);
  await db.addLog(ctx.env, user.id, user.username, alias?.full || '', 'create_alias', `创建了别名 ${alias?.full}`);
  return ok(alias);
}

export async function aliasHistory(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const page = parseInt(ctx.url.searchParams.get('page') || '1', 10);
  const pageSize = parseInt(ctx.url.searchParams.get('page_size') || String(db.ALIAS_HISTORY_PAGE_SIZE), 10);
  const keyword = ctx.url.searchParams.get('keyword') || '';
  const result = await db.listAliasHistory(ctx.env, user.id, keyword, page, pageSize);
  const plan = await planView(ctx, user.id);
  return ok({
    ...result,
    max: plan.max,
    history_keep: db.ALIAS_HISTORY_KEEP,
  });
}

export async function aliasRestore(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').slice(-2, -1)[0];
  const { alias, err } = await db.restoreAlias(ctx.env, user.id, id);
  if (err) return fail(err);
  await db.addLog(ctx.env, user.id, user.username, alias?.full || '', 'restore_alias', `恢复启用别名 ${alias?.full}`);
  return ok(alias);
}

export async function aliasRenew(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').slice(-2, -1)[0];
  const { alias, err } = await db.renewAlias(ctx.env, user.id, id);
  if (err) return fail(err);
  return ok(alias);
}

export async function aliasDeactivate(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').slice(-2, -1)[0];
  const ok2 = await db.deactivateAlias(ctx.env, user.id, id);
  if (!ok2) return fail('别名不存在', 404);
  return ok(null);
}

export async function aliasFavorite(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').slice(-2, -1)[0];
  const favorite = ctx.body?.favorite === true || ctx.body?.favorite === 'true';
  const ok2 = await db.setAliasFavorite(ctx.env, user.id, id, favorite);
  if (!ok2) return fail('别名不存在', 404);
  return ok({ favorite });
}

export async function aliasDelete(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').pop()!;
  const ok2 = await db.deleteAlias(ctx.env, user.id, id);
  if (!ok2) return fail('别名不存在', 404);
  return ok(null);
}

// 兼容旧接口:设置别名(现在走多别名逻辑,不再清空 Webhook)
export async function accountSetAliasCompat(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const { mail_account_id, label } = ctx.body || {};
  if (!label || !String(label).trim()) return fail('别名标签不能为空');
  if (!mail_account_id) return fail('请选择邮箱');
  const { alias, err } = await db.createUserAlias(ctx.env, user.id, mail_account_id, String(label).trim());
  if (err) return fail(err);
  await db.addLog(ctx.env, user.id, user.username, alias?.full || '', 'set_alias', '设置了别名');
  const updated = await db.getUserById(ctx.env, user.id);
  return ok(updated);
}

// OAuth 回调 (浏览器跳转,返回 HTML 关闭窗口)
export async function oauthCallback(ctx: Ctx): Promise<Response> {
  const code = ctx.url.searchParams.get('code');
  const state = ctx.url.searchParams.get('state');
  const error = ctx.url.searchParams.get('error');
  if (error) return renderOAuthResult(false, '授权失败,请重试');  // 不回显 error 防注入
  if (!code || !state) return renderOAuthResult(false, '缺少 code 或 state 参数');
  try {
    const result = await handleOAuthCallback(ctx.env, code, state);
    return renderOAuthResult(true, `已成功绑定 ${escapeHtml(result.email)}`, result.email);
  } catch (e) {
    return renderOAuthResult(false, '授权流程异常,请重新发起');
  }
}

// HTML 转义防 XSS
function escapeHtml(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function renderOAuthResult(success: boolean, message: string, email = ''): Response {
  // message 已转义,可安全插入 HTML
  const postMsg = success
    ? `{type:'oauth_bind_success',email:'${escapeHtml(email)}'}`
    : `{type:'oauth_bind_failed',message:'${escapeHtml(message)}'}`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>OAuth 绑定结果</title>
  <style>body{font-family:sans-serif;padding:40px;text-align:center;color:${success ? '#16a34a' : '#dc2626'};}</style></head>
  <body><h2>${success ? '绑定成功' : '绑定失败'}</h2><p>${message}</p>
  <script>
    try { if(window.opener) window.opener.postMessage(${postMsg}, '*'); } catch(e) {}
    setTimeout(()=>window.close(),3000);
  </script></body></html>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

export async function accountDeleteAccount(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').pop()!;
  const ok2 = await db.deleteMailAccount(ctx.env, user.id, id);
  if (!ok2) return fail('邮箱账号不存在', 404);
  await db.addLog(ctx.env, user.id, user.username, '', 'delete_account', `删除了邮箱 ${id}`);
  return ok(null);
}

// ============ Device Code Flow (微软,绕过 redirect_uri) ============
// 发起 device code 授权,前端弹窗显示 user_code
export async function accountDeviceStart(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  try {
    const data = await startDeviceFlow(ctx.env, user.id);
    return ok(data);
  } catch (e) {
    return fail((e as Error).message);
  }
}

// 轮询 device code 授权状态,前端每 3-5 秒调用一次
export async function accountDeviceStatus(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const result = await pollDeviceFlow(ctx.env, user.id);
  return ok(result);
}

// 用户自助切换自己邮箱的公开状态 (是否允许其他用户使用该邮箱)
// 路径 /api/account/mail_accounts/:id/public
// 解析「访问策略」入参: 优先 body.access(三态),兼容旧的 body.is_public(布尔)。
// 返回 undefined 表示请求里没带策略字段。
function parseAccessInput(body: any): AccessPolicy | undefined {
  if (body && body.access !== undefined) {
    const v = String(body.access);
    if (!isAccessPolicy(v)) throw new HTTPError(400, '无效的访问策略');
    return v;
  }
  if (body && body.is_public !== undefined) return body.is_public ? 'public' : 'private';
  return undefined;
}

// 普通用户改自己邮箱的策略: 必须是本人邮箱 + 有权限设成该策略
async function selfAccessUpdate(ctx: Ctx, userId: string, accountId: string): Promise<AccessPolicy | undefined> {
  const access = parseAccessInput(ctx.body);
  if (access === undefined) return undefined;
  const own = await db.listMailAccounts(ctx.env, userId);
  if (!own.some(a => a.id === accountId)) throw new HTTPError(403, '只能修改自己的邮箱');
  if (!(await canSetAccessPolicy(ctx.env, userId, access))) {
    throw new HTTPError(403, '当前套餐或系统设置不允许设为「' + ACCESS_POLICY_LABEL[access] + '」');
  }
  await db.updateMailAccount(ctx.env, userId, accountId, undefined, access);
  return access;
}

export async function accountTogglePublic(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').slice(-2, -1)[0];
  const access = await selfAccessUpdate(ctx, user.id, id);
  if (access === undefined) return fail('缺少访问策略');
  await db.addLog(ctx.env, user.id, user.username, id, 'set_access', `邮箱访问策略改为「${ACCESS_POLICY_LABEL[access]}」`);
  return ok({ id, access });
}

// 更新自己邮箱的「别名规则模板 / 备注」配置(不涉及重新授权)
// 路径 /api/account/mail_accounts/:id  (PATCH)
export async function accountUpdateMailAccount(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').slice(-1)[0];
  // 越权防护:校验邮箱归属(自己的)
  const own = await db.listMailAccounts(ctx.env, user.id);
  if (!own.some(a => a.id === id)) return fail('无权操作该邮箱', 403);
  const body = ctx.body || {};
  const aliasTemplate = typeof body.alias_template === 'string' ? body.alias_template.trim() : undefined;
  const notes = typeof body.notes === 'string' ? body.notes.trim() : undefined;
  // v2: 别名开关(是否允许为该邮箱生成别名)
  const supportsAlias = typeof body.supports_alias === 'boolean' ? body.supports_alias : undefined;
  // v3: 访问策略(三态) —— 与其它字段分开走,因为它要过权限校验
  const hasAccessField = body.access !== undefined || body.is_public !== undefined;
  if (aliasTemplate === undefined && notes === undefined && supportsAlias === undefined && !hasAccessField) {
    return fail('没有需要更新的字段');
  }
  if (hasAccessField) await selfAccessUpdate(ctx, user.id, id);
  try {
    await db.updateForwardAccountConfig(ctx.env, user.id, id, {
      aliasTemplate, notes, supportsAlias,
    });
  } catch (e) {
    return fail((e as Error).message || '更新失败');
  }
  await db.addLog(ctx.env, user.id, user.username, '', 'update_account', `邮箱 ${id} 更新别名规则/备注/开关`);
  return ok(null);
}

// 收信自检:给一个收件地址,回报它会被归属到哪个邮箱(纯查询,不实际收信)。
// 用于排查「原邮箱自动转发设置是否正确」—— 把原邮箱里填的转发目标贴进来即可验证。
export async function webEmailProbe(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const addr = String(ctx.body?.addr || '').trim();
  if (!addr) return fail('缺少 addr');
  const r = await db.probeRecipient(ctx.env, addr, { id: user.id, is_admin: user.is_admin });
  return ok({
    ...r,
    recv_domain: (ctx.env.RECV_DOMAIN || '').trim() || '(未配置)',
    hint: r.matched === null
      ? `该地址未登记到任何邮箱/别名,邮件会被拒收。请在「我的账户」把它设为某个邮箱的专属转发地址。`
      : `该地址可正常收信,归属邮箱 ${r.accountEmail || r.accountId}`,
  });
}

// 收信诊断:列出最近到达服务器但没匹配到任何邮箱的收件。**仅管理员**。
// v2 这里刻意不限制管理员(单人使用时方便自查),但多租户下记录里有别人的收件地址、
// 发件人和主题,普通用户不能看 —— 需要自查「转发通没通」请用上面的收信自检接口。
export async function webEmailUnmatched(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  const limit = Math.min(parseInt(String(ctx.body?.limit || '20'), 10) || 20, 100);
  const list = await db.listUnmatchedEmails(ctx.env, limit);
  return ok({ list, total: list.length });
}

// 管理员:把历史数据中仍然持有专属转发地址的邮箱统一重置为环境变量里的统一地址。
export async function adminFixForwardAddresses(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  if (!user.is_admin) return fail('仅管理员可操作', 403);
  const n = await db.resetForwardAddressesToUnified(ctx.env);
  return ok({ fixed: n });
}

// 授权状态探测:校验 token 是否有效,前端列表「授权状态」列用
// 路径 /api/account/mail_accounts/{id}/status, id 为倒数第二段
export async function accountAuthStatus(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const segs = ctx.url.pathname.split('/');
  const id = segs[segs.length - 2];
  // 越权防护:校验邮箱归属(自己的或公开的)
  const account = await db.getMailAccountRaw(ctx.env, user.id, id);
  if (!account) return fail('无权操作该邮箱', 403);
  // v2 无需任何授权:绑定即可用。
  // 状态改为反映「是否已收到过转发邮件」,便于用户确认原邮箱的自动转发设置是否生效。
  const row = await ctx.env.DB.prepare('SELECT COUNT(*) AS c FROM emails WHERE account_id = ?')
    .bind(id).first<{ c: number }>();
  const received = row?.c || 0;
  return ok({
    ok: true,
    forward_address: null,
    received,
    hint: received === 0 ? '尚未收到转发邮件,请在原邮箱检查「自动转发」设置是否指向统一转发地址' : '',
  });
}

// IMAP 连接测试由 Node 运行时注入(src 不直接依赖 Node 模块,CF 构建仍可编译)
let imapTester: ((cfg: { host: string; port: number; username: string; password: string }) => Promise<true>) | null = null;
export function setImapTester(fn: typeof imapTester): void { imapTester = fn; }

// 绑定 IMAP(应用密码)收信账号
// 校验字段 -> 加密密码 -> 测试连接(能登录 INBOX 才算通过) -> 落库(upsert) -> 记日志
export async function accountBindImap(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const body = ctx.body || {};
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  // 访问策略(三态): 未传时取管理员配置的默认策略
  let access: AccessPolicy;
  try { access = parseAccessInput(body) ?? peekAppConfig(ctx.env).resources.mailbox_default_access; }
  catch (e) { return fail((e as Error).message); }
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail('请填写有效的邮箱地址');
  // Gmail / Outlook 等主流邮箱原生支持加号别名,托管后默认就开启(无需用户手动打开);
  // 只有热配置里列入黑名单的域名(QQ/163 等)才默认关闭,用户仍可显式传 false 关掉。
  const domain = email.split('@')[1] || '';
  const supportsAlias = typeof body.supports_alias === 'boolean'
    ? body.supports_alias
    : !isUnsupportedAliasDomain(ctx.env, domain);
  // 别名规则模板:默认加号寻址;显式传空串表示不使用模板
  const aliasTemplate = typeof body.alias_template === 'string'
    ? body.alias_template.trim()
    : (supportsAlias ? '{local}+{label}@{domain}' : '');
  const notes = typeof body.notes === 'string' ? body.notes.trim() : '';

  // 是否走真正的 IMAP 直连(应用密码)。没有 imap_host/imap_pass 才是旧的转发方式。
  const imapHost = typeof body.imap_host === 'string' ? body.imap_host.trim() : '';
  const imapPass = typeof body.imap_pass === 'string' ? body.imap_pass.replace(/\s+/g, '') : '';
  const imapUser = typeof body.imap_user === 'string' ? body.imap_user.replace(/\s+/g, '') : email;
  const imapPort = parseInt(String(body.imap_port || 993), 10) || 993;
  const isImap = !!imapHost || !!imapPass;

  // 同一用户不要重复绑定同一个邮箱
  const dup = await db.getMailAccountByUserAndEmail(ctx.env, user.id, isImap ? 'imap' : 'forward', email);
  if (dup) return fail('该邮箱已绑定,请勿重复添加');

  // v3 套餐限制: 可托管主邮箱数(0 = 不限)
  const limits = await planLimitsFor(ctx.env, user.id);
  const owned = await db.countMailAccountsOfUser(ctx.env, user.id);
  if (limits.max_mail_accounts > 0 && owned >= limits.max_mail_accounts) {
    return fail(`当前套餐最多托管 ${limits.max_mail_accounts} 个主邮箱`);
  }
  // 把邮箱开放给别人(公开免费 / 仅订阅用户)需要套餐与系统设置都允许。
  // 用户主动选了不开放的策略 → 明确拒绝;只是默认策略不适用 → 退回「仅自己」。
  const explicitAccess = parseAccessInput(body);
  if (!(await canSetAccessPolicy(ctx.env, user.id, access))) {
    if (explicitAccess !== undefined) {
      return fail(`当前套餐或系统设置不允许设为「${ACCESS_POLICY_LABEL[access]}」`, 403);
    }
    access = 'private';
  }

  if (isImap) {
    if (!imapHost || !imapPass || !imapUser) return fail('请填写 IMAP 服务器、账号与应用密码');
    if (!imapTester) return fail('当前运行环境不支持 IMAP 直连', 501);
    try {
      await imapTester({ host: imapHost, port: imapPort, username: imapUser, password: imapPass });
    } catch (e) { return fail('IMAP 连接失败：' + (e as Error).message); }
    const encPass = await encrypt(imapPass, ctx.env);
    const accId = await db.addImapAccount(
      ctx.env, user.id, email, imapHost, imapPort, imapUser, encPass, access === 'public',
      aliasTemplate || null,
    );
    await ctx.env.DB.prepare('UPDATE mail_accounts SET access = ?, supports_alias = ? WHERE id = ?')
      .bind(access, supportsAlias ? 1 : 0, accId).run();
    await db.addLog(ctx.env, user.id, user.username, email, 'bind_mailbox_imap',
      `以 IMAP 直连方式绑定 ${email}(${imapHost}:${imapPort}, 访问策略: ${ACCESS_POLICY_LABEL[access]})`);
    return ok({ id: accId, provider: 'imap', email, access, supports_alias: supportsAlias, imap_host: imapHost, imap_port: imapPort });
  }

  const { id, forward_address } = await db.addForwardAccount(ctx.env, user.id, email, {
    access,
    supportsAlias,
    aliasTemplate: aliasTemplate || null,
    notes: notes || null,
  });
  await db.addLog(
    ctx.env, user.id, user.username, email, 'bind_mailbox',
    `绑定了邮箱 ${email}(访问策略: ${ACCESS_POLICY_LABEL[access]})`,
  );
  return ok({
    id, provider: 'forward', email, access,
    supports_alias: supportsAlias,
    forward_address,
  });
}

export async function accountAvailableAccounts(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const accounts = await db.listAvailableAccounts(ctx.env, user.id);
  return ok(accounts);
}

// v3: 按地址查找邮箱(按需校验)。用于「仅订阅用户」的邮箱 —— 它们不出现在列表里,
// 用户输入地址后在这里换回一个可用的邮箱 id。
// 无权限与不存在返回同一句话,不暴露该邮箱是否存在。
export async function accountLookupMailbox(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const email = String(ctx.body?.email || '').trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(RESOURCE_UNAVAILABLE_MSG, 404);
  const row = await ctx.env.DB.prepare('SELECT id, email FROM mail_accounts WHERE lower(email) = ?')
    .bind(email).first<{ id: string; email: string }>();
  if (!row) return fail(RESOURCE_UNAVAILABLE_MSG, 404);
  const d = await authorizeMailAccount(ctx.env, user.id, row.id);
  if (!d.ok) return fail(RESOURCE_UNAVAILABLE_MSG, 404);
  // 查到的共享邮箱替用户保存:之后与自己的邮箱一起出现在可用列表(每次列出仍按 authz 复核)
  if (!d.is_own) await db.saveMailAccountForUser(ctx.env, user.id, row.id);
  const full = await db.getMailAccountRaw(ctx.env, user.id, row.id);
  return ok({
    id: row.id, email: row.email, is_own: d.is_own, access: d.access,
    provider: full?.provider, supports_alias: full?.supports_alias === 1, alias_template: full?.alias_template || null,
  });
}

// 取消保存一个共享邮箱(不影响邮箱本身)
export async function accountUnsaveMailbox(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/')[4];
  const row = await ctx.env.DB.prepare('SELECT user_id FROM mail_accounts WHERE id = ?').bind(id).first<{ user_id: string }>();
  if (!row) return fail(RESOURCE_UNAVAILABLE_MSG, 404);
  if (row.user_id !== user.id) await db.unsaveMailAccountForUser(ctx.env, user.id, id);
  return ok(null);
}

// ============ 别名 ============
export async function accountSetAlias(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const { mail_account_id, label } = ctx.body;
  if (!label || !label.trim()) return fail('别名标签不能为空');
  if (!mail_account_id) return fail('请选择邮箱');
  // 旧版「替换唯一别名」语义:先停用其它生效别名,再创建/启用新的
  const active = await db.listActiveAliases(ctx.env, user.id);
  for (const a of active) {
    if (a.mail_account_id !== mail_account_id || a.label !== label.trim()) {
      await db.deactivateAlias(ctx.env, user.id, a.id);
    }
  }
  const { alias, err } = await db.createUserAlias(ctx.env, user.id, mail_account_id, label.trim());
  if (err) return fail(err);
  if (!alias) return fail('用户不存在', 404);
  await db.addLog(ctx.env, user.id, user.username, alias.full, 'set_alias', '设置了别名');
  const updated = await db.getUserById(ctx.env, user.id);
  return ok(updated);
}

export async function accountRandomLabel(ctx: Ctx): Promise<Response> {
  await requireSession(ctx);
  return ok({ label: randomLabel() });
}

// ============ 邮件查询 (API Key) ============
// to 地址反查归属邮箱 + 别名。
// 关键:不能只做 `local.split('+')[0]@domain` 的主邮箱匹配 —— 托管域名的别名
// (如 news@yourdomain.com)不带加号,主邮箱是 postmaster@yourdomain.com,靠字符串匹配
// 永远命中不了,API 用户就查不到自己别名的邮件。
// 优先按「当前用户自己的别名」精确反查(天然限定归属,防越权),再回退主邮箱匹配。
async function resolveAccountByTo(
  env: Env, user: SafeUser, toEmail: string,
): Promise<{ account: SafeUser['mail_accounts'][0] | null; aliasId: string | null }> {
  const to = String(toEmail || '').trim().toLowerCase();
  if (!to.includes('@')) return { account: null, aliasId: null };
  // 1) 当前用户自己的别名(含域名别名 / 加号别名)精确匹配
  const alias = await env.DB.prepare(
    "SELECT id, mail_account_id FROM user_aliases WHERE user_id = ? AND lower(full) = ? AND status <> 'archived'"
  ).bind(user.id, to).first<{ id: string; mail_account_id: string }>();
  if (alias) {
    const acct = user.mail_accounts.find(a => a.id === alias.mail_account_id);
    if (acct) return { account: acct, aliasId: alias.id };
  }
  // 2) 回退:主邮箱 / 加号别名形式的 prefix 匹配
  const [local, domain] = to.split('@');
  if (!domain) return { account: null, aliasId: null };
  const mainPrefix = local.split('+')[0];
  const mainEmail = `${mainPrefix}@${domain}`;
  return { account: user.mail_accounts.find(a => a.email === mainEmail) || null, aliasId: null };
}

export async function apiFetchEmails(ctx: Ctx): Promise<Response> {
  const user = await requireApiKey(ctx);
  const params: FetchParams = { limit: 50, ...ctx.body };
  if (!params.to) return fail('API调用必须指定to查询邮箱');

  // 反查可用的邮箱账号(自己的 + 公开免费的)
  const available = await db.listAvailableAccounts(ctx.env, user.id);
  const { account, aliasId } = await resolveAccountByTo(ctx.env, { ...user, mail_accounts: available } as SafeUser, params.to);
  if (!account) return fail(`未找到 ${params.to} 对应的邮箱或无权使用`);

  // v3 权限收口: 别人的邮箱(公开共享)只能按「自己的别名」查,不能拿主邮箱地址整箱拉取。
  if (!(account as unknown as { is_own?: boolean }).is_own) {
    if (!aliasId) return fail(`未找到 ${params.to} 对应的邮箱或无权使用`);
    params.alias_id = aliasId;
  } else if (aliasId) {
    // 自己的邮箱但 to 是自己的别名:也限定在该别名范围内,查询更精确
    params.alias_id = aliasId;
  }

  try {
    const emails = await fetchEmails(ctx.env, account.id, params);
    await db.addLog(ctx.env, user.id, user.username, params.to, 'fetch_emails', `获取了${emails.length}封邮件`);
    return ok({
      total: emails.length,
      emails,
      query: {
        email: account.email,
        to: params.to,
        sender: params.sender,
        subject: params.subject,
        body: params.body,
        keyword: params.keyword,
        unseen: params.unseen,
        start_time: params.start_time,
        end_time: params.end_time,
        limit: params.limit,
      },
    });
  } catch (e) {
    return fail('邮件查询失败,请稍后重试', 500);
  }
}

export async function apiMarkRead(ctx: Ctx): Promise<Response> {
  const user = await requireApiKey(ctx);
  const { to, sender, subject } = ctx.body;
  if (!to) return fail('必须指定 to 查询邮箱');
  const available = await db.listAvailableAccounts(ctx.env, user.id);
  const { account, aliasId } = await resolveAccountByTo(ctx.env, { ...user, mail_accounts: available } as SafeUser, to);
  if (!account) return fail('未找到对应邮箱或无权使用');

  // v3 越权收口:与查询接口(apiFetchEmails)一致 —— 别人的邮箱(公开/订阅共享)
  // 只能操作「投递到自己名下别名」的邮件,不能拿主邮箱地址整箱标记。
  if (!(account as unknown as { is_own?: boolean }).is_own && !aliasId) {
    return fail(`未找到 ${to} 对应的邮箱或无权使用`);
  }

  try {
    const count = await markEmailsReadBySender(ctx.env, account.id, sender, subject, aliasId);
    await db.addLog(ctx.env, user.id, user.username, to, 'mark_read', `标记${count}封已读`);
    return ok({ marked: count });
  } catch (e) {
    return fail('标记已读失败,请稍后重试', 500);
  }
}

// ============ Web 邮件查询 (Session) ============
// 支持三种查询范围:
//   1) alias_id       查询指定别名
//   2) all_aliases    聚合并去重查询当前用户全部生效别名
//   3) all_aliases=false + mail_account_id  管理员查询整箱(不过滤别名)
// 统一模糊搜索走 q 参数(发件人/收件人/主题/正文/HTML/附件名)
const FETCH_CAP_MIN = 40;
const FETCH_CAP_MAX = 150;

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

export async function webFetchEmails(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const params: FetchParams = { limit: 10, ...ctx.body };
  // silent=true: 自动收件模式,不记录日志
  const silent = ctx.body?.silent === true;
  const q = typeof ctx.body?.q === 'string' ? ctx.body.q.trim() : '';
  const offset = Math.max(0, parseInt(String(ctx.body?.offset || '0'), 10) || 0);
  const limit = clamp(parseInt(String(ctx.body?.limit || '10'), 10) || 10, 5, 50);

  const activeAliases = await db.listActiveAliases(ctx.env, user.id);

  interface Target { accountId: string; to?: string; aliasId?: string; aliasFull?: string; aliasCreated?: string; isOwn?: boolean; }
  let targets: Target[] = [];
  let scopeLabel = '';
  let aliasCreatedAt: string | undefined;

  if (params.alias_id) {
    const a = await db.getAliasRowById(ctx.env, user.id, params.alias_id);
    if (!a) return fail('别名不存在');
    if (a.status !== 'active') return fail('该别名已过期,请在历史别名中恢复启用');
    targets = [{ accountId: a.mail_account_id, to: a.full, aliasId: a.id, aliasFull: a.full, aliasCreated: a.created_at }];
    scopeLabel = a.full;
    aliasCreatedAt = a.created_at;
  } else if (ctx.body?.all_aliases === false && params.mail_account_id) {
    // 直接选中某个邮箱查询(不按别名过滤)
    // v2 关键: 关闭「支持别名」的邮箱无法生成别名,只能被直接选中收信,
    // 因此**普通用户也必须能按邮箱整箱查询**,不能再限制为管理员。
    // 权限由后文 listAvailableAccounts 校验:只能是自己的,或已被公开共享的。
    targets = [{ accountId: params.mail_account_id, to: params.to }];
    scopeLabel = '(整箱)';
  } else if (activeAliases.length > 0) {
    targets = activeAliases.map(a => ({
      accountId: a.mail_account_id, to: a.full, aliasId: a.id, aliasFull: a.full, aliasCreated: a.created_at,
    }));
    scopeLabel = `(全部 ${activeAliases.length} 个别名)`;
  } else if (params.mail_account_id) {
    // 没有别名但指定了邮箱ID:允许按整箱查询(只要有权限)
    targets = [{ accountId: params.mail_account_id, to: params.to }];
    scopeLabel = '(整箱)';
  } else {
    return fail('暂无生效中的别名,也无可用邮箱,请先绑定邮箱');
  }

  // 如果指定了别名且前端未传时间范围,默认查询该别名创建(激活)时间至今的邮件,
  // 续期不改变 created_at,因此旧邮件也包含在内
  if (aliasCreatedAt && !params.start_time) {
    params.start_time = aliasCreatedAt;
  }

  // 抓取上限:随 offset 增长,但不超过 FETCH_CAP_MAX(保护 Gmail / Graph 配额)
  const errors: string[] = [];
  const touched: string[] = [];

  // ===== v2: 邮件已由 Email Worker 接收并落库,这里直接查本地 D1 =====
  // 不再实时连 IMAP / 调 Gmail API,因此不会再触发免费套餐的 CPU 超限(error 1102),
  // 也不再依赖任何 OAuth 授权。
  //
  // 权限分离:只能查询「属于自己的邮箱」或「自己有权使用的邮箱」。
  // 管理员可查询任意邮箱(便于帮用户排查)。
  let targetIds: string[];
  let sharedAccountIds: string[] = [];
  let aliasIdsForShared: string[] = [];
  if (user.is_admin) {
    targetIds = [...new Set(targets.map(t => t.accountId))];
  } else {
    // 逐个目标过统一鉴权入口(自己的 / 公开免费 / 订阅生效时的「仅订阅用户」)
    const allowed: Target[] = [];
    for (const t of targets) {
      const d = await authorizeMailAccount(ctx.env, user.id, t.accountId);
      if (d.ok) allowed.push({ ...t, isOwn: d.is_own });
    }
    // v3 权限收口: 别人的邮箱只能看「投递到自己别名」的邮件,不能整箱看
    const visible = allowed.filter(t => t.isOwn || t.aliasId);
    if (visible.length === 0) {
      return fail(allowed.length === 0
        ? '暂无可用邮箱,请先绑定邮箱(或该邮箱未对你开放)'
        : '他人的邮箱只能查看投递到自己别名下的邮件,不能整箱查看');
    }
    targetIds = [...new Set(visible.map(t => t.accountId))];
    sharedAccountIds = [...new Set(visible.filter(t => !t.isOwn).map(t => t.accountId))];
    aliasIdsForShared = await db.listAliasIdsOnAccounts(ctx.env, user.id, sharedAccountIds);
  }

  const { rows, total } = await db.listEmails(ctx.env, {
    accountIds: targetIds,
    aliasId: params.alias_id,
    sharedAccountIds,
    aliasIdsForShared,
    q,
    startTime: params.start_time,
    endTime: params.end_time,
    unreadOnly: params.unseen === true,
    limit,
    offset,
  });

  const emails = rows.map(toEmail);
  const hasMore = offset + emails.length < total;
  if (emails.length > 0 && params.alias_id) touched.push(params.alias_id);

  // 命中邮件的别名刷新「最后使用时间」(带 60 秒节流,避免自动收件疯狂写库)
  if (touched.length) {
    const now = Date.now();
    const needTouch = activeAliases
      .filter(a => touched.indexOf(a.id) !== -1)
      .filter(a => now - Date.parse(a.last_used_at || '') > 60_000)
      .map(a => a.id);
    if (needTouch.length) await db.touchAliases(ctx.env, user.id, needTouch);
  }

  // 仅非静默模式记录日志,避免自动收件撑爆日志
  if (!silent) {
    await db.addLog(ctx.env, user.id, user.username, scopeLabel, 'web_fetch', `获取了${emails.length}封邮件`);
  }

  return ok({
    total,
    offset,
    limit,
    has_more: hasMore,
    emails,
    query: {
      email: '',
      to: scopeLabel,
      q,
      unseen: params.unseen,
      start_time: params.start_time,
      end_time: params.end_time,
      limit,
      offset,
    },
    aliases: activeAliases.map(a => ({
      id: a.id, full: a.full, label: a.label, remain_ms: a.remain_ms || 0, created_at: a.created_at,
    })),
    errors,
  });
}

// ============ Web 邮件标记已读 (Session) ============
// 前端弹窗查看邮件时自动调用,使用 session 认证,无需 API Key
export async function webMarkRead(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const rawUser = await db.getUserById(ctx.env, user.id);
  const { sender, subject, mail_account_id, alias_id } = ctx.body;

  let accountId = mail_account_id;
  if (alias_id) {
    const a = await db.getAliasRowById(ctx.env, user.id, alias_id);
    if (!a) return fail('别名不存在', 404);
    accountId = a.mail_account_id;
  } else if (rawUser?.alias) {
    // 兼容:未指定时落到主别名
    accountId = rawUser.alias.mail_account_id;
  }
  if (!accountId) return fail('请选择邮箱');
  // 越权防护: 必须是自己有权使用的邮箱
  const d = await authorizeMailAccount(ctx.env, user.id, accountId);
  if (!d.ok) return fail('无权操作该邮箱', 403);

  try {
    // v2: 优先按邮件 id 批量标记(列表里直接带 id);
    // 未传 ids 时退回按「发件人 + 主题」匹配,兼容旧调用方式。
    let ids: string[] = Array.isArray(ctx.body?.ids) ? ctx.body.ids.map(String) : [];
    // v3 权限收口: 别人的邮箱里只能标记「投递到自己别名」的邮件;
    // 按发件人+主题的模糊匹配会动到别人的邮件,非本人邮箱一律不允许。
    if (!d.is_own && !user.is_admin) {
      ids = await db.filterEmailIdsByAliasOwner(ctx.env, user.id, ids);
      const count = await markEmailsRead(ctx.env, accountId, ids);
      return ok({ marked: count });
    }
    const count = ids.length
      ? await markEmailsRead(ctx.env, accountId, ids)
      : await markEmailsReadBySender(ctx.env, accountId, sender, subject);
    // 标记已读不记录日志 (避免自动查看时撑爆日志)
    return ok({ marked: count });
  } catch (e) {
    return fail('标记已读失败,请稍后重试', 500);
  }
}

// ============ Web 邮件详情(按需拉取单封完整正文) ============
// IMAP 列表只拉头部(轻量),打开详情时再调此接口拉取该封完整邮件(含正文/HTML/附件)。
export async function webEmailDetail(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const { id } = ctx.body || {};
  if (!id) return fail('缺少邮件 id');
  const row = await db.getEmailRow(ctx.env, String(id));
  if (!row) return fail('邮件不存在', 404);
  // v3 权限收口: 邮箱归属者 / 管理员可读;他人只能读投递到自己别名的邮件
  if (!(await canReadEmail(ctx.env, user, row))) return fail('无权查看该邮件', 403);
  // 正文/附件不入库,返回 raw 下载地址;前端用 postal-mime 在浏览器解析,
  // 这样 Worker 完全不做 MIME 解析,不会触碰免费套餐 10ms CPU 上限。
  return ok({ email: toEmail(row) });
}

// ============ 下载原始邮件(.eml) ============
// 只做 R2 流式转发(几乎不耗 CPU),解析工作全部交给浏览器端的 postal-mime。
export async function webEmailRaw(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.searchParams.get('id') || (ctx.body && ctx.body.id);
  if (!id) return fail('缺少邮件 id');
  const row = await db.getEmailRow(ctx.env, String(id));
  if (!row) return fail('邮件不存在', 404);
  // v3 权限收口: 只能下载「自己的邮箱」或「投递到自己别名」的邮件
  if (!(await canReadEmail(ctx.env, user, row))) return fail('无权查看该邮件', 403);
  if (!row.raw_key) return fail('该邮件未保存原始内容', 404);
  const obj = await ctx.env.EMAIL_RAW.get(row.raw_key);
  if (!obj) return fail('原始邮件已丢失', 404);
  const headers = new Headers({
    'Content-Type': 'message/rfc822',
    'Content-Disposition': `attachment; filename="${row.id}.eml"`,
    'Access-Control-Allow-Origin': '*',
  });
  return new Response(obj.body, { status: 200, headers });
}

// ============ 管理员删除邮件(物理删除 D1 行 + 清理 R2 原始对象) ============
// 用于清理错投/垃圾/测试邮件等,仅管理员可用。按 id 显式指定,不做模糊匹配。
export async function adminDeleteEmails(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const ids: string[] = Array.isArray(ctx.body?.ids)
    ? ctx.body.ids.map((s: unknown) => String(s)).filter(Boolean)
    : [];
  if (!ids.length) return fail('缺少邮件 id');
  // 先取 raw_key,删除行后再尽力清理 R2 原始对象
  const rows = await db.getEmailRowsByIds(ctx.env, ids);
  const deleted = await db.deleteEmails(ctx.env, ids);
  for (const r of rows) {
    if (r.raw_key) { try { await ctx.env.EMAIL_RAW.delete(r.raw_key); } catch { /* R2 清理失败不影响主流程 */ } }
  }
  await db.addLog(ctx.env, admin.id, admin.username, '', 'delete_emails', `删除了 ${deleted} 封邮件`);
  return ok({ deleted });
}

// 统一转发地址配置:返回系统配置的唯一收信地址(来自 UNIFIED_FORWARD_ADDRESS 环境变量)。
// 该地址对所有邮箱一致,无需再通过 CATCHALL_ACCOUNT_ID 去 DB 查。
export async function webCatchallConfig(ctx: Ctx): Promise<Response> {
  const addr = (ctx.env.UNIFIED_FORWARD_ADDRESS || '').trim() || null;
  return ok({ enabled: !!addr, forward_address: addr });
}

// 未读邮件计数:给前端 alias/account 小板块的红点提供数据。
// 只统计用户自己可见的别名与邮箱(含公开账号,但仅按账号 ID 统计,不暴露主邮箱)。
export async function webEmailUnreadCounts(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const aliases = await db.listActiveAliases(ctx.env, user.id);
  const accounts = await db.listAvailableAccounts(ctx.env, user.id);
  const counts = await db.countUnreadByScope(
    ctx.env,
    aliases.map(a => a.id),
    accounts.map(a => a.id),
  );
  return ok({
    aliases: counts.aliases,
    accounts: counts.accounts,
    total_alias: Object.values(counts.aliases).reduce((a, b) => a + b, 0),
    total_account: Object.values(counts.accounts).reduce((a, b) => a + b, 0),
  });
}

// ============ Webhook 管理 ============
export async function webhookList(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const list = await db.listWebhooks(ctx.env, user.id);
  // 不返回 secret
  return ok(list.map(w => ({ ...w, secret: w.secret ? '***' : null })));
}

export async function webhookCreate(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const body = ctx.body || {};
  const { url, secret, events, format } = body;
  // 一订阅多邮箱:targets 为 [{mail_account_id, scope}]
  const rawTargets: any[] = Array.isArray(body.targets) ? body.targets : [];
  if (!rawTargets.length) {
    // 兼容旧调用:从前端迁移期仍可能传单 mail_account_id + scope
    if (body.mail_account_id) {
      rawTargets.push({ mail_account_id: body.mail_account_id, scope: body.scope || 'alias_all' });
    } else {
      return fail('请选择至少一个监听邮箱');
    }
  }
  if (!url) return fail('请填写回调 URL');
  if (!/^https?:\/\//.test(url)) return fail('URL 必须以 http(s):// 开头');
  if (!events) return fail('请选择订阅事件');
  // v3 套餐限制: Webhook 订阅数(0 = 不限)
  const whLimits = await planLimitsFor(ctx.env, user.id);
  const whCount = await db.countWebhooksOfUser(ctx.env, user.id);
  if (whLimits.max_webhooks > 0 && whCount >= whLimits.max_webhooks) {
    return fail(`当前套餐最多创建 ${whLimits.max_webhooks} 个 Webhook 订阅`);
  }
  const fmt = ['card', 'markdown', 'text', 'json'].indexOf(String(format || 'card')) >= 0
    ? String(format || 'card') : 'card';
  // 校验每个 target
  const validTargets: { mail_account_id: string; scope: 'alias_all' | 'account' }[] = [];
  const seen = new Set<string>();
  for (const t of rawTargets) {
    if (!t || typeof t !== 'object') return fail('监听列表格式错误');
    const mailAccountId = String(t.mail_account_id || '');
    const scope = String(t.scope || 'alias_all');
    if (!mailAccountId) return fail('监听列表缺邮箱 ID');
    if (seen.has(mailAccountId + '|' + scope)) continue;        // 去重
    seen.add(mailAccountId + '|' + scope);
    if (!['alias_all','account'].includes(scope)) {
      return fail('无效的监听范围,仅支持「整个邮箱」或「别名邮箱」');
    }
    // 邮箱必须存在且对当前用户可见
    const account = await db.getMailAccountRaw(ctx.env, user.id, mailAccountId);
    if (!account) return fail('无权操作该邮箱', 403);
    // 权限分离: 他人公开邮箱你没有「整个邮箱」监听权 (alias_all 包含主邮箱直收)
    // 「别名邮箱」(account) = 订阅者自己生成的、还活着的别名 —— 与邮箱主无关,允许
    if (scope === 'alias_all' && account.user_id !== user.id) {
      return fail(`邮箱「${account.email}」不是你自己绑定的,无法监听「整个邮箱」(仅可监听「别名邮箱」)`);
    }
    validTargets.push({ mail_account_id: mailAccountId, scope: scope as 'alias_all' | 'account' });
  }
  if (!validTargets.length) return fail('请至少选择一个有效的监听邮箱');

  // SSRF 防护:拒绝内网/元数据地址
  // SSRF 防护(语法 + DNS 解析): 云服务器上必须挡住内网 / 元数据地址,详见 src/safeurl.ts
  const unsafe = await checkOutboundUrl(url);
  if (unsafe) return fail(unsafe);

  const id = await db.createWebhookWithTargets(ctx.env, user.id, {
    url, secret: secret || null, events, format: fmt,
    targets: validTargets,
  });
  await db.addLog(ctx.env, user.id, user.username, '', 'create_webhook',
    `创建 Webhook ${url} (${validTargets.length} 个 target)`);
  return ok({ id });
}

// 全量修改一个 webhook:url / secret / events / format / is_active / 监听邮箱列表
export async function webhookUpdate(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  // 路径 PATCH /api/webhooks/:id,id 就是最后一段(没有 /test /format 尾段)
  const id = ctx.url.pathname.split('/').pop()!;
  const body = ctx.body || {};
  const opts: {
    url?: string;
    secret?: string | null;
    events?: string;
    format?: string;
    isActive?: boolean;
    targets?: { mail_account_id: string; scope: 'alias_all' | 'account' }[];
  } = {};
  if (typeof body.url === 'string') {
    if (!/^https?:\/\//.test(body.url)) return fail('URL 必须以 http(s):// 开头');
    const unsafe = await checkOutboundUrl(body.url);
    if (unsafe) return fail(unsafe);
    opts.url = body.url;
  }
  if (typeof body.secret === 'string') opts.secret = body.secret || null;
  if (typeof body.events === 'string') opts.events = body.events;
  if (typeof body.format === 'string') {
    if (!['card','markdown','text','json'].includes(body.format)) return fail('不支持的推送格式');
    opts.format = body.format;
  }
  if (typeof body.is_active === 'boolean') opts.isActive = body.is_active;

  // 替换监听邮箱列表
  if (Array.isArray(body.targets)) {
    const validTargets: { mail_account_id: string; scope: 'alias_all' | 'account' }[] = [];
    const seen = new Set<string>();
    for (const t of body.targets) {
      if (!t || typeof t !== 'object') return fail('监听列表格式错误');
      const mailAccountId = String(t.mail_account_id || '');
      const scope = String(t.scope || 'alias_all');
      if (!mailAccountId) return fail('监听列表缺邮箱 ID');
      if (seen.has(mailAccountId + '|' + scope)) continue;
      seen.add(mailAccountId + '|' + scope);
      if (!['alias_all','account'].includes(scope)) {
        return fail('无效的监听范围,仅支持「整个邮箱」或「别名邮箱」');
      }
      const account = await db.getMailAccountRaw(ctx.env, user.id, mailAccountId);
      if (!account) return fail('无权操作该邮箱', 403);
      // 权限分离: 他人公开邮箱不允许「整个邮箱」(alias_all 包含主邮箱直收)
      if (scope === 'alias_all' && account.user_id !== user.id) {
        return fail(`邮箱「${account.email}」不是你自己绑定的,无法监听「整个邮箱」(仅可监听「别名邮箱」)`);
      }
      validTargets.push({ mail_account_id: mailAccountId, scope: scope as 'alias_all' | 'account' });
    }
    if (!validTargets.length) return fail('请至少选择一个有效的监听邮箱');
    opts.targets = validTargets;
  }
  if (Object.keys(opts).length === 0) return fail('没有需要更新的字段');
  const ok2 = await db.updateWebhookFull(ctx.env, id, user.id, opts);
  if (!ok2) return fail('Webhook 不存在', 404);
  return ok(null);
}

// 投递记录 — 用于排查「测试显示成功但飞书没收到」之类的真实问题。
// 路径: GET /api/webhooks/:id/deliveries
export async function webhookDeliveries(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').slice(-2, -1)[0];
  const limit = Math.min(parseInt(String(ctx.url.searchParams.get('limit') || '30'), 10) || 30, 100);
  const list = await db.listWebhookDeliveries(ctx.env, user.id, id, limit);
  return ok({ deliveries: list });
}

// SSRF 防护:拦截内网 IP 和云元数据地址
// 放行常见第三方推送平台域名(飞书/钉钉/企业微信/Slack/Discord 等),便于直接推送

export async function webhookDelete(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').pop()!;
  const ok2 = await db.deleteWebhook(ctx.env, id, user.id);
  if (!ok2) return fail('Webhook 不存在', 404);
  return ok(null);
}

// 切换推送格式: card / markdown / text / json
export async function webhookSetFormat(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').slice(-2, -1)[0];
  const format = String(ctx.body?.format || 'card');
  if (['card', 'markdown', 'text', 'json'].indexOf(format) < 0) return fail('不支持的推送格式');
  const ok2 = await db.updateWebhookFormat(ctx.env, id, user.id, format);
  if (!ok2) return fail('Webhook 不存在', 404);
  return ok({ format });
}

export async function webhookTest(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  // 路径 /api/webhooks/:id/test, id 为倒数第二段(不能 pop,会拿到 'test')
  const id = ctx.url.pathname.split('/').slice(-2, -1)[0];
  const wh = await db.getWebhookById(ctx.env, id, user.id);
  if (!wh) return fail('Webhook 不存在', 404);
  const ok2 = await sendTestEvent(ctx.env, wh);
  // 把最近一条投递记录(HTTP 状态码 + 平台原始返回)直接带回前端:
  // 飞书/钉钉业务失败时仍是 HTTP 200,只看 success 无法定位,必须把响应体暴露出来。
  let status: number | null = null;
  let response = '';
  try {
    const list = await db.listWebhookDeliveries(ctx.env, user.id, id, 1);
    if (list[0]) { status = list[0].status; response = list[0].response || ''; }
  } catch { /* 投递记录表不可用时忽略 */ }
  return ok({
    success: ok2,
    status,
    response,
    hint: ok2
      ? '目标平台已确认接收。若群里仍无消息,请检查机器人是否还在该群。'
      : '推送失败,原因见 response(平台返回的业务错误)。',
  });
}

// 触发轮询推送 (需要 API Key)
export async function webhookPoll(ctx: Ctx): Promise<Response> {
  const user = await requireApiKey(ctx);
  const accountId = ctx.url.searchParams.get('account_id');
  if (!accountId) return fail('缺少 account_id');
  // 越权防护:校验 account_id 归属当前用户
  const account = await db.getMailAccountRaw(ctx.env, user.id, accountId);
  if (!account) return fail('无权操作该邮箱', 403);
  const result = await pollAndPush(ctx.env, accountId);
  await db.addLog(ctx.env, user.id, user.username, accountId, 'webhook_poll', `推送 ${result.pushed} 个`);
  return ok(result);
}

// ============ v3 SaaS: 运营配置中心(管理员热更新) ============
// 读取: 返回 当前值 + 默认值 + 字段规范(前端据此自动生成表单,新增字段不用改前端)
export async function adminGetAppConfig(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  const [config, meta] = await Promise.all([
    getAppConfig(ctx.env),
    db.getSetting(ctx.env, 'app_config_updated_at'),
  ]);
  return ok({
    config,
    defaults: DEFAULT_APP_CONFIG,
    fields: CONFIG_FIELD_SPECS,
    policy_labels: ACCESS_POLICY_LABEL,
    updated_at: meta || null,
  });
}

// 保存: 整体校验,任一字段非法则全部不保存(避免出现半套配置)
export async function adminUpdateAppConfig(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const current = await getAppConfig(ctx.env);
  const patch = (ctx.body && (ctx.body.config !== undefined ? ctx.body.config : ctx.body)) || {};
  const r = applyConfigPatch(current, patch);
  if (!('config' in r)) return fail(r.error);
  await saveAppConfig(ctx.env, r.config);
  const now = nowISO();
  await db.setSetting(ctx.env, 'app_config_updated_at', now);
  if (r.changed.length) {
    await db.addLog(ctx.env, admin.id, admin.username, '', 'update_app_config', `修改了 ${r.changed.length} 项配置: ${r.changed.join(', ')}`);
  }
  return ok({ config: r.config, changed: r.changed, updated_at: now });
}

// 未登录可读: 只出站首页定价 / 套餐对比要用的那部分(见 appconfig.publicAppConfig)
export async function publicConfig(ctx: Ctx): Promise<Response> {
  return ok(publicAppConfig(await getAppConfig(ctx.env)));
}

// ============ v3 SaaS: 定价 / 订阅 / 账单 ============
function pricingView(cfg: ReturnType<typeof peekAppConfig>) {
  return { ...cfg.pricing };
}

// 账单页拉取时顺带做一次「待支付订单状态同步」(KV 节流 60s,避免每次请求都打外网)。
// 这是 webhook 之外的兜底:用户付了款但回调丢失/被墙时,打开账单页就能看到状态更新。
async function maybeSyncPendingOrders(env: Env): Promise<void> {
  const KEY = 'waffo_last_order_sync';
  try {
    const last = Number(await env.KV.get(KEY) || 0);
    if (Date.now() - last < 60_000) return;
    await env.KV.put(KEY, String(Date.now()));
    const r = await waffo.syncPendingOrders(env);
    if (r.paid || r.expired) console.log(`[waffo] order sync: paid=${r.paid} expired=${r.expired}`);
  } catch (e) {
    console.error('[waffo] order sync error:', (e as Error).message);
  }
}

// 定价页一次拉全:套餐现状 + 定价 + 支付是否可用 + 账单
export async function billingOverview(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const cfg = peekAppConfig(ctx.env);
  void maybeSyncPendingOrders(ctx.env); // 不阻塞页面渲染
  const [plan, wcfg, orders, limits] = await Promise.all([
    planView(ctx, user.id), waffo.getWaffoConfig(ctx.env), db.listOrdersOfUser(ctx.env, user.id),
    planLimitsFor(ctx.env, user.id),
  ]);
  const idsRow = await ctx.env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('waffo_products')
    .first<{ value: string }>();
  let ids = { month: '', year: '' };
  try { ids = { ...ids, ...JSON.parse(idsRow?.value || '{}') }; } catch { /* ignore */ }
  return ok({
    plan, pricing: pricingView(cfg), plan_limits: limits,
    payment: {
      ready: waffo.waffoReady(wcfg) && !!(ids.month || ids.year),
      env: wcfg.env,
    },
    orders,
  });
}

export async function billingOrders(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  return ok({ list: await db.listOrdersOfUser(ctx.env, user.id) });
}

// 用户结账前验证券码:只做校验与折扣展示,不产生订单
export async function couponValidate(ctx: Ctx): Promise<Response> {
  await requireSession(ctx);
  try {
    return ok(await waffo.validateCoupon(ctx.env, String(ctx.body?.code || '')));
  } catch (e) {
    return fail((e as Error).message || '优惠券验证失败');
  }
}

// 创建结账会话:body.period = month | year
export async function billingCheckout(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const period = ctx.body?.period;
  if (!db.validBillingPeriod(period)) return fail('请选择月付或年付');
  if (user.is_admin) return fail('管理员账号恒为订阅版,无需购买');
  try {
    const r = await waffo.createCheckout(ctx.env, user.id, period, undefined, ctx.body?.promotion_code);
    await db.addLog(ctx.env, user.id, user.username, '', 'billing_checkout', `发起${period === 'year' ? '年付' : '月付'}订阅${ctx.body?.promotion_code ? '(使用优惠券)' : ''},本地订单 ${r.orderId}`);
    return ok(r);
  } catch (e) {
    const msg = (e as Error).message || '';
    // 优惠券被平台拒绝(过期/次数用完/不适用/码不存在)时给可操作的中文提示
    if (/409|not usable|coupon|promotion/i.test(msg)) return fail('优惠券不可用：请检查券码是否正确、是否过期/用完，或是否适用于当前套餐');
    return fail(msg || '创建支付订单失败');
  }
}

// 待支付订单续付:校验订单归属 + 仍为 created,重新生成结账链接。
// 旧会话 24h 过期后用户点「继续支付」走这里;不新建订单,订单号/金额/套餐不变。
export async function billingRepay(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/').slice(-2, -1)[0];
  const order = await db.getOrderOfUser(ctx.env, user.id, id);
  if (!order) return fail('订单不存在', 404);
  if (order.status !== 'created') return fail('该订单已' + (order.status === 'paid' ? '支付' : '结束'), 409);
  // 先同步一次状态:平台已支付的话不该再让用户在旧会话上重复付款
  try {
    await waffo.syncPendingOrders(ctx.env);
    const fresh = await db.getOrderOfUser(ctx.env, user.id, id);
    if (fresh && fresh.status !== 'created') {
      return fail('该订单已在支付平台完成，请刷新页面查看', 409);
    }
  } catch { /* 同步失败不阻断续付 */ }
  try {
    const r = await waffo.recreateCheckout(ctx.env, order, ctx.body?.promotion_code);
    await db.addLog(ctx.env, user.id, user.username, id, 'billing_repay', '重新生成待支付订单的结账链接');
    return ok({ url: r.url, expires_at: r.expiresAt, order_id: id });
  } catch (e) {
    return fail((e as Error).message || '重新生成支付链接失败');
  }
}

// ============ 托管管理(邮箱 + 域名统一视图) ============
// 管理员在一个表里看到全部托管目标:目标/用户/状态/策略/托管方式/添加与验证时间,
// 并可直接改策略、启停、重新验证、删除。删除沿用既有 /api/admin/mail_accounts/:id 与
// /api/admin/domains/:id,避免两套删除逻辑。
const HOSTING_METHOD: Record<string, string> = {
  gmail: 'Google OAuth 授权',
  outlook: 'Microsoft OAuth 授权',
  imap: 'IMAP 应用密码直连',
  forward: '邮件转发',
  domain: '域名 MX 托管',
};

export async function adminHostingList(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  const [accounts, domainRows] = await Promise.all([
    db.adminListAllAccounts(ctx.env), db.listAllDomains(ctx.env),
  ]);
  const list = [
    ...accounts.map(a => ({
      id: a.id, kind: 'mail_account', target: a.email,
      user_id: a.owner_id, username: a.owner_username,
      status: a.status || 'active', access: a.access || (a.is_public ? 'public' : 'private'),
      method: String(a.provider) === 'domain' ? '域名 MX 托管 · 附属邮箱' : (HOSTING_METHOD[a.provider] || a.provider),
      provider: a.provider,
      created_at: a.created_at,
      verified_at: a.verified_at || null,
      last_checked_at: a.last_checked_at || null,
      error: a.last_check_error || null,
      note: a.notes || '',
      supports_alias: !!a.supports_alias,
    })),
    ...domainRows.map(d => ({
      id: d.id, kind: 'domain', target: d.domain,
      user_id: d.user_id, username: d.username || '',
      status: d.status, access: d.access || 'private',
      method: HOSTING_METHOD.domain, provider: 'domain',
      created_at: d.created_at,
      verified_at: d.mx_verified_at || null,
      last_checked_at: d.last_checked_at || null,
      error: d.status === 'invalid' ? 'MX 未指向本站收信服务器' : null,
      note: d.mail_account_id || '',
      supports_alias: true,
    })),
  ].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return ok({ list, verification: peekAppConfig(ctx.env).verification });
}

export async function adminHostingUpdate(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const seg = ctx.url.pathname.split('/');
  const id = seg[seg.length - 1] || '';
  const kind = ctx.body?.kind === 'domain' ? 'domain' : 'mail_account';
  const b = ctx.body || {};
  if (kind === 'mail_account') {
    const accounts = await db.adminListAllAccounts(ctx.env);
    const row = accounts.find(a => a.id === id);
    if (!row) return fail('托管目标不存在', 404);
    if (b.access !== undefined) {
      const access = parseAccessInput(b);
      if (!access) return fail('访问策略无效');
      await db.adminUpdateMailAccount(ctx.env, id, undefined, access);
    }
    if (b.status !== undefined && b.status !== 'active' && b.status !== 'disabled' && b.status !== 'invalid') {
      return fail('状态无效');
    }
    if (b.status !== undefined || b.verified !== undefined) {
      await db.updateMailAccountVerification(ctx.env, id, {
        status: b.status !== undefined ? b.status : (b.verified ? 'active' : 'invalid'),
        checkedAt: new Date().toISOString(),
      });
    }
    if (b.notes !== undefined || b.alias_template !== undefined || b.supports_alias !== undefined) {
      await db.updateMailAccountConfig(ctx.env, row.owner_id, id, {
        notes: b.notes,
        aliasTemplate: b.alias_template,
      });
      if (b.supports_alias !== undefined) {
        await ctx.env.DB.prepare('UPDATE mail_accounts SET supports_alias = ? WHERE id = ?')
          .bind(b.supports_alias ? 1 : 0, id).run();
      }
    }
    await db.addLog(ctx.env, admin.id, admin.username, row.email, 'admin_hosting_update',
      `编辑托管邮箱 ${row.email}: ${JSON.stringify(b).slice(0, 200)}`);
    return ok({ id });
  }
  const rows = await db.listAllDomains(ctx.env);
  const row = rows.find(d => d.id === id);
  if (!row) return fail('托管域名不存在', 404);
  if (b.status !== undefined && b.status !== 'active' && b.status !== 'disabled' && b.status !== 'invalid') {
    return fail('状态无效');
  }
  if (b.status !== undefined) {
    await ctx.env.DB.prepare('UPDATE domains SET status = ? WHERE id = ?').bind(b.status, id).run();
  }
  if (b.access !== undefined) {
    const access = parseAccessInput(b);
    if (!access) return fail('访问策略无效');
    await ctx.env.DB.prepare('UPDATE domains SET access = ? WHERE id = ?').bind(access, id).run();
  }
  await db.addLog(ctx.env, admin.id, admin.username, row.domain, 'admin_hosting_update',
    `编辑托管域名 ${row.domain}: ${JSON.stringify(b).slice(0, 200)}`);
  return ok({ id });
}

export async function adminHostingVerify(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const seg = ctx.url.pathname.split('/');
  const id = seg[seg.length - 2] || '';
  const kind = ctx.body?.kind === 'domain' ? 'domain' : 'mail_account';
  const r = await verifyModule.verifyOne(ctx.env, kind, id, true);
  if (!r) return fail('托管目标不存在', 404);
  await db.addLog(ctx.env, admin.id, admin.username, r.target, 'admin_hosting_verify',
    `手动验证 ${r.target}: ${r.ok ? '通过' : '失败 - ' + r.reason}`);
  return ok(r);
}

// Waffo Webhook:原始 body 验签 → 幂等处理。验签失败 401;其余一律 200(避免平台反复重试压垮)
export async function waffoWebhook(ctx: Ctx): Promise<Response> {
  const raw = await ctx.req.arrayBuffer();
  const wcfg = await waffo.getWaffoConfig(ctx.env);
  const header = ctx.req.headers.get('x-waffo-signature');
  let mode: 'test' | 'prod' = wcfg.env;
  let ev: Record<string, any> = {};
  try { ev = JSON.parse(new TextDecoder().decode(raw)); } catch { /* 非 JSON */ }
  if (ev && (ev.mode === 'test' || ev.mode === 'prod')) mode = ev.mode;
  const v = await waffo.verifyWebhookSignature(raw, header, mode, wcfg.webhook_public_key);
  if (!v.ok) {
    console.warn('[waffo] webhook rejected:', v.reason);
    return Response.json({ code: 1, msg: 'invalid signature', data: null }, { status: 401 });
  }
  if (!ev || typeof ev !== 'object') return Response.json({ code: 1, msg: 'bad payload', data: null }, { status: 400 });
  let result = 'error';
  try { result = await waffo.handleWaffoEvent(ctx.env, ev); }
  catch (e) { console.error('[waffo] handle event failed:', e); result = 'error: ' + (e as Error).message; }
  return Response.json({ code: 0, msg: 'ok', data: { result } });
}

// ---- 管理员:支付设置 ----
export async function adminWaffoGet(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  const cfg = await waffo.getWaffoConfig(ctx.env);
  const idsRow = await ctx.env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('waffo_products')
    .first<{ value: string }>();
  let ids = { month: '', year: '' };
  try { ids = { ...ids, ...JSON.parse(idsRow?.value || '{}') }; } catch { /* ignore */ }
  const [remote, orders, events] = await Promise.all([
    waffo.waffoRemoteStatus(ctx.env), db.adminListOrders(ctx.env),
    ctx.env.DB.prepare('SELECT id, event_type, order_id, user_id, result, created_at FROM waffo_events ORDER BY created_at DESC LIMIT 50')
      .all<{ id: string; event_type: string; order_id: string; user_id: string; result: string; created_at: string }>(),
  ]);
  return ok({
    config: {
      merchant_id: cfg.merchant_id, store_id: cfg.store_id, env: cfg.env, currency: cfg.currency,
      private_key_set: !!cfg.private_key, private_key_masked: waffo.maskSecret(cfg.private_key),
      webhook_key_override: !!cfg.webhook_public_key,
    },
    ready: waffo.waffoReady(cfg),
    webhook_url: waffo.webhookUrl(ctx.env),
    product_ids: ids,
    events: waffo.WAFFO_EVENTS_ALL,
    remote,
    orders, recent_events: events.results || [],
  });
}

export async function adminWaffoSave(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const b = ctx.body || {};
  const cur = await waffo.getWaffoConfig(ctx.env);
  const next: waffo.WaffoConfig = {
    merchant_id: typeof b.merchant_id === 'string' ? b.merchant_id.trim() : cur.merchant_id,
    store_id: typeof b.store_id === 'string' ? b.store_id.trim() : cur.store_id,
    private_key: typeof b.private_key === 'string' && b.private_key.trim() ? b.private_key.trim().replace(/\\n/g, '\n') : cur.private_key,
    env: b.env === 'test' || b.env === 'prod' ? b.env : cur.env,
    currency: typeof b.currency === 'string' && b.currency.trim() ? b.currency.trim().toUpperCase() : cur.currency,
    webhook_public_key: typeof b.webhook_public_key === 'string' ? b.webhook_public_key.trim() : cur.webhook_public_key,
  };
  if (next.currency.length !== 3) return fail('货币代码必须是 3 位 ISO 代码,如 USD');
  if (next.merchant_id || next.store_id || next.private_key) {
    if (!(next.merchant_id && next.store_id && next.private_key)) return fail('商户 ID、商店 ID、API 私钥必须同时填写(或同时留空)');
  }
  if (next.private_key) {
    try {
      const der = waffo.derForTest(next.private_key);
      await crypto.subtle.importKey('pkcs8', der as ArrayBuffer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    } catch { return fail('API 私钥无法解析(应为 Waffo 后台给出的 PKCS#8 私钥)'); }
  }
  await waffo.saveWaffoConfig(ctx.env, next);
  await db.addLog(ctx.env, admin.id, admin.username, '', 'waffo_config', '更新了支付设置');
  return ok({ saved: true });
}

// 一键:按运营配置的定价创建 / 更新产品并发布,注册 Webhook
export async function adminWaffoSync(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  try {
    const products = await waffo.waffoSyncProducts(ctx.env);
    const webhook = await waffo.waffoEnsureWebhook(ctx.env);
    await db.addLog(ctx.env, admin.id, admin.username, '', 'waffo_sync', `同步产品 ${JSON.stringify(products)};webhook ${webhook.id}`);
    return ok({ products, webhook });
  } catch (e) {
    console.error('[waffo] sync failed:', e);
    return fail((e as Error).message || '同步失败');
  }
}

// ============ v3 SaaS: 优惠券管理 ============
function couponError(e: unknown): string {
  const msg = (e as Error).message || '优惠券操作失败';
  if (/409|code.*taken|duplicate/i.test(msg)) return '券码已被占用，请换一个';
  return msg;
}

export async function adminListCoupons(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  try { return ok({ list: await waffo.listCoupons(ctx.env) }); }
  catch (e) { return fail(couponError(e)); }
}

export async function adminCreateCoupon(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const b = ctx.body || {};
  const name = String(b.name || '').trim();
  if (!name || name.length > 64) return fail('券名称必填且不超过 64 字');
  const code = String(b.code || '').trim().toUpperCase();
  if (code && !/^[A-Z0-9-]{3,32}$/.test(code)) return fail('券码只能是 3–32 位字母、数字或连字符');
  const kind = b.kind === 'percent' ? 'percent' : b.kind === 'fixed' ? 'fixed' : '';
  if (!kind) return fail('优惠类型只能是 fixed 或 percent');
  let amount = 0, percent = 0;
  if (kind === 'fixed') {
    amount = Number(b.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) return fail('优惠金额必须是大于 0 的数字');
  } else {
    percent = Number(b.percent);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) return fail('折扣百分比必须在 1–100 之间');
  }
  let maxRedemptions: number | null = null;
  if (b.max_redemptions !== undefined && b.max_redemptions !== null && b.max_redemptions !== '') {
    maxRedemptions = Number(b.max_redemptions);
    if (!Number.isInteger(maxRedemptions) || maxRedemptions < 1) return fail('发放数量必须是正整数');
  }
  let expiresAt: string | null = null;
  if (b.expires_at) {
    const t = Date.parse(String(b.expires_at));
    if (!Number.isFinite(t)) return fail('过期时间格式无效');
    if (t <= Date.now()) return fail('过期时间必须晚于当前时间');
    expiresAt = new Date(t).toISOString();
  }
  const duration = b.duration === 'repeating' || b.duration === 'forever' ? b.duration : 'once';
  const durationInPeriods = duration === 'repeating' ? Math.max(1, Number(b.duration_in_periods) || 1) : null;
  try {
    const coupon = await waffo.createCoupon(ctx.env, {
      name, code, kind, amount, percent, maxRedemptions, expiresAt, duration, durationInPeriods,
    });
    await db.addLog(ctx.env, admin.id, admin.username, '', 'coupon_create', `创建优惠券 ${name} (${coupon.code || code || '随机码'})`);
    return ok({ coupon });
  } catch (e) { return fail(couponError(e)); }
}

export async function adminDeactivateCoupon(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const id = ctx.url.pathname.split('/').slice(-2, -1)[0] || '';
  if (!id || !/^CPN_/.test(id)) return fail('优惠券 ID 无效');
  try {
    const coupon = await waffo.deactivateCoupon(ctx.env, id);
    await db.addLog(ctx.env, admin.id, admin.username, '', 'coupon_deactivate', `停用优惠券 ${id}`);
    return ok({ coupon });
  } catch (e) { return fail(couponError(e)); }
}

export async function adminListAllOrders(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  return ok({ list: await db.adminListOrders(ctx.env) });
}

// ============ v3 SaaS: 托管域名 ============
function domainListView(env: Env, rows: Array<db.DomainRow & { username?: string }>) {
  return rows.map(r => domains.domainView(r, peekAppConfig(env).mail.smtp_hostname));
}

export async function accountListDomains(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const [rows, plan] = await Promise.all([db.listDomainsOfUser(ctx.env, user.id), planView(ctx, user.id)]);
  return ok({
    list: domainListView(ctx.env, rows),
    max: plan.max_domains,
    max_label: plan.plan_label,
    enabled: domains.hostedDomainsOpen(ctx.env),
    smtp_hostname: peekAppConfig(ctx.env).mail.smtp_hostname,
  });
}

export async function accountAddDomain(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  let access: AccessPolicy | undefined;
  try { access = parseAccessInput(ctx.body); } catch (e) { return fail((e as Error).message); }
  const r = await domains.addDomain(ctx.env, user.id, String(ctx.body?.domain || ''), access);
  if (r.err || !r.row) return fail(r.err || '添加失败', r.status || 400);
  await db.addLog(ctx.env, user.id, user.username, r.row.domain, 'add_domain', `托管域名 ${r.row.domain}`);
  const fresh = (await db.listDomainsOfUser(ctx.env, user.id)).find(d => d.id === r.row!.id)!;
  return ok(domainListView(ctx.env, [fresh])[0]);
}

export async function accountCheckDomain(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const row = await db.getDomain(ctx.env, user.id, ctx.url.pathname.split('/')[4]);
  if (!row) return fail('域名不存在', 404);
  const fresh = await domains.refreshDomainStatus(ctx.env, row);
  const check = await domains.checkDomainMx(ctx.env, fresh.domain);
  return ok({ ...domains.domainView(fresh, peekAppConfig(ctx.env).mail.smtp_hostname), check });
}

export async function accountDomainAccess(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const id = ctx.url.pathname.split('/')[4];
  let access: AccessPolicy;
  try { access = parseAccessInput(ctx.body) ?? 'private'; } catch (e) { return fail((e as Error).message); }
  const r = await domains.setDomainAccess(ctx.env, user.id, id, access);
  if (r.err) return fail(r.err, r.status || 400);
  return ok({ id, access });
}

export async function accountDeleteDomain(ctx: Ctx): Promise<Response> {
  const user = await requireSession(ctx);
  const row = await db.getDomain(ctx.env, user.id, ctx.url.pathname.split('/')[4]);
  if (!row) return fail('域名不存在', 404);
  await db.deleteDomain(ctx.env, row.id);
  await db.addLog(ctx.env, user.id, user.username, row.domain, 'delete_domain', `删除托管域名 ${row.domain}`);
  return ok(null);
}

export async function adminListAllDomains(ctx: Ctx): Promise<Response> {
  await requireAdmin(ctx);
  const rows = await db.listAllDomains(ctx.env);
  return ok({ list: domainListView(ctx.env, rows), smtp_hostname: peekAppConfig(ctx.env).mail.smtp_hostname });
}

export async function adminSetDomainStatus(ctx: Ctx): Promise<Response> {
  const admin = await requireAdmin(ctx);
  const id = ctx.url.pathname.split('/')[4];
  const status = ctx.body?.status;
  if (status !== 'active' && status !== 'disabled') return fail('status 只能是 active 或 disabled');
  const ok2 = await domains.adminSetDomainStatus(ctx.env, id, status);
  if (!ok2) return fail('域名不存在', 404);
  await db.addLog(ctx.env, admin.id, admin.username, id, 'admin_domain_status', `域名 ${id} 状态设为 ${status}`);
  return ok({ id, status });
}
