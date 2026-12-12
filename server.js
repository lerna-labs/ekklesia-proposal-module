import express from "express";
import { loadRoutes } from "./helper/loadRoutes.js";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import cors from "cors";
import { initializeConsole } from "./helper/consoleManager.js";
import { loadEnvironmentVariables } from "./helper/envLoader.js";
import {
  connectToDatabase,
  isDatabaseConnected,
  checkDatabaseConnectionMW,
  disconnectFromDatabase,
} from "./helper/dbManager.js";
import cookieParser from "cookie-parser";
import compression from "compression";
import { contentSecurityPolicyReportOnly } from "./helper/contentSecurityPolicy.js";
import { publicReadLimiter } from "./helper/rateLimiters.js";
import { setRoutesLoaded } from "./helper/healthTiers.js";
import { getSignInSettings } from "./helper/signInSettings.js";
import { warnUnloadableExcludeScripts } from "./validation/applyPublicFieldExclusion.js";
import { loadCosignerKeys, reportCosignerKeyUse } from "./deposit/cosigner.js";
import { checkLiveIntentIndex } from "./deposit/intents.js";
import { startSettlementSweep, stopSettlementSweep } from "./deposit/settlement.js";
import { instanceIdOf } from "./deposit/settings.js";

// Initialize console with timestamps
initializeConsole();

// Load environment variables
try {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  loadEnvironmentVariables(__dirname);
} catch (error) {
  console.warn(`Error loading environment variables: ${error.message}`);
  process.exit(1);
}

try {
  getSignInSettings();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

// Deposit co-signing keys are read once, from the files the configuration names.
loadCosignerKeys();
if (String(process.env.INSTANCE_ID ?? "").trim() !== "" && !instanceIdOf()) {
  console.error("INSTANCE_ID is not a UUID; deposits are refused until it is fixed");
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();

// Trust first proxy (e.g. nginx) so req.ip and rate-limit use X-Forwarded-For
app.set("trust proxy", 1);

app.use(compression());
app.use(contentSecurityPolicyReportOnly);

const PORT = process.env.SERVER_PORT || 3000;

// Middleware (1mb limit allows large proposal POST/PUT bodies; default is 100kb)
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
app.use(cookieParser()); // cookie parser
app.use(
  cors({
    origin: process.env.FRONTEND_URL || "http://localhost:5173",
    credentials: true, // Important for cookies
  }),
);
app.use("/api", checkDatabaseConnectionMW); // Check database connection for all API routes

// Start server
async function startServer() {
  try {
    // Try to connect to MongoDB but don't fail if connection isn't established
    await connectToDatabase();

    if (isDatabaseConnected()) {
      try {
        await warnUnloadableExcludeScripts();
      } catch (err) {
        console.error(
          "Failed to validate Vote.excludeScript paths at startup:",
          err?.message ?? err,
        );
      }
      const liveIntentIndex = await checkLiveIntentIndex();
      if (!liveIntentIndex.ok) {
        console.error(
          `Deposit intents: ${liveIntentIndex.reason}; the wallet deposit path stays off until __scripts/admin/ensure-deposit-intent-index.mjs has run`,
        );
      }
      try {
        await reportCosignerKeyUse();
      } catch (err) {
        console.error(`Deposit co-signing key use could not be read: ${err?.name ?? "Error"}`);
      }
    }
    startSettlementSweep({ isReady: isDatabaseConnected });

    // Public read rate limit (200/min per IP): apply only to GET /api/v0/votes, /proposals, /comments
    app.use("/api/v0", (req, res, next) => {
      if (req.method === "GET" && /^\/(votes|proposals|comments)(\/|$)/.test(req.path)) {
        return publicReadLimiter(req, res, next);
      }
      next();
    });

    // Load all routes from the routes directory (throws if any import fails)
    await loadRoutes(join(__dirname, "routes"), app);
    setRoutesLoaded(true);

    // Serve static files from the public directory (SvelteKit assets)
    app.use(express.static(join(__dirname, "public")));

    // Handle SPA routing - serve index.html for all non-API routes
    app.get(/^(?!\/api).*/, (req, res, next) => {
      // Skip if it's a static file request (has extension)
      if (req.path.match(/\.[a-zA-Z0-9]+$/)) {
        return next();
      }
      res.sendFile(join(__dirname, "public", "index.html"));
    });

    // 404 handler (only for API routes now)
    app.use((req, res, next) => {
      if (req.path.startsWith("/api/")) {
        return res.status(404).json({ status: "error", message: "API route not found" });
      }
      next();
    });

    // Error handlers (must be last!)

    // Handle URI decoding errors (like %c0, %80, etc.)
    app.use((err, req, res, next) => {
      if (err instanceof URIError) {
        console.warn(`Invalid URI attempted: ${req.url} from ${req.ip}`);
        return res.status(400).json({ status: "error", message: "Invalid request" });
      }
      next(err);
    });

    // General error handler
    app.use((err, req, res, next) => {
      console.error(`Error processing request: ${err.message}`);
      res.status(err.status || 500).json({
        status: "error",
        message: process.env.NODE_ENV === "production" ? "Internal server error" : err.message,
      });
    });

    // Start listening
    const server = app.listen(PORT, () => {
      console.log(
        `Server running on port ${PORT} in ${process.env.NODE_ENV || "development"} mode`,
      );
      if (!isDatabaseConnected()) {
        console.warn("Server started without database connection. Some features may not work.");
        console.info("The application will automatically try to reconnect to the database.");
      }
    });

    let shuttingDown = false;
    const SHUTDOWN_FORCE_EXIT_MS = 10_000;

    function shutdown(signal) {
      if (shuttingDown) return;
      shuttingDown = true;
      setRoutesLoaded(false);
      stopSettlementSweep();
      console.info(`Received ${signal}; draining HTTP server…`);

      const forceTimer = setTimeout(() => {
        console.error("Graceful shutdown timed out; forcing exit");
        process.exit(1);
      }, SHUTDOWN_FORCE_EXIT_MS);
      forceTimer.unref?.();

      server.close(async (err) => {
        if (err) {
          console.error(`Error closing HTTP server: ${err.message}`);
        } else {
          console.info("HTTP server closed");
        }
        try {
          await disconnectFromDatabase();
        } catch (disconnectErr) {
          console.error(`Error disconnecting from MongoDB: ${disconnectErr.message}`);
          clearTimeout(forceTimer);
          process.exit(1);
          return;
        }
        clearTimeout(forceTimer);
        process.exit(err ? 1 : 0);
      });
    }

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  } catch (error) {
    console.error(`Server startup failed: ${error.message}`);
    process.exit(1);
  }
}

startServer();

export default app;
