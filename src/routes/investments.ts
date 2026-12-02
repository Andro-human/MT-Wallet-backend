import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireApiKey } from "./apiKeyAuth.js";
import { parseCasPdf } from "../services/investments/casParse.js";
import { runStatementImport, type ImportDeps } from "../services/investments/importService.js";
import { commitCdslStatement, commitStatementImport, fetchExistingLedger } from "../services/investments/store.js";
import { env } from "../config/env.js";
import { refreshMutualFundNavs } from "../services/investments/navRefresh.js";
import { usdInrLookup } from "../services/investments/fx.js";
import { refreshAlphaPrices, refreshNsePrices } from "../services/investments/stockPrices.js";
import { refreshCryptoPrices } from "../services/investments/cryptoPrices.js";
import { refreshAllPricesNow } from "../services/investments/priceRefresh.js";
import { backfillAfterImport } from "../services/investments/priceBackfill.js";
import { fillCdslNavs } from "../services/investments/cdslNavs.js";
import { runFundPeersIfMissing } from "../services/investments/fundPeers.js";
import { runScheduledBenchmarks } from "../services/investments/benchmarks.js";
import {
  brokerMailOwnerId,
  importStatementWithPassword,
  runBrokerMailPickup,
  startBrokerMailPickup,
  type PickupStart,
} from "../services/investments/brokerMailRunner.js";
import { supabase } from "../services/supabase.js";
import { manualRouter } from "./investmentsManual.js";

const router = Router();

router.use("/manual", manualRouter());

const MAX_BASE64_CHARS = 4_500_000;
const ImportBody = z.object({
  file_base64: z.string().min(1).max(MAX_BASE64_CHARS),
  password: z.string().max(200).default(""),
});

const deps: ImportDeps = {
  parse: parseCasPdf,
  fetchExisting: fetchExistingLedger,
  commit: commitStatementImport,
  commitCdsl: commitCdslStatement,
  accountSecret: env.supabaseServiceRoleKey,
  fx: usdInrLookup(),
};

/**
 * Nothing derived from the uploaded statement may reach the logs, so this
 * handler never passes an error to next() and logs only a fixed line.
 */
function importHandler(commit: boolean) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const user = await requireApiKey(req, res);
      if (!user) return;

      const body = ImportBody.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ success: false, code: "invalid_request", error: "Send file_base64 and password." });
        return;
      }
      const bytes = new Uint8Array(Buffer.from(body.data.file_base64, "base64"));
      if (bytes.length === 0) {
        res.status(400).json({ success: false, code: "invalid_request", error: "The file is empty." });
        return;
      }

      const result = await runStatementImport(
        { userId: user.id, bytes, password: body.data.password, commit },
        deps,
      );
      res.status(result.status).json(result.body);

      if (commit && result.status === 200) {
        const report = (job: string) => (err: Error) => {
          console.error(`[investments] ${job} after import failed:`, err.message);
        };
        refreshMutualFundNavs().catch(report("NAV refresh"));
        refreshNsePrices().catch(report("NSE price refresh"));
        refreshAlphaPrices().catch(report("Alpha Vantage refresh"));
        refreshCryptoPrices(undefined, true).catch(report("CoinDCX price refresh"));
        backfillAfterImport(user.id).catch(report("price backfill"));
        fillCdslNavs().catch(report("CDSL NAV lookup"));
        runFundPeersIfMissing().catch(report("fund peers"));
        runScheduledBenchmarks(true).catch(report("benchmark refresh"));
      }
    } catch {
      console.error(`[investments] import ${commit ? "commit" : "preview"} failed`);
      if (!res.headersSent) {
        res.status(500).json({ success: false, code: "server_error", error: "The import could not be completed." });
      }
    }
  };
}

router.post("/import/preview", importHandler(false));
router.post("/import/commit", importHandler(true));

const IdentityBody = z.object({
  queue_id: z.string().uuid(),
  identity_key: z.string().regex(/^ticker:[A-Z]+:[A-Z0-9.]+$/),
});

/**
 * The owner names the US stock a broker email refers to, once per name.
 * Later emails with the same name resolve from this row on the next run.
 */
router.post("/broker-mail/identity", async (req: Request, res: Response): Promise<void> => {
  try {
    const user = await requireApiKey(req, res);
    if (!user) return;
    const body = IdentityBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ success: false, code: "invalid_request", error: "Send queue_id and identity_key." });
      return;
    }
    const { data: asset } = await supabase
      .from("assets")
      .select("id")
      .eq("user_id", user.id)
      .eq("identity_key", body.data.identity_key)
      .eq("asset_class", "us_stock")
      .maybeSingle();
    if (!asset) {
      res.status(400).json({ success: false, code: "unknown_asset", error: "That stock is not among your US holdings." });
      return;
    }
    const { data: row } = await supabase
      .from("broker_email_queue")
      .select("id, payload")
      .eq("id", body.data.queue_id)
      .eq("user_id", user.id)
      .eq("status", "waiting")
      .eq("code", "unknown_security")
      .maybeSingle();
    if (!row) {
      res.status(404).json({ success: false, code: "not_waiting", error: "That email is not waiting for a stock." });
      return;
    }
    const { data: changed, error } = await supabase
      .from("broker_email_queue")
      .update({
        status: "pending",
        code: null,
        payload: { ...row.payload, identity_key: body.data.identity_key },
        updated_at: new Date().toISOString(),
      })
      .eq("id", row.id)
      .eq("status", "waiting")
      .eq("code", "unknown_security")
      .select("id");
    if (error) throw new Error(error.message);
    if (!changed || changed.length === 0) {
      res.status(409).json({ success: false, code: "not_waiting", error: "That email changed while you were choosing. Reload and try again." });
      return;
    }
    res.json({ success: true });
    runBrokerMailPickup().catch(() => console.error("[investments] broker mail run after pick failed"));
  } catch {
    console.error("[investments] broker mail identity failed");
    if (!res.headersSent) res.status(500).json({ success: false, code: "server_error", error: "Could not save that." });
  }
});

