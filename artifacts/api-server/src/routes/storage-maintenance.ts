import { Router, type IRouter } from "express";
import { ReclaimEmptyFlowStorageBody, ReclaimEmptyFlowStorageResponse } from "@workspace/api-zod";
import { FlowStorageConflict, reclaimFlowStorage } from "../lib/reclaim-flow-storage";
import { recordAudit } from "../lib/audit";

const router: IRouter = Router();
router.post("/dashboard/storage/reclaim", async (req, res): Promise<void> => {
  res.setHeader("Cache-Control", "no-store");
  // Keep the check here too: this endpoint must never depend only on UI gating.
  if (!req.session?.user) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }
  if (req.session.user.userType !== "admin") {
    res.status(403).json({ error: "Only administrators may reclaim database storage." });
    return;
  }
  const body = ReclaimEmptyFlowStorageBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Explicit empty-table cleanup confirmation is required." });
    return;
  }
  try {
    const result = await reclaimFlowStorage();
    res.json(ReclaimEmptyFlowStorageResponse.parse(result));
    void recordAudit(req, "flow.storage-reclaim", `Reclaimed empty flow-table storage: ${result.beforeBytes} -> ${result.afterBytes} bytes. Identity and archives preserved.`);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (error instanceof FlowStorageConflict) {
      res.status(409).json({ error: error.message });
    } else if (code === "55P03" || code === "57014") {
      res.status(409).json({ error: "The flow table is busy or the cleanup deadline expired. No successful cleanup was confirmed. Check storage before retrying." });
    } else {
      req.log.error({ err: error }, "Empty flow storage cleanup not confirmed");
      res.status(503).json({ error: "Cleanup could not be confirmed. Refresh storage before trying again; do not repeatedly retry." });
    }
  }
});
export default router;
