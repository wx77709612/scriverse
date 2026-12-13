import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { z } from "zod";

function isTailnetIp(address: string): boolean {
  if (isIP(address) === 4) {
    const [first, second = -1] = address.split(".").map(Number);
    return first === 100 && second >= 64 && second <= 127;
  }
  return isIP(address) === 6 && /^fd7a:115c:a1e0:/iu.test(address);
}

const phoneAccessSchema = z.object({
  port: z.number().int().min(1024).max(65535),
  origin: z.string().max(270).regex(/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net(?::[0-9]{1,5})?$/u),
  login: z.string().min(1).max(254).regex(/^[\x21-\x2b\x2d-\x7e]+$/u),
  addresses: z.array(z.string().max(45).refine(isTailnetIp)).min(1).max(4).optional(),
  username: z.string().trim().min(1).max(80)
}).strict();

export type PhoneAccess = z.infer<typeof phoneAccessSchema>;

export function parsePhoneAccess(raw: string | undefined): PhoneAccess | undefined {
  if (!raw) return undefined;
  try {
    const config = phoneAccessSchema.parse(JSON.parse(raw));
    if (new URL(config.origin).origin === config.origin) return config;
  } catch {
    // 启动日志不包含设备地址或登录名。
  }
  throw new Error("Invalid Scriverse phone access configuration");
}

export function isTrustedPhoneRequest(request: IncomingMessage, config: PhoneAccess): boolean {
  const login = request.headers["tailscale-user-login"];
  const address = request.headers["x-forwarded-for"];
  return request.socket.localPort === config.port
    && request.socket.remoteAddress === "127.0.0.1"
    && request.headers["x-forwarded-proto"] === "https"
    && request.headers["x-forwarded-host"] === new URL(config.origin).host
    && typeof login === "string" && login === config.login
    && typeof address === "string" && isTailnetIp(address)
    && (config.addresses === undefined || config.addresses.includes(address));
}
