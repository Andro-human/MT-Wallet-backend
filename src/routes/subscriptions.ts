import { Router, type Request, type Response } from "express";
import { requireApiKey } from "./apiKeyAuth.js";
import {
  buildDiscoveryPayload,
  storeProposals,
  ProposalSubmissionSchema,
} from "../services/subscriptionDiscovery.js";

const router = Router();

const authenticate = (req: Request, res: Response) => requireApiKey(req, res, { allowQueryKey: true });

const windowParam = (v: unknown) =>
  typeof v === "string" && /^\d+$/.test(v) ? Number(v) : 24;

router.get("/discovery-payload", async (req: Request, res: Response) => {
  const user = await authenticate(req, res);
  if (!user) return;
  try {
    const payload = await buildDiscoveryPayload(user.id, windowParam(req.query.window));
    res.json({ success: true, payload });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

router.post("/proposals", async (req: Request, res: Response) => {
  const user = await authenticate(req, res);
  if (!user) return;

  const parsed = ProposalSubmissionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, error: "Invalid submission", details: parsed.error.errors });
    return;
  }

  try {
    const result = await storeProposals(user.id, parsed.data);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

export default router;