export interface BrokerMailActionDeps {
  ownerId: () => Promise<string | null>;
  start: () => Promise<PickupStart>;
  /** Sets one failed email of this user back to pending; false when no such failed email exists. */
  requeueFailed: (userId: string, queueId: string) => Promise<boolean>;
}

type ActionResult = { status: number; body: Record<string, unknown> };

const STARTED: Record<PickupStart["status"], ActionResult> = {
  started: { status: 202, body: { success: true, started: true } },
  busy: { status: 409, body: { success: false, code: "busy", error: "A check is already running. It will finish within a few minutes." } },
  not_set_up: { status: 503, body: { success: false, code: "not_set_up", error: "This backend does not read broker emails: Gmail is not connected, or scheduled jobs are off here." } },
};

const NOT_OWNER: ActionResult = {
  status: 403,
  body: { success: false, code: "not_owner", error: "Broker emails are read from another account's Gmail." },
};

export async function runBrokerMailNow(userId: string, deps: BrokerMailActionDeps): Promise<ActionResult> {
  if ((await deps.ownerId()) !== userId) return NOT_OWNER;
  return STARTED[(await deps.start()).status];
}

export async function retryBrokerMail(userId: string, queueId: string, deps: BrokerMailActionDeps): Promise<ActionResult> {
  if ((await deps.ownerId()) !== userId) return NOT_OWNER;
  if (!(await deps.requeueFailed(userId, queueId))) {
    return { status: 404, body: { success: false, code: "not_failed", error: "That email is not marked failed. Reload and try again." } };
  }
  const started = await deps.start();
  return { status: 202, body: { success: true, started: started.status === "started" } };
}

const brokerMailDeps: BrokerMailActionDeps = {
  ownerId: brokerMailOwnerId,
  start: startBrokerMailPickup,
  requeueFailed: async (userId, queueId) => {
    const { data, error } = await supabase
      .from("broker_email_queue")
      .update({ status: "pending", code: null, claimed_at: null, first_attempt_at: null, updated_at: new Date().toISOString() })
      .eq("id", queueId)
      .eq("user_id", userId)
      .eq("status", "failed")
      .select("id");
    if (error) throw new Error(error.message);
    return (data ?? []).length > 0;
  },
};

/** Checks Gmail now instead of waiting for the 6-hourly run. */
router.post("/broker-mail/run", async (req: Request, res: Response): Promise<void> => {
  try {
    const user = await requireApiKey(req, res);
    if (!user) return;
    const result = await runBrokerMailNow(user.id, brokerMailDeps);
    res.status(result.status).json(result.body);
  } catch {
    console.error("[investments] broker mail run request failed");
    if (!res.headersSent) res.status(500).json({ success: false, code: "server_error", error: "Could not start a check." });
  }
});

/** Fetches prices now; answers once every source has finished or failed. */
router.post("/prices/refresh", async (req: Request, res: Response): Promise<void> => {
  try {
    const user = await requireApiKey(req, res);
    if (!user) return;
    const { failed } = await refreshAllPricesNow();
    res.json({ success: true, failed });
  } catch {
    console.error("[investments] price refresh request failed");
    if (!res.headersSent) res.status(500).json({ success: false, code: "server_error", error: "Could not refresh prices." });
  }
});

const RetryBody = z.object({ queue_id: z.string().uuid() });

/** Retries one failed broker email, then checks Gmail. A run already in progress picks it up. */
router.post("/broker-mail/retry", async (req: Request, res: Response): Promise<void> => {
  try {
    const user = await requireApiKey(req, res);
    if (!user) return;
    const body = RetryBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ success: false, code: "invalid_request", error: "Send queue_id." });
      return;
    }
    const result = await retryBrokerMail(user.id, body.data.queue_id, brokerMailDeps);
    res.status(result.status).json(result.body);
  } catch {
    console.error("[investments] broker mail retry failed");
    if (!res.headersSent) res.status(500).json({ success: false, code: "server_error", error: "Could not retry that email." });
  }
});

const StatementPasswordBody = z.object({ queue_id: z.string().uuid(), password: z.string().min(1).max(64) });

/** Imports one emailed statement that the PAN did not open, with the password the owner typed for it. Never stored. */
router.post("/broker-mail/statement-password", async (req: Request, res: Response): Promise<void> => {
  try {
    const user = await requireApiKey(req, res);
    if (!user) return;
    const body = StatementPasswordBody.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ success: false, code: "invalid_request", error: "Send queue_id and password." });
      return;
    }
    if ((await brokerMailOwnerId()) !== user.id) {
      res.status(NOT_OWNER.status).json(NOT_OWNER.body);
      return;
    }
    const result = await importStatementWithPassword(user.id, body.data.queue_id, body.data.password);
    if (!result) {
      res.status(404).json({ success: false, code: "not_waiting", error: "That statement is not waiting for a password. Reload and try again." });
      return;
    }
    if (result.code === "statement_password") {
      res.status(400).json({ success: false, code: "bad_password", error: "That password did not open the statement." });
      return;
    }
    res.json({ success: true, status: result.status, code: result.code });
  } catch {
    console.error("[investments] statement password import failed");
    if (!res.headersSent) res.status(500).json({ success: false, code: "server_error", error: "Could not import that statement." });
  }
});

export default router;
