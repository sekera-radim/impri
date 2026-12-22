import type { FastifyRequest } from 'fastify';

/** What the edge in front of us says. Fly overwrites fly-client-ip; anywhere else a client can send it. */
function edgeAddress(request: FastifyRequest): string | undefined {
  const header = process.env.FLY_APP_NAME ? 'fly-client-ip' : 'cf-connecting-ip';
  return (request.headers[header] as string | undefined) || undefined;
}

/** The caller's address, as well as it can be known. */
export function clientIp(request: FastifyRequest): string {
  return edgeAddress(request) ?? request.ip ?? 'unknown';
}

/**
 * The caller's network when an edge vouches for the address, otherwise null. Behind somebody's own
 * proxy request.ip is the proxy for everybody, and a limit on it would let a stranger lock them all out.
 */
export function vouchedNetwork(request: FastifyRequest): string | null {
  const address = edgeAddress(request);
  return address ? networkOf(address) : null;
}

/** What one customer can hold: an IPv4 address, or an IPv6 /48 (providers and free tunnels hand those out whole). */
export function networkOf(ip: string): string {
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head = '', tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 3).map(g => parseInt(g, 16).toString(16)).join(':');
}
