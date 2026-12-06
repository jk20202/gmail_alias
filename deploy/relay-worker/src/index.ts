// relay-worker —— 留在 Cloudflare 的「收信中继」
//
// 为什么还需要它:
//   SaaS 版本跑在云服务器(Node),但 jkf.kdns.fr 这类域名仍托管在 Cloudflare 账号里,
//   邮件只能由 CF Email Routing 收下。Email Routing 只能把邮件交给同账号的 Worker,
//   所以这里放一个**只做转发**的极小 Worker: 收到邮件 → 原始 MIME 以 HTTP POST 投递到
//   云服务器的 /api/ingest/email(HMAC-SHA256 签名 + 时间戳),其余逻辑一概不做。
//
//   客户自有域名(不托管在 CF)以后走服务器自建 SMTP,同样投到 /api/ingest/email。
//
// 配置(wrangler.toml / dashboard):
//   [vars]  INGEST_URL   = https://你的域名/api/ingest/email
//   secret  INGEST_SECRET = 与服务器 .env 里的 INGEST_SECRET 完全一致
//
// 部署: cd deploy/relay-worker && npx wrangler deploy
// 然后在 CF 后台 Email Routing → Routing rules → Catch-all / 指定规则 → Send to Worker → mail-relay
//
// 故障策略: 投递失败抛异常 → CF 会把邮件退回发件人(bounce),不会静默丢信;
//          若不希望 bounce、想留档重试,可改成写入 KV 后由 cron 重投(见 README)。

export interface Env {
  INGEST_URL: string;
  INGEST_SECRET: string;
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacHex(secret: string, data: ArrayBuffer): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', key, data));
}

export default {
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (!env.INGEST_URL || !env.INGEST_SECRET) {
      // 没配中继目标时直接拒收,CF 会退信,避免「看似收下了其实丢了」
      message.setReject('relay worker is not configured');
      return;
    }
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await hmacHex(env.INGEST_SECRET, raw.buffer.slice(0) as ArrayBuffer);

    const res = await fetch(env.INGEST_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Ingest-Signature': sig,
        'X-Ingest-Timestamp': ts,
        'X-Envelope-To': message.to || '',
        'X-Envelope-From': message.from || '',
      },
      body: raw,
    });
    // 服务器明确拒收(签名/尺寸/解析) → 退信;5xx/网络异常 → 抛出让 CF 重试或退信
    if (res.status >= 200 && res.status < 300) return;
    if (res.status === 413) { message.setReject('message too large for ingest server'); return; }
    const text = await res.text().catch(() => '');
    throw new Error(`ingest failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  },

  // 健康检查(浏览器/监控可访问),不暴露任何密钥
  async fetch(_req: Request, env: Env): Promise<Response> {
    return Response.json({ ok: true, configured: !!(env.INGEST_URL && env.INGEST_SECRET) });
  },
};
