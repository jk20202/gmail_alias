// v3 SaaS 运行时适配层: 让原有 Worker 代码原样跑在云服务器的 Node 上。
//
// 思路: 业务代码(src/)只依赖 Env 上的四个「绑定」—— DB / KV / EMAIL_RAW / ASSETS,
// 以及几个字符串变量。这里用 Node 自带能力把这四个绑定实现出来:
//
//   DB         → node:sqlite 的 DatabaseSync(单文件 SQLite,WAL 模式),提供 D1 同款
//                prepare().bind().first()/all()/run() 接口
//   KV         → 同一个 SQLite 文件里的 _node_kv 表(带过期时间),进程重启不丢会话
//   EMAIL_RAW  → 数据目录下的文件存储(原始 .eml)
//   ASSETS     → static/ 目录的静态文件服务
//
// 零第三方依赖、不需要 node-gyp 编译,服务器上只要 Node >= 22.13(自带 node:sqlite)。
//
// 热更新: UNIFIED_FORWARD_ADDRESS / RECV_DOMAIN / CATCHALL_ACCOUNT_ID 这三个变量
// 在 Worker 里是部署时写死的;这里改成 getter,每次读取都取管理员后台的最新配置
// (src/appconfig.ts 的进程内缓存),所以业务代码一行不用改就获得了热更新能力。
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import schemaSql from '../schema.sql';
import type { Env } from '../src/types';
import { peekAppConfig } from '../src/appconfig';

export interface ServerConfig {
  rootDir: string;
  envPath: string;
  port: number;
  host: string;
  baseUrl: string;
  dataDir: string;
  staticDir: string;
  jwtSecret: string;
  encryptKey: string;
  adminUsername: string;
  adminPassword: string;
  ingestSecret: string;
  maxBodyBytes: number;
  // 首次启动时若管理员尚未在后台配置收信参数,用这几个 .env 值作为初始值
  seed: { forward_address: string; recv_domain: string; catchall_account_id: string };
  // 内置 SMTP(仅入站):SMTP_PORT 为 0 表示不启动。注意 .env 的值不会导出到 process.env,
  // 一律通过这里读取(否则 systemd 下 process.env.SMTP_* 永远为空,SMTP 静默不启动)
  smtp: { port: number; host: string; hostname: string; tlsCert: string; tlsKey: string };
}

// ============ .env 读取(不依赖 dotenv) ============
function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export const DB_FILENAME = 'mail-alias.sqlite';

// 进程环境变量优先于 .env(容器 / systemd 注入的值不应被文件覆盖)
export function loadServerConfig(rootDir: string, procEnv: Record<string, string | undefined> = process.env): ServerConfig {
  const envPath = procEnv.ENV_FILE || path.join(rootDir, '.env');
  let fileVals: Record<string, string> = {};
  if (fs.existsSync(envPath)) {
    try { fileVals = parseDotEnv(new TextDecoder().decode(fs.readFileSync(envPath))); }
    catch (e) { console.error(`读取 ${envPath} 失败:`, e); }
  }
  const get = (key: string): string => {
    const fromProcess = procEnv[key];
    return (fromProcess !== undefined && fromProcess !== '') ? fromProcess : (fileVals[key] || '');
  };

  const dataDir = path.resolve(rootDir, get('DATA_DIR') || 'data');
  const dbFile = path.join(dataDir, DB_FILENAME);
  const jwtSecret = get('JWT_SECRET');
  const encryptKey = get('ENCRYPT_KEY');
  const adminPassword = get('ADMIN_PASSWORD');
  const baseUrl = get('BASE_URL').replace(/\/+$/, '');

  const missing: string[] = [];
  if (jwtSecret.length < 16) missing.push('JWT_SECRET(至少 16 位随机串)');
  if (encryptKey.length < 16) missing.push('ENCRYPT_KEY(32 字节的 base64url)');
  if (!/^https?:\/\/[^\s]+$/.test(baseUrl)) missing.push('BASE_URL(站点对外地址,如 https://example.com)');
  // 管理员密码只在「数据库里还没有数据」时用于初始化;已有库则不再要求
  if (adminPassword.length < 8 && !fs.existsSync(dbFile)) missing.push('ADMIN_PASSWORD(首次启动创建管理员,至少 8 位)');
  if (missing.length) {
    throw new Error(
      `服务端配置不完整,缺少: ${missing.join('、')}\n`
      + `请在 ${envPath} 里补齐(首次部署可执行 npm run init 自动生成密钥),然后重启服务。`,
    );
  }

  const maxBodyMb = Math.max(1, parseInt(get('MAX_BODY_MB') || '30', 10) || 30);
  const smtpPort = parseInt(get('SMTP_PORT') || '0', 10);
  const smtp = {
    port: Number.isFinite(smtpPort) && smtpPort > 0 ? smtpPort : 0,
    host: get('SMTP_HOST') || '0.0.0.0',
    hostname: get('SMTP_HOSTNAME') || 'mx.' + new URL(baseUrl).hostname,
    tlsCert: get('SMTP_TLS_CERT'),
    tlsKey: get('SMTP_TLS_KEY'),
  };
  // 两项必须同时有才启用 STARTTLS,避免只填了一项在握手时才报错
  if (!smtp.tlsCert || !smtp.tlsKey) { smtp.tlsCert = ''; smtp.tlsKey = ''; }
  if (smtp.port > 0) {
    for (const f of [smtp.tlsCert, smtp.tlsKey]) {
      if (f && !fs.existsSync(f)) console.warn(`[boot] 警告: SMTP 证书文件不存在 ${f}(STARTTLS 暂不可用)`);
    }
  }
  return {
    rootDir,
    envPath,
    port: parseInt(get('PORT') || '7777', 10) || 7777,
    host: get('HOST') || '0.0.0.0',
    baseUrl,
    dataDir,
    staticDir: path.resolve(rootDir, get('STATIC_DIR') || 'static'),
    jwtSecret,
    encryptKey,
    adminUsername: get('ADMIN_USERNAME') || 'admin',
    adminPassword,
    ingestSecret: get('INGEST_SECRET'),
    maxBodyBytes: maxBodyMb * 1024 * 1024,
    smtp,
    seed: {
      forward_address: get('UNIFIED_FORWARD_ADDRESS'),
      recv_domain: get('RECV_DOMAIN'),
      catchall_account_id: get('CATCHALL_ACCOUNT_ID'),
    },
  };
}

