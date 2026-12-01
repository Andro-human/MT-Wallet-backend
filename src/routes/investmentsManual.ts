import { Router, type Request, type Response } from "express";
import type { ZodError } from "zod";
import { requireApiKey } from "./apiKeyAuth.js";
import { supabase } from "../services/supabase.js";
import {
  AccountBody,
  BalanceBody,
  BalanceDeleteBody,
  FdBody,
  FdCloseBody,
  MANUAL_SOURCE,
  closeFd,
  deleteBalance,
  deleteManualAsset,
  reopenFd,
  saveAccount,
  saveBalance,
  saveFd,
  type ManualResult,
  type ManualStore,
} from "../services/investments/manualEntries.js";

export const supabaseManualStore: ManualStore = {
  findAsset: async (assetId) => {
    const { data, error } = await supabase
      .from("assets")
      .select("user_id, asset_class, identity_key, terms")
      .eq("id", assetId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return data;
  },
  upsertAsset: async (row) => {
    const { error } = await supabase.from("assets").upsert(row, { onConflict: "id" });
    if (error) throw new Error(error.message);
  },
  upsertTxn: async (row) => {
    const { error } = await supabase.from("asset_transactions").upsert(
      { ...row, account_ref: "", currency: "INR", amount_inr: row.amount, source_kind: MANUAL_SOURCE },
      { onConflict: "user_id,source_key" },
    );
    if (error) throw new Error(error.message);
  },
  deleteTxn: async (userId, sourceKey) => {
    const { data, error } = await supabase
      .from("asset_transactions")
      .delete()
      .eq("user_id", userId)
      .eq("source_key", sourceKey)
      .select("id");
    if (error) throw new Error(error.message);
    return (data ?? []).length > 0;
  },
  upsertObservation: async (row) => {
    const { error } = await supabase.from("asset_unit_observations").upsert(
      { ...row, account_ref: "", units: null, source_kind: MANUAL_SOURCE, created_at: new Date().toISOString() },
      { onConflict: "user_id,asset_id,account_ref,as_of,source_kind" },
    );
    if (error) throw new Error(error.message);
  },
  deleteObservation: async (userId, assetId, asOf) => {
    const { data, error } = await supabase
      .from("asset_unit_observations")
      .delete()
      .eq("user_id", userId)
      .eq("asset_id", assetId)
      .eq("as_of", asOf)
      .eq("source_kind", MANUAL_SOURCE)
      .select("id");
    if (error) throw new Error(error.message);
    return (data ?? []).length > 0;
  },
  deleteAsset: async (userId, assetId) => {
    const { error } = await supabase.from("assets").delete().eq("id", assetId).eq("user_id", userId);
    if (error) throw new Error(error.message);
  },
};

const invalid = (err: ZodError): ManualResult => ({
  status: 400,
  body: {
    success: false,
    code: "invalid_request",
    error: err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
  },
});

/** Amounts typed here are the owner's own figures, so failures log a fixed line only. */
function handle(action: string, work: (userId: string, req: Request) => Promise<ManualResult>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const user = await requireApiKey(req, res);
      if (!user) return;
      const result = await work(user.id, req);
      res.status(result.status).json(result.body);
    } catch {
      console.error(`[investments] manual ${action} failed`);
      if (!res.headersSent) res.status(500).json({ success: false, code: "server_error", error: "Could not save that." });
    }
  };
}

export function manualRouter(store: ManualStore = supabaseManualStore): Router {
  const router = Router();

  router.put(
    "/fd",
    handle("fd save", async (userId, req) => {
      const body = FdBody.safeParse(req.body);
      return body.success ? saveFd(userId, body.data, store) : invalid(body.error);
    }),
  );

  router.post(
    "/fd/:asset_id/close",
    handle("fd close", async (userId, req) => {
      const body = FdCloseBody.safeParse(req.body);
      const id = BalanceDeleteBody.shape.asset_id.safeParse(req.params.asset_id);
      if (!id.success) return invalid(id.error);
      return body.success ? closeFd(userId, id.data, body.data, store) : invalid(body.error);
    }),
  );

  router.delete(
    "/fd/:asset_id/close",
    handle("fd reopen", async (userId, req) => {
      const id = BalanceDeleteBody.shape.asset_id.safeParse(req.params.asset_id);
      return id.success ? reopenFd(userId, id.data, store) : invalid(id.error);
    }),
  );

  router.put(
    "/account",
    handle("account save", async (userId, req) => {
      const body = AccountBody.safeParse(req.body);
      return body.success ? saveAccount(userId, body.data, store) : invalid(body.error);
    }),
  );

  router.put(
    "/balance",
    handle("balance save", async (userId, req) => {
      const body = BalanceBody.safeParse(req.body);
      return body.success ? saveBalance(userId, body.data, store) : invalid(body.error);
    }),
  );

  router.delete(
    "/balance/:asset_id/:as_of",
    handle("balance delete", async (userId, req) => {
      const body = BalanceDeleteBody.safeParse(req.params);
      return body.success ? deleteBalance(userId, body.data, store) : invalid(body.error);
    }),
  );

  router.delete(
    "/assets/:asset_id",
    handle("asset delete", async (userId, req) => {
      const id = BalanceDeleteBody.shape.asset_id.safeParse(req.params.asset_id);
      return id.success ? deleteManualAsset(userId, id.data, store) : invalid(id.error);
    }),
  );

  return router;
}
