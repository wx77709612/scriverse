import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createRuntime } from "../../src/app.js";
import { parsePhoneAccess } from "../../src/phone-access.js";

const phoneAccess = parsePhoneAccess(JSON.stringify({
  port: 13220, origin: "https://test.tailnet.ts.net:8444", login: "author@example.invalid",
  username: "Xenia"
}))!;

const trustedHeaders = {
  host: "test.tailnet.ts.net:8444",
  "x-forwarded-host": "test.tailnet.ts.net:8444",
  "x-forwarded-proto": "https",
  "x-forwarded-for": "100.100.100.100",
  "tailscale-user-login": phoneAccess.login
};

describe("叙界手机独立入口", () => {
  let runtime: ReturnType<typeof createRuntime>;

  afterEach(async () => { await runtime?.close(); });

  function send(path: string, port: number, headers: Record<string, string> = {}, body?: object) {
    return new Promise<{ status: number; cookies: unknown; json: Record<string, unknown> }>((resolve, reject) => {
      const output: Buffer[] = [];
      const socket = new Duplex({
        read() {},
        write(chunk: Buffer, _encoding, next) { output.push(chunk); next(); }
      }) as Socket;
      Object.defineProperties(socket, { localPort: { value: port }, remoteAddress: { value: "127.0.0.1" } });
      const request = new IncomingMessage(socket);
      request.url = path;
      request.method = body ? "POST" : "GET";
      request.httpVersion = "1.1";
      request.httpVersionMajor = 1;
      request.httpVersionMinor = 1;
      request.headers = { host: `127.0.0.1:${port}`, ...headers };
      if (body) {
        const content = JSON.stringify(body);
        request.headers["content-type"] = "application/json";
        request.headers["content-length"] = String(Buffer.byteLength(content));
        request.push(Buffer.from(content));
      }
      request.push(null);
      const response = new ServerResponse(request);
      response.assignSocket(socket);
      response.once("error", reject);
      response.once("finish", () => {
        try {
          const raw = Buffer.concat(output).toString("utf8");
          const json = JSON.parse(raw.slice(raw.indexOf("\r\n\r\n") + 4)) as Record<string, unknown>;
          resolve({ status: response.statusCode, cookies: response.getHeader("set-cookie"), json });
        } catch (error) { reject(error); }
        finally { socket.destroy(); }
      });
      runtime.app(request, response);
    });
  }

  it("允许同一 Tailscale 账号的不同设备，并对写入校验 CSRF", async () => {
    runtime = createRuntime({
      databasePath: ":memory:", masterSecret: "phone-integration-secret-at-least-32-characters",
      disableUserAuth: true, devAuthBypass: true, security: { registrationMode: "open" }, phoneAccess
    });
    const xenia = runtime.auth.register({ username: "Xenia", password: "PhoneTest123!" }).session.user;
    const desktop = await send("/api/auth/session", 13210);
    expect(desktop.json.data).toMatchObject({ user: { userId: xenia.userId, username: "Xenia" }, csrfToken: null, registrationOpen: true });

    for (const headers of [{}, { ...trustedHeaders, "x-forwarded-for": "192.168.1.10" },
      { ...trustedHeaders, "x-forwarded-for": "100.100.100.100, 100.100.100.101" },
      { ...trustedHeaders, "tailscale-user-login": "other@example.invalid" }]) {
      const denied = await send("/api/auth/session", phoneAccess.port, headers);
      expect(denied.status).toBe(403);
      expect(denied.cookies).toBeUndefined();
    }

    expect((await send("/api/works", phoneAccess.port, trustedHeaders)).status).toBe(401);
    expect((await send("/api/auth/register", phoneAccess.port, trustedHeaders, {})).status).toBe(403);
    expect((await send("/api/auth/session", phoneAccess.port, { ...trustedHeaders, "sec-fetch-site": "cross-site" })).status).toBe(403);

    const phone = await send("/api/auth/session", phoneAccess.port, trustedHeaders);
    const session = phone.json.data as { csrfToken: string };
    expect(phone.json.data).toMatchObject({ user: { userId: xenia.userId, username: "Xenia" }, registrationOpen: false });
    for (const address of ["100.100.100.101", "fd7a:115c:a1e0::2"]) {
      const device = await send("/api/auth/session", phoneAccess.port, { ...trustedHeaders, "x-forwarded-for": address });
      expect(device.status).toBe(200);
      expect(device.json.data).toMatchObject({ user: { userId: xenia.userId }, registrationOpen: false });
      expect(device.cookies).toBeDefined();
    }
    const setCookie = Array.isArray(phone.cookies) ? phone.cookies[0] : phone.cookies;
    if (typeof setCookie !== "string") throw new Error("The phone session did not set a cookie");
    expect(setCookie).toMatch(/HttpOnly; Secure; SameSite=Lax/u);
    const authenticated = { ...trustedHeaders, cookie: setCookie.split(";", 1).join("") };
    expect((await send("/api/works", phoneAccess.port, authenticated, { title: "隔离验收" })).status).toBe(403);
    const withCsrf = { ...authenticated, "x-csrf-token": session.csrfToken };
    expect((await send("/api/works", phoneAccess.port, { ...withCsrf, origin: "https://test.invalid" }, { title: "隔离验收" })).status).toBe(403);
    expect((await send("/api/works", phoneAccess.port, { ...withCsrf, origin: phoneAccess.origin }, { title: "隔离验收" })).status).toBe(201);
  });

  it("保留显式旧配置中的设备限制", async () => {
    const legacy = parsePhoneAccess(JSON.stringify({ ...phoneAccess, addresses: ["100.100.100.100"] }));
    runtime = createRuntime({ databasePath: ":memory:", masterSecret: "phone-integration-secret-at-least-32-characters", phoneAccess: legacy });
    runtime.auth.register({ username: "Xenia", password: "PhoneTest123!" });
    expect((await send("/api/auth/session", phoneAccess.port, trustedHeaders)).status).toBe(200);
    const unlisted = await send("/api/auth/session", phoneAccess.port, { ...trustedHeaders, "x-forwarded-for": "100.100.100.101" });
    expect(unlisted.status).toBe(403);
    expect(unlisted.cookies).toBeUndefined();
  });
});
