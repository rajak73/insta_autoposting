import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { AppError } from './errors.js';

/**
 * Hosts Meta serves Instagram/DM media from. Downloads from anywhere else are refused
 * (SSRF protection); add more with EXTRA_ALLOWED_MEDIA_HOSTS.
 */
export const DEFAULT_MEDIA_HOST_SUFFIXES = ['cdninstagram.com', 'fbcdn.net', 'fbsbx.com'];

// Separate lists: Node's BlockList matches IPv4 addresses against IPv4-mapped IPv6 rules,
// so mixing families in one list would block every IPv4 address.
const v4Blocked = new net.BlockList();
const v6Blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  v4Blocked.addSubnet(addr, prefix, 'ipv4');
}
for (const [addr, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  v6Blocked.addSubnet(addr, prefix, 'ipv6');
}

export function isPrivateAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return v4Blocked.check(ip, 'ipv4');
  if (family === 6) {
    // IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:xxxx:yyyy) is judged by its IPv4 address.
    const dotted = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (dotted) return v4Blocked.check(dotted[1]!, 'ipv4');
    const hex = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
    if (hex) {
      const hi = parseInt(hex[1]!, 16);
      const lo = parseInt(hex[2]!, 16);
      return v4Blocked.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
    }
    return v6Blocked.check(ip, 'ipv6');
  }
  return true; // not an IP at all → treat as unsafe
}

export function hostMatches(hostname: string, suffixes: readonly string[]): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return suffixes.some((s) => h === s || h.endsWith(`.${s}`));
}

export type HostResolver = (hostname: string) => Promise<string[]>;

export const systemResolver: HostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((r) => r.address);

/**
 * Validate a URL before the application fetches it:
 * https only, no credentials, default port, hostname on the allowlist, not an IP
 * literal, and every resolved address public.
 */
export async function assertSafeFetchUrl(
  raw: string,
  allowedHostSuffixes: readonly string[],
  resolver: HostResolver = systemResolver,
): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AppError('UNSAFE_URL', 'URL is not valid');
  }
  if (u.protocol !== 'https:') throw new AppError('UNSAFE_URL', 'Only https URLs are allowed');
  if (u.username || u.password)
    throw new AppError('UNSAFE_URL', 'URLs with credentials are not allowed');
  if (u.port && u.port !== '443')
    throw new AppError('UNSAFE_URL', 'Non-standard ports are not allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) throw new AppError('UNSAFE_URL', 'IP-literal hosts are not allowed');
  if (!hostMatches(host, allowedHostSuffixes)) {
    throw new AppError('HOST_NOT_ALLOWED', `Host ${host} is not an allowed media host`);
  }
  let addresses: string[];
  try {
    addresses = await resolver(host);
  } catch {
    throw new AppError('DNS_FAILED', `Could not resolve ${host}`, { retryable: true });
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new AppError('UNSAFE_URL', `Host ${host} resolves to a non-public address`);
  }
  return u;
}