// ============ D1 兼容层 ============
type SqlParam = string | number | null | Uint8Array;
interface StmtMeta { changes: number; last_row_id: number; duration: number; rows_read: number; rows_written: number }
interface StmtResult<T = unknown> { success: boolean; results: T[]; meta: StmtMeta }

// D1 对 undefined 直接报错;这里宽松处理成 NULL,避免线上因一个空字段整条请求 500
function toParam(v: unknown): SqlParam {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return String(v);
}

function metaOf(changes: number, lastRowId: number): StmtMeta {
  return { changes, last_row_id: lastRowId, duration: 0, rows_read: 0, rows_written: changes };
}

class BoundStatement {
  constructor(private stmt: StatementSync, private args: unknown[]) {}

  bind(...args: unknown[]): BoundStatement { return new BoundStatement(this.stmt, [...this.args, ...args]); }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const row = this.stmt.get(...this.args.map(toParam)) as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    return (colName !== undefined ? row[colName] : row) as T;
  }

  async all<T = Record<string, unknown>>(): Promise<StmtResult<T>> {
    const rows = this.stmt.all(...this.args.map(toParam)) as T[];
    return { success: true, results: rows, meta: metaOf(0, 0) };
  }

  async run(): Promise<StmtResult> {
    const r = this.stmt.run(...this.args.map(toParam));
    return { success: true, results: [], meta: metaOf(Number(r.changes), Number(r.lastInsertRowid)) };
  }

  async raw<T = unknown[]>(): Promise<StmtResult<T> & { raw: T[] }> {
    const rows = this.stmt.all(...this.args.map(toParam)) as Record<string, unknown>[];
    const raw = rows.map(r => Object.values(r)) as T[];
    return { success: true, results: raw, raw, meta: metaOf(0, 0) };
  }
}

class NodeD1 {
  private stmtCache = new Map<string, StatementSync>();
  constructor(private db: DatabaseSync) {}

  prepare(sql: string): BoundStatement {
    let stmt = this.stmtCache.get(sql);
    if (!stmt) {
      try { stmt = this.db.prepare(sql); }
      catch (e) {
        const msg = (e as Error).message || '';
        // 迁移里的 ALTER TABLE ADD COLUMN / CREATE INDEX IF NOT EXISTS 对已存在的列/索引报错是预期内的幂等行为,不算故障
        if (!/duplicate column name|already exists/i.test(msg)) console.error('[db] prepare 失败:', msg, '|', sql.slice(0, 300));
        throw e;
      }
      if (this.stmtCache.size > 2000) this.stmtCache.clear();
      this.stmtCache.set(sql, stmt);
    }
    return new BoundStatement(stmt, []);
  }

