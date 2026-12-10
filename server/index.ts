// v3 SaaS 服务端入口(云服务器 / Node)
//
// 启动顺序: 读配置 → 打开 SQLite(全新库先铺 schema.sql) → initDB(建管理员)
//          → ensureSchema(增量迁移) → 预热运营配置 → 监听 HTTP → 启动每分钟补推定时器
//
// 环境变量(见 .env.example):
//   PORT / HOST            监听地址,默认 0.0.0.0:7777
//   BASE_URL               站点对外地址
//   JWT_SECRET / ENCRYPT_KEY / ADMIN_PASSWORD / ADMIN_USERNAME
//   INGEST_SECRET          收信入口 HMAC 密钥(为空则关闭 /api/ingest/email)
//   DATA_DIR / STATIC_DIR  数据目录 / 静态资源目录,默认 ./data 与 ./static
import worker from '../src/index';
import { initDB, ensureSchema } from '../src/db';
import { getAppConfig, saveAppConfig, peekAppConfig } from '../src/appconfig';
import { createEnv, loadServerConfig } from './runtime';
import { startHttp } from './http';
import { setDnsResolver, setSelfAddresses } from '../src/safeurl';
import { lookup, Resolver } from 'node:dns/promises';
import { startSmtp } from './smtp';
import { setMxResolver, repairMissingCatchAll } from '../src/domains';
import { setImapTester } from '../src/routes';
import { testImapConnection, syncImapAccounts } from './imap';
import { syncOAuthAccounts } from './oauth-sync';
import { setVerifyImapTester, verifyHostingTargets } from '../src/verify';
import { syncPendingOrders } from '../src/waffo';
import { networkInterfaces } from 'node:os';

// 出站 URL 校验需要真实 DNS 解析(防 SSRF);把本机所有网卡地址与站点自身域名也列为「不可回调」
function installOutboundGuard(baseUrl: string): void {
  const self = new Set<string>();
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const ni of list || []) if (ni && ni.address) self.add(ni.address);
    }
  } catch { /* ignore */ }
  try { self.add(new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '')); } catch { /* ignore */ }
  setSelfAddresses([...self]);
  // 返回该域名解析出的全部地址;是否属于内网由 src/safeurl.ts 逐个判定
  setDnsResolver(async (host) => {
    const rows = await lookup(host, { all: true, verbatim: true });
    return rows.map(r => r.address);
  });
}

const CRON_INTERVAL_MS = 60_000;

