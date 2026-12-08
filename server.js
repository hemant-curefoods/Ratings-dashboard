// ============================================================
// KitchenPulse Backend — Node.js + Express
// Deploy this on AWS.app (free tier)
// ============================================================

import "dotenv/config";
import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import toggleRoutes from "./server/toggle/toggle.routes.js";
import webhookRoutes from "./server/toggle/webhookReceiver.js";
import timingRoutes from "./server/timing/timing.routes.js";
import reviewsRouter from "./server/reviews/reviews.routes.js";
import { ReviewPoller } from "./server/reviews/poller.js";
import automationRoutes from "./server/ratings/automation.routes.js";
import insightsRoutes from "./server/ratings/insights.routes.js";
import authRoutes, { authMiddleware } from "./server/auth/auth.routes.js";
import opsRoutes, { warmUpOpsCache } from "./server/ops_matrix/ops.routes.js";
import healthRoutes from "./server/health.routes.js";
import { handleFilterRequest } from "./server/ratings/filters.js";
import { pool } from "./server/ratings/db.js";
import { startWorkers } from "./server/toggle/workers.js";

// LOCAL_SAFE_MODE=1 (npm run start:local) — for running the site on a laptop
// against the live database / UrbanPiper accounts without touching anything live:
// no background workers or pollers start, and every request that could change
// something is refused. Only reads (GET), logging in, and the read-only Ops
// Matrix data query get through.
const LOCAL_SAFE_MODE = process.env.LOCAL_SAFE_MODE === "1";
const SAFE_MODE_ALLOWED_WRITES = new Set(["/api/auth/login", "/api/ops-matrix/data"]);

// Fail loudly at boot if a required secret is missing — better than silently running
// with an undefined credential (or, before this, a hardcoded one sitting in git history).
const REQUIRED_ENV_VARS = [
  "JWT_SECRET",
  "UP_USERNAME_OVENFRESH", "UP_APIKEY_OVENFRESH", "UP_BIZ_ID_OVENFRESH",
  "UP_USERNAME_EATFIT", "UP_APIKEY_EATFIT", "UP_BIZ_ID_EATFIT",
  "UP_USERNAME_CAKEZONE_6", "UP_APIKEY_CAKEZONE_6",
  "UP_USERNAME_CAKEZONE", "UP_APIKEY_CAKEZONE", "UP_USERNAME_CAKEZONE_2", "UP_APIKEY_CAKEZONE_2",
  "UP_USERNAME_OLIO", "UP_APIKEY_OLIO",
  "UP_USERNAME_KK", "UP_APIKEY_KK",
  "WEBHOOK_SHARED_SECRET",
];
const missingEnvVars = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
if (missingEnvVars.length > 0) {
  if (LOCAL_SAFE_MODE && process.env.JWT_SECRET) {
    // Nothing that uses these credentials can run in safe mode (no workers, no writes).
    console.warn(`[STARTUP] LOCAL_SAFE_MODE: ignoring missing ${missingEnvVars.join(", ")}`);
  } else {
    console.error(`[STARTUP] Missing required environment variable(s): ${missingEnvVars.join(", ")}`);
    process.exit(1);
  }
}

const app = express();
// exposedHeaders: custom response headers aren't readable by browser JS on a
// cross-origin request unless explicitly listed — X-Session-Invalid (used by
// handleApiError in src/api.js to tell "your session is dead" apart from the
// many other legitimate 403s in this app) would silently never be visible to
// fetch() in local dev (a genuine cross-origin request) without this, even
// though it works by accident in production (Vercel proxies /api same-origin).
app.use(cors({ exposedHeaders: ["X-Session-Invalid"] }));
app.use(express.json());
app.use((req, res, next) => {
  console.log(`[HTTP] ${req.method} ${req.url} - Body:`, JSON.stringify(req.body));
  next();
});

// LOCAL_ALLOW_TIMING_WRITES=1 lets the Timing tab's own writes (store-hour changes on
// Swiggy/Zomato, its store list) through safe mode for testing them from a laptop —
// those ARE live changes; everything else stays blocked.
const LOCAL_ALLOW_TIMING_WRITES = process.env.LOCAL_ALLOW_TIMING_WRITES === "1";

if (LOCAL_SAFE_MODE) {
  app.use((req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method) || SAFE_MODE_ALLOWED_WRITES.has(req.path)) return next();
    // Ratings insights are POSTs only to carry the filter body — they just read.
    if (/^\/api\/insights\/\d+$/.test(req.path)) return next();
    if (LOCAL_ALLOW_TIMING_WRITES && /^\/api\/timing\/(changes|stores)(\/|$)/.test(req.path)) return next();
    console.warn(`[SAFE MODE] Blocked ${req.method} ${req.path}`);
    // 409, not 401/403 — the SPA treats those as "your session died" and logs out.
    res.status(409).json({ success: false, error: "Local safe mode: changes are disabled on this server." });
  });
}

// ─── HEALTH CHECK ─────────────────────────────────────────────
app.get("/health", (req, res) => {
  res.json({ status: "Backend is running" });
});

// ─── DB TEST ENDPOINT ─────────────────────────────────────────
app.get("/test-db", async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM order_reviews LIMIT 1');
    res.json({ success: true, data: result.rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── MOUNT MODULAR ROUTES ─────────────────────────────────────
// Open route for login
app.use("/api/auth", authRoutes);

// Open route for UrbanPiper's store_action webhook callback — it can't carry our JWT,
// so it authenticates via a shared-secret header instead (see webhookReceiver.js).
app.use("/api", webhookRoutes);

// Strictly secure all other API routes
app.use("/api", authMiddleware);

app.use("/api", toggleRoutes);
app.use("/api", timingRoutes);
app.use("/api/reviews", reviewsRouter);
app.use("/api/automation", automationRoutes);
app.use("/api/insights", insightsRoutes);
app.use("/api/ops-matrix", opsRoutes);
// No role check beyond authMiddleware — deliberately visible to every
// logged-in employee (Settings → Health Check), not just admins, so anyone
// can notice and flag a stuck task even if the "right" person forgets.
app.use("/api/health", healthRoutes);

// New route for fetching filter dropdown options
app.get("/api/filters", handleFilterRequest);

// ─── SERVE FRONTEND (Vite build) ─────────────────────────
const __dirname = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(__dirname, "dist")));
app.get("/{*path}", (req, res) => {
  res.sendFile(path.join(__dirname, "dist", "index.html"));
});

// ─── START SERVER ─────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`KitchenPulse backend running on port ${PORT}`);
  console.log(`Health: http://localhost:${PORT}/health`);

  if (LOCAL_SAFE_MODE) {
    console.log("[SAFE MODE] Background workers and pollers NOT started; changes are blocked.");
    // Read-only Metabase queries — prepares the Ops Matrix default view and filter lists.
    setTimeout(() => warmUpOpsCache(), 5000);
    return;
  }

  // Start automated cron jobs (Hourly Recheck and Watchdog)
  startWorkers();
  
  // Start Google Reviews Auto-Reply Poller
  ReviewPoller.startCron();
});
