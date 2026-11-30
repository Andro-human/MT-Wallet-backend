import type { Request, Response } from "express";
import { getUserByApiKey } from "../services/supabase.js";

/**
 * Header only. A key in the query string ends up in request logs, which the
 * older routes accept for schedulers that cannot set headers.
 */
export async function requireApiKey(
  req: Request,
  res: Response,
  lookup: (apiKey: string) => Promise<{ id: string } | null> = getUserByApiKey,
): Promise<{ id: string } | null> {
  const raw = req.headers["x-api-key"];
  const apiKey = Array.isArray(raw) ? raw[0] : raw;
  if (!apiKey) {
    res.status(401).json({ success: false, error: "Missing x-api-key header" });
    return null;
  }
  const user = await lookup(apiKey);
  if (!user) {
    res.status(401).json({ success: false, error: "Invalid API key" });
    return null;
  }
  return { id: user.id };
}
