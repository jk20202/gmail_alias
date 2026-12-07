// HTTP 适配: Node 的 IncomingMessage → Fetch Request → worker.fetch() → Response → ServerResponse
// 业务代码只认 Request / Response,所以这里只做双向转换,不掺任何业务逻辑。
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Env } from '../src/types';

export interface HttpOptions {
  port: number;
  host: string;
  maxBodyBytes: number;
}

interface WorkerLike {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk: Uint8Array) => {
      if (aborted) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        aborted = true;
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!aborted) resolve(concat(chunks, total)); });
    req.on('error', (e: Error) => { if (!aborted) reject(e); });
  });
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

export function startHttp(worker: WorkerLike, env: Env, opts: HttpOptions): Server {
  const server = createServer(async (req, res) => {
    const started = Date.now();
    const method = (req.method || 'GET').toUpperCase();
    let pathname = '/';
    try {
      let body: Uint8Array | null = null;
      if (method !== 'GET' && method !== 'HEAD') {
        try { body = await readBody(req, opts.maxBodyBytes); }
        catch (e) {
          if ((e as Error).message === 'PAYLOAD_TOO_LARGE') {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 1, msg: '请求体过大', data: null }));
            return;
          }
          throw e;
        }
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) { for (const item of v) headers.append(k, item); }
        else headers.set(k, v);
      }
      const host = (req.headers.host as string | undefined) || 'localhost';
      const url = new URL(req.url || '/', `http://${host}`);
      pathname = url.pathname;

      const request = new Request(url, {
        method,
        headers,
        body: body && body.byteLength > 0 && method !== 'GET' && method !== 'HEAD' ? body : undefined,
      });

      const ctx = {
        waitUntil(p: Promise<unknown>) {
          p.catch(e => console.error('[waitUntil]', e));
        },
        passThroughOnException() { /* 单进程部署无直通通道 */ },
      } as unknown as ExecutionContext;

      const response = await worker.fetch(request, env, ctx);
      const outHeaders: Record<string, string> = {};
      response.headers.forEach((v, k) => { outHeaders[k] = v; });
      res.writeHead(response.status, outHeaders);
      const stream = response.body as unknown as AsyncIterable<Uint8Array> | null;
      if (stream && method !== 'HEAD') {
        for await (const chunk of stream) res.write(chunk);
      }
      res.end();
    } catch (e) {
      console.error(`[http] ${method} ${pathname} 未捕获异常:`, e);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      }
      res.end(JSON.stringify({ code: 1, msg: '服务器内部错误', data: null }));
    } finally {
      const ms = Date.now() - started;
      if (ms > 3000) console.warn(`[http] 慢请求 ${method} ${pathname} ${ms}ms`);
    }
  });
  // 反慢速攻击: 请求头 90s、整体请求 120s。
  // keepAliveTimeout 必须大于 nginx 的 keepalive_timeout(30s),否则两端同时回收连接,
  // 浏览器复用刚被关闭的连接就会抛 "Failed to fetch"(请求根本到不了后端)。
  server.headersTimeout = 90_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 75_000;
  server.listen(opts.port, opts.host, () => {
    console.log(`[http] listening on http://${opts.host}:${opts.port}`);
  });
  return server;
}
