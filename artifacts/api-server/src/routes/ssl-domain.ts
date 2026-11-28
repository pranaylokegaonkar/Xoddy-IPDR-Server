import { Router, type IRouter, type RequestHandler } from "express";
import {
  GetSslDomainSettingsResponse, SaveSslDomainSettingsBody,
  ApplySslDomainSettingsBody, DisableSslDomainSettingsBody,
} from "@workspace/api-zod";
import { recordAudit } from "../lib/audit";
import { SslInputError } from "../lib/ssl-certificate";
import { sslSettings, SslConflict, SslApplyError } from "../lib/ssl-domain-settings";

export function createSslDomainRouter(service = sslSettings, audit = recordAudit): IRouter {
  const router: IRouter = Router();
  const admin: RequestHandler = (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!req.session?.user) { res.status(401).json({ error: "Not authenticated" }); return; }
    if (req.session.user.userType !== "admin") { res.status(403).json({ error: "Administrator access required." }); return; }
    // Cookie-authenticated cross-origin mutation must never activate redirects.
    const origin = req.get("origin");
    if (req.method !== "GET" && origin && origin !== `${req.protocol}://${req.get("host")}`) {
      res.status(403).json({ error: "SSL changes require a same-origin request." }); return;
    }
    next();
  };
  router.use("/settings/ssl-domain", admin);
  const failed = (error: unknown, res: Parameters<RequestHandler>[1]) => {
    if (error instanceof SslInputError) res.status(400).json({ error: error.message });
    else if (error instanceof SslConflict) res.status(409).json({ error: error.message });
    else if (error instanceof SslApplyError) res.status(503).json({ error: error.message });
    else res.status(503).json({ error: "SSL settings operation failed. Check local storage/helper status; do not assume a change was applied." });
  };
  router.get("/settings/ssl-domain", async (_req, res): Promise<void> => {
    try { res.json(GetSslDomainSettingsResponse.parse(await service.status())); }
    catch (error) { failed(error, res); }
  });
  router.put("/settings/ssl-domain", async (req, res): Promise<void> => {
    const parsed = SaveSslDomainSettingsBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: "Provide a valid hostname, certificate mode and bounded PEM files." }); return; }
    const localTunnel = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") &&
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.ip ?? "") &&
      ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname);
    if (parsed.data.privateKeyPem && !req.secure && !localTunnel) {
      res.status(400).json({ error: "Private keys must be uploaded over HTTPS or a localhost SSH tunnel, not a public HTTP connection." }); return;
    }
    try {
      const status = await service.save(parsed.data);
      res.json(GetSslDomainSettingsResponse.parse(status));
      void audit(req, "ssl.settings-saved", "SSL settings validated and saved without activation.");
    } catch (error) { failed(error, res); }
  });
  router.post("/settings/ssl-domain/apply", async (req, res): Promise<void> => {
    const parsed = ApplySslDomainSettingsBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: "Explicit confirmation and the reviewed settings revision are required." }); return; }
    try {
      const status = await service.apply(parsed.data.revision);
      res.json(GetSslDomainSettingsResponse.parse(status));
      void audit(req, "ssl.applied", "Managed HTTPS settings applied after confirmation.");
    } catch (error) { failed(error, res); }
  });
  router.post("/settings/ssl-domain/disable", async (req, res): Promise<void> => {
    if (!DisableSslDomainSettingsBody.safeParse(req.body).success) { res.status(400).json({ error: "Explicit confirmation is required." }); return; }
    try {
      res.json(GetSslDomainSettingsResponse.parse(await service.disable()));
      void audit(req, "ssl.disabled", "Managed HTTPS and redirects disabled after confirmation.");
    } catch (error) { failed(error, res); }
  });
  return router;
}
export default createSslDomainRouter();
