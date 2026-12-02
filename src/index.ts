// ── Bootstrap ──────────────────────────────────────────────────────────────────
// In ESM, static `import` declarations are hoisted and execute BEFORE any other
// code in the module — even code that appears above them. This means if any
// imported module throws (e.g. env.ts on a missing env var), our process.on
// handlers and console.log calls would never run.
//
// To guarantee error handlers are registered FIRST, we use dynamic import().
// This file has ZERO static imports so nothing can throw before we're ready.

process.on("uncaughtException", (err) => {
  console.error("UNCAUGHT EXCEPTION — process will exit:");
  console.error(err);
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  console.error("UNHANDLED REJECTION — process will exit:");
  console.error(reason);
  process.exit(1);
});

console.log("[startup] Process starting, registering crash handlers...");
console.log(`[startup] Node ${process.version}, platform: ${process.platform}, arch: ${process.arch}`);
console.log(`[startup] PORT env = ${process.env.PORT ?? "(not set)"}`);

async function main() {
  console.log("[startup] Loading modules...");

  const [
    { default: express },
    { default: cors },
    { env },
    { default: smsRoutes },
    { default: importRoutes },
    { default: syncRunsRoutes },
    { default: enrichmentRoutes },
    { default: reviewRoutes },
    { default: subscriptionRoutes },
    { default: mcpRoutes },
    { default: chatMcpRoutes },
    gmailService,
    supabaseService,
    subscriptionSync,
    { default: investmentRoutes },
    investmentNavs,
    stockPrices,
    brokerMail,
    cryptoPrices,
    fundPeers,
    benchmarks,
    cdslNavs,
  ] = await Promise.all([
    import("express"),
    import("cors"),
    import("./config/env.js"),
    import("./routes/sms.js"),
    import("./routes/import.js"),
    import("./routes/sync-runs.js"),
    import("./routes/enrichment.js"),
    import("./routes/review.js"),
    import("./routes/subscriptions.js"),
    import("./routes/mcp.js"),
    import("./routes/chatMcp.js"),
    import("./services/gmail.js"),
    import("./services/supabase.js"),
    import("./services/subscriptionSync.js"),
    import("./routes/investments.js"),
    import("./services/investments/navRefresh.js"),
    import("./services/investments/stockPrices.js"),
    import("./services/investments/brokerMailRunner.js"),
    import("./services/investments/cryptoPrices.js"),
    import("./services/investments/fundPeers.js"),
    import("./services/investments/benchmarks.js"),
    import("./services/investments/cdslNavs.js"),
  ]);

  console.log("[startup] All modules loaded successfully.");

  const app = express();

  // Middleware
  app.use(cors());
  app.use(express.json({ limit: "5mb" }));

  // Request logging in development
  if (env.isDev) {
    app.use((req, _res, next) => {
      console.log(`${req.method} ${req.path}`);
      next();
    });
  }

  // Routes
  app.use("/api/sms", smsRoutes);
  app.use("/api/import", importRoutes);
  app.use("/api/sync-runs", syncRunsRoutes);
  app.use("/api/enrichment", enrichmentRoutes);
  app.use("/api/review", reviewRoutes);
  app.use("/api/subscriptions", subscriptionRoutes);
  app.use("/api/investments", investmentRoutes);
  // Before /mcp/:token, which would otherwise take "chat" as a token.
  app.use("/mcp/chat/:token", chatMcpRoutes);
  app.use("/mcp/chat", chatMcpRoutes);
  app.use("/mcp/:token", mcpRoutes);

  // Root health check
  app.get("/", (_req, res) => {
    res.json({
      name: "MTWallet Backend",
      version: "1.0.0",
      status: "running",
      port: env.port,
    });
  });

  // 404 handler
  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  // Error handler
  app.use(((err: Error, _req: import("express").Request, res: import("express").Response, _next: import("express").NextFunction) => {
    console.error("Unhandled error:", err);
    res.status(500).json({
      error: "Internal server error",
      message: env.isDev ? err.message : undefined,
    });
  }) as import("express").ErrorRequestHandler);

 
  const server = app.listen(env.port, () => {
    console.log(`[startup] Server listening on http://localhost:${env.port}`);
    console.log(`[startup] Environment: ${env.nodeEnv}`);
  });

  server.on("error", (err) => {
    console.error("Server failed to start:", err);
    process.exit(1);
  });

  if (!env.cdslAccountSecret) {
    console.error("[startup] CDSL_ACCOUNT_SECRET is not set: CDSL statements, uploaded or mailed, will be refused.");
  }

  // Everything below writes to the production database and Gmail state, and
  // needs production-only secrets such as GROWW_PDF_PASSWORD. A dev server
  // that runs it races Azure for the same work and fails what it claims.
  if (!env.runScheduledJobs) {
    console.log("[startup] Scheduled jobs are off (development). Set RUN_SCHEDULED_JOBS=true to run them here.");
    return;
  }

  // ── Gmail Pub/Sub watch lifecycle ──────────────────────────────────────────
  // Lease lasts max 7 days. Renew every 24h on a setInterval (cheap, idempotent).
  // First call on startup establishes the cursor if not already set; subsequent
  // calls just refresh the expiration.
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;

  async function ensureGmailWatch() {
    if (!gmailService.isGmailFullyAuthed()) {
      console.log("[Gmail] Watch skipped — Gmail not fully configured (missing client/secret/refresh_token)");
      return;
    }
    if (!env.gmailTargetUserApiKey) {
      console.log("[Gmail] Watch skipped — GMAIL_TARGET_USER_API_KEY not set");
      return;
    }
    try {
      const user = await supabaseService.getUserByApiKey(env.gmailTargetUserApiKey);
      if (!user) {
        console.error("[Gmail] Watch failed — no user matches GMAIL_TARGET_USER_API_KEY");
        return;
      }
      const result = await gmailService.startOrRenewWatch(user.id);
      console.log(
        `[Gmail] Watch active — historyId=${result.historyId} expiresAt=${result.expiresAt.toISOString()}`
      );
    } catch (err) {
      // Don't crash the server on Gmail failures — log and continue. Common
      // causes: refresh token revoked, label missing, topic IAM not set.
      console.error("[Gmail] startOrRenewWatch failed:", (err as Error).message);
    }
  }

  // Kick off the first watch shortly after startup (don't block server listen).
  setTimeout(() => { void ensureGmailWatch(); }, 2000);
  // Renew every 24h thereafter. Setting unref so it doesn't keep the process alive in tests.
  setInterval(() => { void ensureGmailWatch(); }, ONE_DAY_MS).unref();

  // ── Nightly subscription reconcile ────────────────────────────────────────
  // 04:00 IST, after the Claude routine's 03:00 enrichment submission, so a
  // service_identity written tonight gets linked tonight. Checking every 15 min
  // (instead of a single daily timer) survives restarts and clock drift; the
  // reconcile is idempotent, so a duplicate trigger links nothing.
  const RECONCILE_HOUR_IST = 4;
  let lastReconcileDay = "";
  setInterval(() => {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const day = ist.toISOString().slice(0, 10);
    if (ist.getUTCHours() !== RECONCILE_HOUR_IST || lastReconcileDay === day) return;
    lastReconcileDay = day;
    subscriptionSync
      .reconcileSubscriptions()
      .then((r) => {
        if (r.linked > 0) console.log(`[subscriptions] reconcile linked ${r.linked} txn(s) across ${r.users} user(s)`);
      })
      .catch((err: Error) => {
        console.error("[subscriptions] nightly reconcile failed:", err.message);
      });
  }, 15 * 60 * 1000).unref();

  // ── Mutual fund NAV refresh ───────────────────────────────────────────────
  // The job decides from the database whether a fetch is due, so ticking often
  // is cheap and a restart or outage needs no special handling here.
  const refreshNavs = () => {
    investmentNavs.refreshMutualFundNavs().catch((err: Error) => {
      console.error("[investments] NAV refresh failed:", err.message);
    });
    stockPrices.refreshNsePrices().catch((err: Error) => {
      console.error("[investments] NSE price refresh failed:", err.message);
    });
    stockPrices.refreshUsdInr().catch((err: Error) => {
      console.error("[investments] USD/INR refresh failed:", err.message);
    });
    stockPrices.refreshAlphaPrices().catch((err: Error) => {
      console.error("[investments] Alpha Vantage refresh failed:", err.message);
    });
    cryptoPrices.refreshCryptoPrices().catch((err: Error) => {
      console.error("[investments] CoinDCX price refresh failed:", err.message);
    });
    brokerMail.runScheduledBrokerMailPickup().catch((err: Error) => {
      console.error("[investments] broker mail pickup failed:", err.message);
    });
    fundPeers.runScheduledFundPeers().catch((err: Error) => {
      console.error("[investments] fund peers failed:", err.message);
    });
    benchmarks.runScheduledBenchmarks().catch((err: Error) => {
      console.error("[investments] benchmark refresh failed:", err.message);
    });
    cdslNavs.fillCdslNavs().catch((err: Error) => {
      console.error("[investments] CDSL NAV lookup failed:", err.message);
    });
  };
  setTimeout(refreshNavs, 10_000).unref();
  setInterval(refreshNavs, 15 * 60 * 1000).unref();
}

main().catch((err) => {
  console.error("FATAL: Failed during app initialization:");
  console.error(err);
  process.exit(1);
});