  async batch(stmts: BoundStatement[]): Promise<StmtResult[]> {
    this.db.exec('BEGIN');
    try {
      const out: StmtResult[] = [];
      for (const s of stmts) out.push(await s.run());
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    this.db.exec(sql);
    return { count: 1, duration: 0 };
  }
}

// ============ KV 兼容层(SQLite 表,带过期时间) ============
class NodeKV {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS _node_kv (
      key        TEXT PRIMARY KEY,
      value      TEXT,
      expires_at INTEGER
    )`);
  }

  async get(key: string, opts?: string | { type?: string }): Promise<unknown> {
    const row = this.db.prepare('SELECT value, expires_at FROM _node_kv WHERE key = ?').get(key) as
      { value: string | null; expires_at: number | null } | undefined;
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at <= Date.now()) {
      this.db.prepare('DELETE FROM _node_kv WHERE key = ?').run(key);
      return null;
    }
    const text = row.value ?? '';
    const type = typeof opts === 'string' ? opts : (opts?.type || 'text');
    if (type === 'json') { try { return JSON.parse(text); } catch { return null; } }
    if (type === 'arrayBuffer') return new TextEncoder().encode(text).buffer;
    return text;
  }

  async put(key: string, value: string | ArrayBuffer | Uint8Array, opts?: { expirationTtl?: number }): Promise<void> {
    const bytes = typeof value === 'string'
      ? new TextEncoder().encode(value)
      : (value instanceof ArrayBuffer ? new Uint8Array(value) : value);
    const text = new TextDecoder().decode(bytes);
    const ttl = opts?.expirationTtl;
    const expires = ttl && ttl > 0 ? Date.now() + Math.floor(ttl) * 1000 : null;
    this.db.prepare(
      'INSERT INTO _node_kv(key, value, expires_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at'
    ).run(key, text, expires);
  }

  async delete(key: string): Promise<void> {
    this.db.prepare('DELETE FROM _node_kv WHERE key = ?').run(key);
  }

  async list(opts: { prefix?: string } = {}): Promise<{ keys: Array<{ name: string }>; list_complete: boolean }> {
    const prefix = opts.prefix || '';
    const rows = this.db.prepare('SELECT key, expires_at FROM _node_kv WHERE substr(key, 1, ?) = ? ORDER BY key')
      .all(prefix.length, prefix) as Array<{ key: string; expires_at: number | null }>;
    const now = Date.now();
    return {
      keys: rows.filter(r => r.expires_at === null || r.expires_at > now).map(r => ({ name: r.key })),
      list_complete: true,
    };
  }
}

// ============ R2 兼容层(本地磁盘) ============
class NodeR2 {
  constructor(private root: string) { fs.mkdirSync(root, { recursive: true }); }

  private fileOf(key: string): string {
    const clean = String(key || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/^\/+/, '');
    const rootAbs = path.resolve(this.root) + path.sep;
    const abs = path.resolve(rootAbs, clean);
    if (abs !== path.resolve(this.root) && !abs.startsWith(rootAbs)) throw new Error('非法的对象 key');
    return abs;
  }

  async put(key: string, value: ArrayBuffer | Uint8Array | string): Promise<{ key: string }> {
    const file = this.fileOf(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const data = typeof value === 'string' ? new TextEncoder().encode(value)
      : value instanceof ArrayBuffer ? new Uint8Array(value) : value;
    // 先写临时文件再改名,避免读到半截文件
    const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2);
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
    return { key };
  }

  async get(key: string): Promise<object | null> {
    const file = this.fileOf(key);
    if (!fs.existsSync(file)) return null;
    const buf = fs.readFileSync(file);
    const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    const blob = new Blob([copy]);
    return {
      key, size: copy.byteLength, etag: '', httpEtag: '', uploaded: new Date(), httpMetadata: {}, customMetadata: {},
      body: blob.stream(), bodyLength: copy.byteLength,
      arrayBuffer: async () => copy,
      text: async () => new TextDecoder().decode(copy),
      blob: async () => blob,
    };
  }

  async head(key: string): Promise<object | null> {
    const file = this.fileOf(key);
    if (!fs.existsSync(file)) return null;
    const st = fs.statSync(file);
    return { key, size: st.size, etag: '', httpEtag: '', uploaded: new Date(st.mtimeMs), httpMetadata: {}, customMetadata: {} };
  }

  async delete(key: string): Promise<void> {
    try { fs.unlinkSync(this.fileOf(key)); } catch { /* 不存在即视为已删除 */ }
  }
}

// ============ 静态资源(对齐 Workers Static Assets 的行为) ============
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8', '.map': 'application/json', '.md': 'text/markdown; charset=utf-8',
};

class NodeAssets {
  private rootAbs: string;
  constructor(private dir: string) { this.rootAbs = path.resolve(dir) + path.sep; }

  private file(rel: string): string | null {
    const abs = path.resolve(this.rootAbs, rel);
    if (!abs.startsWith(this.rootAbs)) return null;
    try { return fs.statSync(abs).isFile() ? abs : null; } catch { return null; }
  }

  private serve(abs: string): Response {
    const ext = path.extname(abs).toLowerCase();
    const data = fs.readFileSync(abs);
    return new Response(data, {
      status: 200,
      headers: { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': String(data.byteLength) },
    });
  }

  async fetch(input: Request | string | URL): Promise<Response> {
    let pathname: string;
    if (typeof input === 'string') pathname = new URL(input, 'http://localhost').pathname;
    else if (input instanceof URL) pathname = input.pathname;
    else pathname = new URL(input.url, 'http://localhost').pathname;

    let decoded: string;
    try { decoded = decodeURIComponent(pathname); } catch { return new Response('Not Found', { status: 404 }); }
    // 逐段过滤掉空段与 . / ..,杜绝目录穿越
    const segments = decoded.split('/').filter(seg => seg && seg !== '.' && seg !== '..');
    const rel = segments.join('/');
    if (decoded.indexOf('\u0000') >= 0) return new Response('Not Found', { status: 404 });

    const candidates: string[] = [];
    if (!rel || decoded.endsWith('/')) {
      candidates.push(rel ? path.join(rel, 'index.html') : 'index.html');
    } else if (path.extname(rel)) {
      candidates.push(rel);
    } else {
      // 无扩展名: 优先同名 .html(与 Workers Assets 的 html_handling 一致),否则目录首页
      candidates.push(rel + '.html', path.join(rel, 'index.html'));
    }
    for (const c of candidates) {
      const abs = this.file(c);
      if (abs) return this.serve(abs);
    }
    return new Response('Not Found', { status: 404 });
  }
}

// ============ 组装 Env ============
export interface OpenedEnv { env: Env; dbFile: string; fresh: boolean }

export function createEnv(cfg: ServerConfig): OpenedEnv {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const dbFile = path.join(cfg.dataDir, DB_FILENAME);
  const fresh = !fs.existsSync(dbFile);
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  // 全新数据库: 先铺基础表;之后由 ensureSchema() 做增量迁移(与 D1 部署走同一条迁移代码)
  let hasUsers = false;
  try { hasUsers = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get(); } catch { hasUsers = false; }
  if (!hasUsers) db.exec(schemaSql);

  const env = {
    DB: new NodeD1(db) as unknown as D1Database,
    KV: new NodeKV(db) as unknown as KVNamespace,
    EMAIL_RAW: new NodeR2(path.join(cfg.dataDir, 'raw')) as unknown as R2Bucket,
    ASSETS: new NodeAssets(cfg.staticDir) as unknown as Fetcher,
    JWT_SECRET: cfg.jwtSecret,
    ENCRYPT_KEY: cfg.encryptKey,
    BASE_URL: cfg.baseUrl,
    ADMIN_USERNAME: cfg.adminUsername,
    ADMIN_PASSWORD: cfg.adminPassword,
    ...(cfg.ingestSecret ? { INGEST_SECRET: cfg.ingestSecret } : {}),
  } as Env;

  // 热更新变量: 每次读取都取管理员后台的最新值,业务代码无需改动。
  // 后台尚未配置时退回 .env 的值(首次启动的种子)。
  const live: Array<[string, () => string, string]> = [
    ['UNIFIED_FORWARD_ADDRESS', () => peekAppConfig(env).mail.forward_address, cfg.seed.forward_address],
    ['RECV_DOMAIN', () => peekAppConfig(env).mail.recv_domain, cfg.seed.recv_domain],
    ['CATCHALL_ACCOUNT_ID', () => peekAppConfig(env).mail.catchall_account_id, cfg.seed.catchall_account_id],
  ];
  for (const [name, read, fallback] of live) {
    Object.defineProperty(env, name, {
      enumerable: true, configurable: true,
      get: () => { const v = read().trim(); return v || fallback; },
    });
  }
  return { env, dbFile, fresh };
}
