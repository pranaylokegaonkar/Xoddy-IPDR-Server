import express, { type Express, type ErrorRequestHandler } from "express";
import cors from "cors";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import pinoHttp from "pino-http";
import { pool } from "@workspace/db";
import router from "./routes";
import { logger } from "./lib/logger";
import { bearerSessionBridge } from "./lib/session";

const app: Express = express();

// Behind nginx/Replit's proxy; needed for correct client IPs and secure cookies.
app.set("trust proxy", 1);

const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "SESSION_SECRET must be set in production. Refusing to start with an insecure fallback secret.",
    );
  }
  logger.warn(
    "SESSION_SECRET is not set — using an insecure development fallback. Set SESSION_SECRET in production.",
  );
}

const PgSession = connectPgSimple(session);

// Inside the Replit preview the app is embedded in a cross-site iframe served
// over HTTPS, so the session cookie must be SameSite=None + Secure to be
// stored at all. On a plain-HTTP self-hosted deployment (accessed as a
// top-level page) we keep SameSite=Lax + insecure so the cookie works without
// TLS. `SESSION_COOKIE_SECURE=true` can force the secure variant if you put the
// self-hosted server behind HTTPS later.
const onReplit = !!process.env.REPLIT_DEV_DOMAIN || !!process.env.REPLIT_DOMAINS;
const secureCookie =
  process.env.SESSION_COOKIE_SECURE === "true" ? true : onReplit;

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Allow the session id to arrive via Authorization: Bearer (see session.ts).
// Must run before the session middleware so the injected cookie is parsed.
app.use(bearerSessionBridge);

app.use(
  session({
    name: "xoddy.sid",
    store: new PgSession({
      pool,
      tableName: "user_sessions",
      createTableIfMissing: false,
    }),
    secret: sessionSecret ?? "xoddy-dev-insecure-secret",
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: secureCookie ? "none" : "lax",
      // Self-hosted installs can switch to HTTPS without restarting the API.
      // Trust only the configured local proxy; Nginx must overwrite forwarding headers.
      secure: secureCookie ? true : "auto",
      maxAge: 1000 * 60 * 60 * 8,
    },
  }),
);

app.use("/api", router);

// Body-parser failures can contain snippets of the original JSON. Do not log
// or echo them for private-key uploads, including malformed/oversized requests.
const sslBodyErrors: ErrorRequestHandler = (error, req, res, next) => {
  if (!req.path.startsWith("/api/settings/ssl-domain") && !req.path.startsWith("/api/settings/email")) { next(error); return; }
  const tooLarge = (error as { type?: string }).type === "entity.too.large";
  res.status(tooLarge ? 413 : 400).json({
    error: tooLarge ? "Settings upload exceeds the request size limit." : "Invalid settings request.",
  });
};
app.use(sslBodyErrors);

export default app;
