import { join } from "node:path";
import { createServer } from "node:http";
import { installServerShutdownHandlers, startLocalServer } from "./server-runtime.js";
import { logger, resolveLogLevel } from "./logger.js";
import { APP_VERSION } from "./version.js";
import { parsePhoneAccess } from "./phone-access.js";

const port = Number(process.env.PORT ?? 13210);
const host = process.env.HOST ?? "127.0.0.1";
const dataDirectory = process.env.DATA_DIR ?? join(process.cwd(), ".data");
const phoneAccess = parsePhoneAccess(process.env.SCRIVERSE_PHONE_ACCESS);
if (phoneAccess?.port === port) throw new Error("The phone listener must use a separate loopback port");
process.on("uncaughtExceptionMonitor", (error, origin) => {
  logger.error("process.uncaught_exception", { origin, error });
});
const running = await startLocalServer({
  port,
  host,
  dataDirectory,
  databasePath: process.env.DATABASE_PATH ?? join(dataDirectory, "novel.db"),
  env: process.env,
  ...(phoneAccess ? { phoneAccess } : {})
});

const phoneListener = phoneAccess ? createServer(running.runtime.app) : null;
if (phoneAccess && phoneListener) {
  phoneListener.on("error", (error) => logger.error("server.phone_listener_failed", { error }));
  phoneListener.listen(phoneAccess.port, "127.0.0.1");
}

logger.info("server.listening", {
  version: APP_VERSION,
  url: running.url,
  host: running.host,
  port: running.port,
  logLevel: resolveLogLevel(process.env),
  userAuthenticationEnabled: true,
  deploymentGatewayEnabled: Boolean(running.security.auth)
});
installServerShutdownHandlers({
  ...running,
  close: async () => {
    if (phoneListener?.listening) {
      await new Promise<void>((resolve) => {
        phoneListener.close(() => resolve());
        phoneListener.closeAllConnections();
      });
    }
    await running.close();
  }
});
