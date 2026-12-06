// 出站 URL 安全校验(Webhook 回调地址)。
//
// 为什么在 v3 必须重做: 同样的代码跑在 Cloudflare Workers 上时,fetch 根本到不了
// 用户的内网;但跑在云服务器上以后,「让服务器替我请求任意地址」就是真实的 SSRF:
//   - http://127.1/  http://2130706433/  http://[::1]/  http://[::ffff:127.0.0.1]/
//     这些老实现(只看字符串前缀)全都放行;
//   - 云厂商元数据服务(169.254.169.254 / metadata.tencentyun.com 等)可被用来拿服务器凭据;
//   - 一个解析到内网 IP 的公网域名同样能绕过字符串检查。
//
// 分两层:
//   1) 语法层(同步): 协议、端口、主机名形态、字面 IP 的网段
//   2) 解析层(异步,由运行时注入): 域名实际解析出的每个 IP 都必须是公网地址
// 创建订阅时与每次推送前都会各检查一次。
import type { Env } from './types';

type Resolver = (hostname: string) => Promise<string[]>;
let resolver: Resolver | null = null;

// 运行时(server/index.ts)注入 Node 的 DNS 解析;未注入时只做语法层(如本地离线测试)
export function setDnsResolver(r: Resolver | null): void { resolver = r; }

function parseIPv4(s: string): number[] | null {
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some(n => n > 255)) return null;
  return parts;
}

function ipv4ToInt(p: number[]): number {
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function inCidr(ip: number, base: string, bits: number): boolean {
  const b = ipv4ToInt(parseIPv4(base) as number[]);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((ip & mask) >>> 0) === ((b & mask) >>> 0);
}

// IPv6 → 展开成 8 组 16 位数;失败返回 null
function parseIPv6(s: string): number[] | null {
  let str = s.toLowerCase();
  if (str.startsWith('[') && str.endsWith(']')) str = str.slice(1, -1);
  // 内嵌 IPv4(如 ::ffff:127.0.0.1)
  const v4tail = str.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4tail) {
    const p4 = parseIPv4(v4tail[2]);
    if (!p4) return null;
    str = v4tail[1] + ((p4[0] << 8) | p4[1]).toString(16) + ':' + ((p4[2] << 8) | p4[3]).toString(16);
  }
  const halves = str.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...head, ...Array(Math.max(0, missing)).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map(g => parseInt(g, 16));
}

export function isNonPublicIp(ip: string): boolean {
  const p4 = parseIPv4(ip);
  if (p4) {
    const n = ipv4ToInt(p4);
    return inCidr(n, '0.0.0.0', 8)        // 本网络
      || inCidr(n, '10.0.0.0', 8)         // 私有
      || inCidr(n, '100.64.0.0', 10)      // 运营商级 NAT
      || inCidr(n, '127.0.0.0', 8)        // 回环
      || inCidr(n, '169.254.0.0', 16)     // 链路本地 / 云元数据
      || inCidr(n, '172.16.0.0', 12)      // 私有
      || inCidr(n, '192.0.0.0', 24)       // IETF 协议分配
      || inCidr(n, '192.168.0.0', 16)     // 私有
      || inCidr(n, '198.18.0.0', 15)      // 基准测试
      || inCidr(n, '224.0.0.0', 4)        // 组播
      || inCidr(n, '240.0.0.0', 4);       // 保留(含 255.255.255.255)
  }
  const p6 = parseIPv6(ip);
  if (!p6) return true;                   // 解析不了的一律当作不安全
  const isAllZero = p6.every(g => g === 0);
  const isLoopback = isAllZero === false && p6.slice(0, 7).every(g => g === 0) && p6[7] === 1;
  if (isAllZero || isLoopback) return true;
  const g0 = p6[0], g1 = p6[1];
  if ((g0 & 0xfe00) === 0xfc00) return true;                       // fc00::/7 唯一本地
  if ((g0 & 0xffc0) === 0xfe80) return true;                       // fe80::/10 链路本地
  if ((g0 & 0xff00) === 0xff00) return true;                       // ff00::/8 组播
  // IPv4 映射(::ffff:a.b.c.d) / NAT64(64:ff9b::/96): 看内嵌的 IPv4
  if (p6.slice(0, 5).every(g => g === 0) && p6[5] === 0xffff) {
    return isNonPublicIp([p6[6] >> 8, p6[6] & 0xff, p6[7] >> 8, p6[7] & 0xff].join('.'));
  }
  if (g0 === 0x64 && g1 === 0xff9b && p6.slice(2, 6).every(g => g === 0)) {
    return isNonPublicIp([p6[6] >> 8, p6[6] & 0xff, p6[7] >> 8, p6[7] & 0xff].join('.'));
  }
  // 6to4(2002::/16)与 Teredo(2001::/32)可以把流量隧道回内网,直接拒绝
  if (g0 === 0x2002) return true;
  if (g0 === 0x2001 && p6[1] === 0) return true;                   // Teredo(2001::/32)
  return false;
}

// 「这台机器自己」的地址: 回环 + 服务器对外地址 + 本机网卡 IP(由运行时注入)
let selfAddresses = new Set<string>();
export function setSelfAddresses(addrs: string[]): void { selfAddresses = new Set(addrs.map(a => a.toLowerCase())); }

// 语法层检查: 返回 null 表示通过,否则返回拒绝原因
export function checkUrlSyntax(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'URL 格式无效'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'URL 必须以 http(s):// 开头';
  if (u.username || u.password) return 'URL 不允许携带用户名密码';
  const host = u.hostname.toLowerCase();
  if (!host) return 'URL 缺少主机名';
  const bare = host.replace(/^\[|\]$/g, '');
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.localhost.')) return '不允许的回调地址';
  if (/^\d+$/.test(bare)) return '不允许的回调地址';                   // http://2130706433/
  const port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
  if (!(port === 80 || port === 443) && port < 1024) return '不允许的回调端口';
  if (parseIPv4(bare) || bare.indexOf(':') >= 0) {
    if (isNonPublicIp(bare)) return '不允许的回调地址';
  }
  if (selfAddresses.has(bare)) return '不允许的回调地址';
  return null;
}

// 完整检查(语法 + DNS 解析)。解析失败视为不安全。
export async function checkOutboundUrl(raw: string): Promise<string | null> {
  const syntax = checkUrlSyntax(raw);
  if (syntax) return syntax;
  const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (parseIPv4(host) || host.indexOf(':') >= 0) return null;        // 字面 IP 已在语法层判完
  if (!resolver) return null;                                          // 无解析器(离线): 只做语法层
  let addrs: string[];
  try { addrs = await resolver(host); } catch { return '回调域名无法解析'; }
  if (!addrs.length) return '回调域名无法解析';
  for (const a of addrs) {
    if (isNonPublicIp(a) || selfAddresses.has(a.toLowerCase())) return '不允许的回调地址';
  }
  return null;
}

// 供离线测试: 当前是否注入了 DNS 解析器
export function hasDnsResolver(): boolean { return resolver !== null; }
export type { Env };
