import { Router, type IRouter, type RequestHandler } from "express";
import { GetEmailSettingsResponse, SaveEmailSettingsBody, SendEmailTestBody, SendEmailTestResponse } from "@workspace/api-zod";
import { emailService } from "../lib/email-service";
import { EmailInputError, EmailBusyError, EmailCooldownError } from "../lib/email-settings";
import { recordAudit } from "../lib/audit";

export function createEmailRouter(service = emailService, audit = recordAudit): IRouter {
  const router: IRouter = Router();
  const admin: RequestHandler = (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!req.session?.user) { res.status(401).json({ error: "Not authenticated" }); return; }
    if (req.session.user.userType !== "admin") { res.status(403).json({ error: "Administrator access required." }); return; }
    if (req.method !== "GET" && req.get("origin") && req.get("origin") !== `${req.protocol}://${req.get("host")}`) {
      res.status(403).json({ error: "Email changes require a same-origin request." }); return;
    }
    next();
  };
  const fail = (error: unknown, res: Parameters<RequestHandler>[1]) => {
    const status = error instanceof EmailInputError ? 400 : error instanceof EmailBusyError ? 409 : error instanceof EmailCooldownError ? 429 : 503;
    res.status(status).json({ error: status === 503 ? "Email operation could not be confirmed. Check private storage and delivery status before retrying." : (error as Error).message });
  };
  router.use("/settings/email", admin);
  router.get("/settings/email", async (_req, res): Promise<void> => {
    try { res.json(GetEmailSettingsResponse.parse(await service.status())); } catch (error) { fail(error, res); }
  });
  router.put("/settings/email", async (req, res): Promise<void> => {
    const input = SaveEmailSettingsBody.safeParse(req.body);
    if (!input.success) { res.status(400).json({ error: "Provide valid bounded SMTP settings and at most 20 recipients." }); return; }
    const localTunnel = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") &&
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.ip ?? "") &&
      ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname);
    if (input.data.password && !req.secure && !localTunnel) {
      res.status(400).json({ error: "SMTP passwords must be saved over HTTPS or a localhost SSH tunnel, not public HTTP." }); return;
    }
    try {
      res.json(GetEmailSettingsResponse.parse(await service.save(input.data)));
      void audit(req, "email.settings-saved", "SMTP settings saved. No test email was sent.");
    } catch (error) { fail(error, res); }
  });
  router.post("/settings/email/test", async (req, res): Promise<void> => {
    const input = SendEmailTestBody.safeParse(req.body);
    if (!input.success) { res.status(400).json({ error: "A recipient, reviewed revision and explicit test-send confirmation are required." }); return; }
    try {
      const result = await service.test(input.data.recipient, input.data.revision);
      res.json(SendEmailTestResponse.parse(result));
      void audit(req, "email.test", `SMTP test attempt ended with ${result.state} status.`);
    } catch (error) { fail(error, res); }
  });
  return router;
}
export default createEmailRouter();