async function main(): Promise<void> {
  const rootDir = (process.env.APP_ROOT || process.cwd()).replace(/[\\/]+$/, '');
  const cfg = loadServerConfig(rootDir);
  const { env, dbFile, fresh } = createEnv(cfg);
  installOutboundGuard(cfg.baseUrl);

  await initDB(env);
  await ensureSchema(env);

  // 数据自愈: 托管域名的 catch-all 邮箱行若缺失则补建(否则该域名无法出现在可用列表/无法派生别名)
  try {
    const fixed = await repairMissingCatchAll(env);
    if (fixed) console.log(`[repair] 补建了 ${fixed} 个托管域名的 catch-all 邮箱记录`);
  } catch (e) { console.error('[repair] catch-all 自愈失败:', (e as Error).message); }

  // 运营配置: 首次启动且管理员还没配置收信参数时,用 .env 的值做种子,
  // 之后一切以后台为准(.env 里的旧值不再生效)。
  const config = await getAppConfig(env);
  const mail = config.mail;
  const seedPatch = {
    forward_address: mail.forward_address || cfg.seed.forward_address,
    recv_domain: mail.recv_domain || cfg.seed.recv_domain,
    catchall_account_id: mail.catchall_account_id || cfg.seed.catchall_account_id,
  };
  const current = { forward_address: mail.forward_address, recv_domain: mail.recv_domain, catchall_account_id: mail.catchall_account_id };
  if (JSON.stringify(seedPatch) !== JSON.stringify(current)) {
    await saveAppConfig(env, { ...config, mail: { ...mail, ...seedPatch } });
  }

  // 让「绑定邮箱」走真正的 IMAP 连接测试(应用密码当场验证)
  setImapTester(testImapConnection);
  setVerifyImapTester(testImapConnection);

  const server = startHttp(worker, env, { port: cfg.port, host: cfg.host, maxBodyBytes: cfg.maxBodyBytes });

  // 每分钟补推: 与 Workers 的 cron 触发器等价(实时推送在收信入口里完成,这里只兜底)
  const timer = setInterval((): void => {
    worker.scheduled({} as ScheduledEvent, env, {
      waitUntil(p: Promise<unknown>) { p.catch(e => console.error('[cron]', e)); },
      passThroughOnException() { /* noop */ },
    } as unknown as ExecutionContext).catch(e => console.error('[cron] scheduled error:', e));
    // IMAP 直连邮箱:每分钟把新邮件按原始 MIME 入库,后续归属/查询/推送全部复用既有链路
    void syncImapAccounts(env).then(r => {
      if (r.messages) console.log(`[imap] 同步 ${r.accounts} 个邮箱,新入库 ${r.messages} 封`);
      if (r.errors.length) console.warn('[imap] 同步异常:', r.errors.slice(0, 3).join(' | '));
    }).catch(e => console.error('[imap] sync error:', (e as Error).message));
    // OAuth 托管邮箱(Gmail/Outlook):每分钟把平台新邮件按原始 MIME 入库
    void syncOAuthAccounts(env).then(r => {
      if (r.messages) console.log(`[oauth] 同步 ${r.accounts} 个邮箱,新入库 ${r.messages} 封`);
      if (r.errors.length) console.warn('[oauth] 同步异常:', r.errors.slice(0, 3).join(' | '));
    }).catch(e => console.error('[oauth] sync error:', (e as Error).message));
    // 托管目标健康检查:按管理员配置的间隔验证邮箱/域名,失效即停用并告警
    void verifyHostingTargets(env).then(r => {
      if (r.checked) console.log(`[verify] 检查 ${r.checked} 个托管目标,失效 ${r.failed} 个`);
    }).catch(e => console.error('[verify] 检查异常:', (e as Error).message));
    // 待支付订单状态同步:webhook 之外的兜底,付款成功但回调丢失时也能自动更新
    void syncPendingOrders(env).then(r => {
      if (r.paid || r.expired) console.log(`[waffo] 订单同步:已支付 ${r.paid},已过期 ${r.expired}`);
    }).catch(e => console.error('[waffo] 订单同步异常:', (e as Error).message));
  }, CRON_INTERVAL_MS);
  // HTTP 服务本身会让进程保活;定时器不占用事件循环,方便收到信号后干净退出
  (timer as unknown as { unref?: () => void }).unref?.();

  console.log(`[boot] mail-alias v3 已启动`);
  console.log(`[boot]   站点地址   ${cfg.baseUrl}`);
  console.log(`[boot]   数据库     ${dbFile}${fresh ? '(全新)' : ''}`);
  console.log(`[boot]   收信入口   ${cfg.ingestSecret ? '已开启(HMAC)' : '未配置 INGEST_SECRET,已关闭'}`);

  // 托管域名的 MX 校验:固定走公共 DNS,避免系统 resolver 因本地缓存 / 劫持给出错误结果
  const mx = new Resolver();
  mx.setServers(['1.1.1.1', '8.8.8.8', '1.0.0.1']);
  setMxResolver((hostname) => mx.resolveMx(hostname));

  // 内置 SMTP(仅入站):SMTP_PORT 为空则不启动
  let smtp: ReturnType<typeof startSmtp> | null = null;
  // 配置来自 cfg.smtp(.env 经 loadServerConfig 读取;process.env 在 systemd 下没有这些键)
  if (cfg.smtp.port > 0) {
    smtp = startSmtp(env, {
      port: cfg.smtp.port,
      host: cfg.smtp.host,
      hostname: peekAppConfig(env).mail.smtp_hostname || cfg.smtp.hostname,
      tlsCert: cfg.smtp.tlsCert || undefined,
      tlsKey: cfg.smtp.tlsKey || undefined,
    });
    console.log(`[boot]   SMTP 收信  ${smtp.address}(仅入站,未登记地址一律 550)`);
  }

  const shutdown = (signal: string) => {
    console.log(`[boot] 收到 ${signal},正在停止…`);
    clearInterval(timer);
    smtp?.close().catch(() => { /* ignore */ });
    server.close(() => process.exit(0));
    // 兜底: 5 秒内没关完就直接退出,避免 systemd 等待超时强杀
    setTimeout(() => process.exit(0), 5000);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(e => {
  console.error('[boot] 启动失败:', (e as Error).message || e);
  process.exit(1);
});
