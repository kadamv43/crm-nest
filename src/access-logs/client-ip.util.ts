import { Request } from 'express';

// The caller's address. Behind a web server on the same machine, req.ip is
// taken from X-Forwarded-For (see "trust proxy" in main.ts).
export function clientIp(req: Request): string {
  const ip = req?.ip || req?.socket?.remoteAddress || '';
  return ip.replace(/^::ffff:/, ''); // IPv4 written in IPv6 form
}
