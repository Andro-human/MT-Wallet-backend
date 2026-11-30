import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireApiKey } from "./apiKeyAuth.js";
import { parseCasPdf } from "../services/investments/casParse.js";
import { runStatementImport, type ImportDeps } from "../services/investments/importService.js";
import { commitStatementImport, fetchExistingLedger } from "../services/investments/store.js";
import { refreshMutualFundNavs } from "../services/investments/navRefresh.js";

const router = Router();

const MAX_BASE64_CHARS = 4_500_000;
const ImportBody = z.object({
  file_base64: z.string().min(1).max(MAX_BASE64_CHARS),
  password: z.string().max(200).default(""),
});

const deps: ImportDeps = {
  parse: parseCasPdf,
  fetchExisting: fetchExistingLedger,
  commit: commitStatementImport,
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
        refreshMutualFundNavs().catch((err: Error) => {
          console.error("[investments] NAV refresh after import failed:", err.message);
        });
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

export default router;
