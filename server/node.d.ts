// Node 侧最小类型声明。
//
// 为什么不直接装 @types/node: 它与 @cloudflare/workers-types 都声明全局 Request/Response/fetch,
// 同一个编译单元里一起启用会大面积类型冲突。src/ 继续沿用 Workers 类型(与 cloudflarev2 分支
// 保持同源),server/ 只用到下面这几个 Node 模块,在这里按「实际用到的最小面」声明即可。
// 真正的构建走 esbuild(不做类型检查),所以这里只为 `npm run typecheck` 服务。

declare const process: {
  env: Record<string, string | undefined>;
  argv: string[];
  platform: string;
  version: string;
  pid: number;
  cwd(): string;
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  exit(code?: number): never;
};

declare module 'node:http' {
  export interface IncomingMessage {
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
    on(event: 'end', listener: () => void): unknown;
    on(event: 'error', listener: (err: Error) => void): unknown;
  }
  export interface ServerResponse {
    writeHead(status: number, headers: Record<string, string | string[]>): ServerResponse;
    write(chunk: Uint8Array | string): boolean;
    end(data?: Uint8Array | string): void;
    headersSent: boolean;
  }
  export interface Server {
    listen(port: number, host: string, onListening?: () => void): Server;
    close(cb?: (err?: Error) => void): void;
    requestTimeout: number;
    headersTimeout: number;
    keepAliveTimeout: number;
  }
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server;
}

declare module 'node:fs' {
  export function mkdirSync(path: string, options: { recursive: true }): string | undefined;
  export function existsSync(path: string): boolean;
  export function statSync(path: string): { isFile(): boolean; isDirectory(): boolean; size: number; mtimeMs: number };
  export function readFileSync(path: string): Uint8Array;
  export function writeFileSync(path: string, data: Uint8Array | string): void;
  export function unlinkSync(path: string): void;
  export function renameSync(from: string, to: string): void;
}

declare module 'node:path' {
  export const sep: string;
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
  export function extname(p: string): string;
  export function normalize(p: string): string;
  export function dirname(p: string): string;
}

declare module 'node:sqlite' {
  export interface StatementSync {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  }
  export class DatabaseSync {
    constructor(path: string);
    prepare(sql: string): StatementSync;
    exec(sql: string): void;
    close(): void;
  }
}

declare module '*.sql' {
  const sql: string;
  export default sql;
}

declare module 'node:dns/promises' {
  export function lookup(hostname: string, options: { all: true; verbatim: true }): Promise<Array<{ address: string; family: number }>>;
  export class Resolver {
    setServers(servers: string[]): void;
    resolveMx(hostname: string): Promise<Array<{ exchange: string; priority: number }>>;
  }
}

declare module 'node:os' {
  export function networkInterfaces(): Record<string, Array<{ address: string }> | undefined>;
}

// Buffer 的「值」由 workers-types 声明为 any;这里补上类型,供 server/smtp.ts 使用
type Buffer = Uint8Array & {
  subarray(start: number, end?: number): Buffer;
  indexOf(byte: number, offset?: number): number;
  toString(enc?: string): string;
};

declare module 'node:net' {
  export class Socket {
    remoteAddress?: string;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    removeListener(event: string, listener: (...args: any[]) => void): this;
    removeAllListeners(event?: string): this;
    write(data: Uint8Array | string, cb?: () => void): boolean;
    end(data?: Uint8Array | string): void;
    destroy(): void;
    setNoDelay(flag: boolean): this;
  }
  export interface Server {
    listen(port: number, host: string): void;
    close(cb?: (err?: Error) => void): void;
    on(event: string, listener: (...args: any[]) => void): this;
  }
  export function createServer(handler: (socket: Socket) => void): Server;
  export function connect(options: { host: string; port: number }): Socket;
}

declare module 'node:tls' {
  export interface SecureContext {}
  export interface TLSSocketOptions { isServer: boolean; secureContext: SecureContext }
  export interface TLSConnectOptions { host: string; port: number; servername?: string }
  // Node 真实类名是 TLSSocket(TLS-S-ocket),不是 TLSocket
  export class TLSSocket {
    constructor(socket: import('node:net').Socket, options: TLSSocketOptions);
    remoteAddress?: string;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    removeListener(event: string, listener: (...args: any[]) => void): this;
    removeAllListeners(event: string): this;
    write(data: Uint8Array | string, cb?: () => void): boolean;
    end(data?: Uint8Array | string): void;
    destroy(): void;
    setNoDelay(flag: boolean): this;
  }
  export function createSecureContext(options: { cert: Uint8Array; key: Uint8Array }): SecureContext;
  export function connect(options: TLSConnectOptions): TLSSocket;
}
