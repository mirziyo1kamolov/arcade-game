import "dotenv/config";
import express from "express";
import cors from "cors";
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import {
  createGeminiProxyRouter,
  resetAllCaps,
  resetClientProbeCaps,
  isSelftestContext,
  getEffectiveAdminToken,
  getServerApiKey,
  ensureGamesmithBaked,
  checkModelCallGuardrails,
  isImageModel,
  timingSafeTokenEqual,
} from "./gemini-proxy";

function stripHttpOptions(val: any): any {
  if (!val || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(stripHttpOptions);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (
      k === "httpOptions" ||
      k === "http_options" ||
      k === "abortSignal" ||
      k === "abort_signal" ||
      k === "__proto__" ||
      k === "constructor" ||
      k === "prototype" ||
      k === "cachedContent" ||
      k === "cached_content" ||
      k === "fileSearch" ||
      k === "file_search" ||
      k === "corpora" ||
      k === "semanticRetriever" ||
      k === "semantic_retriever"
    ) continue;
    if ((k === "fileData" || k === "file_data") && v && typeof v === "object") {
      const rawU = (v as any).fileUri ?? (v as any).file_uri;
      const u = typeof rawU === "string" ? rawU.trim() : "";
      if (!/^https:\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\//i.test(u)) continue;
    }
    out[k] = stripHttpOptions(v);
  }
  return out;
}


const rootDir = process.cwd();

function parseCliArg(flag: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] && !args[i + 1].startsWith("-")) {
      return args[i + 1];
    }
    if (args[i].startsWith(`${flag}=`)) {
      return args[i].slice(flag.length + 1);
    }
  }
  return undefined;
}

function ensureCartHostBuilt(): void {
  const hostHtmlPath = path.join(rootDir, "public", "cart", "host.html");
  const buildCartScript = path.join(rootDir, "scripts", "build-cart.mjs");
  if (!fs.existsSync(hostHtmlPath) && fs.existsSync(buildCartScript)) {
    try {
      execFileSync(process.execPath, [buildCartScript], { cwd: rootDir, stdio: "inherit" });
    } catch (err: any) {
      console.warn("[playglow-server] build-cart warning:", err?.message || err);
    }
  }
}

async function startServer(): Promise<void> {
  ensureCartHostBuilt();

  const app = express();
  // Cloud Run fronts the container with exactly one proxy hop; makes req.ip trustworthy.
  app.set("trust proxy", 2);
  app.use((req, res, next) => {
    const origin =
      typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    let allowed = false;
    if (origin && origin !== "null") {
      try {
        const parsed = new URL(origin);
        const h = parsed.hostname.toLowerCase();
        const appUrl = (process.env.APP_URL || "").trim();
        if (appUrl && parsed.protocol === "https:") {
          try {
            allowed = parsed.origin === new URL(appUrl).origin;
          } catch {}
        }
        if (!allowed && parsed.protocol === "https:") {
          allowed =
            h === "ai.studio" ||
            h.endsWith(".ai.studio") ||
            h === "aistudio.google.com" ||
            h.endsWith(".aistudio.google.com") ||
            /^[a-z0-9-]+-853813963450\.[a-z0-9-]+\.run\.app$/i.test(h);
        }
        if (
          !allowed &&
          !process.env.K_SERVICE &&
          process.env.NODE_ENV !== "production" &&
          (h === "localhost" || h === "127.0.0.1")
        ) {
          allowed = true;
        }
        if (allowed) {
          res.setHeader("Access-Control-Allow-Origin", origin);
          res.setHeader("Vary", "Origin");
          res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
          res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Client-Id, X-Admin-Token, X-Guardrail-Probe");
        }
      } catch {}
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    const isMutating = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    if (req.path.toLowerCase().startsWith("/api/") && isMutating && !allowed) {
      res.status(401).json({ error: { message: "Unauthorized origin" } });
      return;
    }
    next();
  });

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", hasServerApiKey: Boolean(getServerApiKey()) });
  });

  // Used by the frontend's flash()/image() helpers (src/genaiProxy.ts). Text prompts only, so the
  // body limit is small; model allowlist + per-IP caps are shared with /api/gemini.
  app.post("/api/generate-content", express.json({ limit: "2mb" }), async (req, res): Promise<any> => {
    try {
      const params = stripHttpOptions(req.body) || {};
      const model = typeof params.model === "string" ? params.model.replace(/^models\//, "") : "";
      const config = params.config && typeof params.config === "object" ? params.config : {};
      const modalities = config.responseModalities;
      const isImageCall = isImageModel(model) || (Array.isArray(modalities) && modalities.includes("IMAGE"));
      const guard = checkModelCallGuardrails(req, model, isImageCall);
      if (!guard.ok) return res.status(guard.status).json({ error: guard.message });
      // The UI never uses tools or cached content; cap text output size.
      delete config.tools;
      delete config.toolConfig;
      delete config.cachedContent;
      const MAX_OUTPUT_TOKENS = 32768;
      if (
        !isImageCall &&
        (typeof config.maxOutputTokens !== "number" || config.maxOutputTokens > MAX_OUTPUT_TOKENS)
      ) {
        config.maxOutputTokens = MAX_OUTPUT_TOKENS;
      }
      params.model = model;
      params.config = config;
      const apiKey = getServerApiKey();
      if (!apiKey) return res.status(503).json({ error: "Missing GEMINI_API_KEY" });
      const { GoogleGenAI } = await import("@google/genai");
      const ai = new GoogleGenAI({ apiKey });
      const response = await ai.models.generateContent(params);
      return res.json({
        candidates: response?.candidates,
        promptFeedback: response?.promptFeedback,
        usageMetadata: response?.usageMetadata,
        text: response?.text,
        functionCalls: response?.functionCalls,
      });
    } catch (err: any) {
      console.error("[playglow-server] /api/generate-content failed:", err);
      return res.status(500).json({ error: err?.message || String(err) });
    }
  });

  app.get("/api/healthz", (_req, res) => {
    res.json({
      ok: true,
      hasServerApiKey: Boolean(getServerApiKey()),
    });
  });

  // Admin endpoint to reset rate-limit counters (used by ?selftest Check 9)
  app.post("/api/admin/reset-caps", (req, res) => {
    const adminToken = getEffectiveAdminToken();
    const validAdmin = timingSafeTokenEqual(req.headers["x-admin-token"], adminToken);
    const isAiStudioDev =
      !process.env.K_SERVICE && process.env.NODE_ENV !== "production";

    if (validAdmin || isAiStudioDev) {
      resetAllCaps();
      res.json({ ok: true });
      return;
    }

    resetClientProbeCaps(req);
    res.json({ ok: true, probeOnly: true });
  });

  // Selftest helper endpoint: provides ADMIN_TOKEN only when running on local loopback, in AI Studio dev container during ?selftest, or when ALLOW_REMOTE_SELFTEST=true
  app.get("/api/admin/selftest-token", (req, res) => {
    const host = req.headers.host || "";
    const hasForwardedFor = Boolean(req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"]);
    const isLocalHostHeader =
      host === "localhost" ||
      host.startsWith("localhost:") ||
      host === "127.0.0.1" ||
      host.startsWith("127.0.0.1:");
    const isStrictLocalDev =
      !hasForwardedFor &&
      isLocalHostHeader &&
      process.env.NODE_ENV !== "production" &&
      (req.ip === "127.0.0.1" || req.ip === "::1" || req.ip === "::ffff:127.0.0.1");

    const isAiStudioSelftest =
      !process.env.K_SERVICE &&
      process.env.NODE_ENV !== "production" &&
      isSelftestContext(req);

    const allowRemoteSelftest = process.env.ALLOW_REMOTE_SELFTEST === "true";

    const adminToken = getEffectiveAdminToken();
    const validHeader = timingSafeTokenEqual(req.headers["x-admin-token"], adminToken);

    if (!isStrictLocalDev && !isAiStudioSelftest && !allowRemoteSelftest && !validHeader) {
      res.status(403).json({ error: { message: "Forbidden" } });
      return;
    }
    res.json({ adminToken });
  });

  // Mount Gemini proxy at /api/gemini BEFORE static / Vite middleware
  app.use("/api/gemini", createGeminiProxyRouter());

  const distDir = path.join(rootDir, "dist");
  const distIndexHtml = path.join(distDir, "index.html");
  const isBundledServer = Boolean(process.argv[1]?.endsWith("server.cjs"));
  const hasViteSource = fs.existsSync(path.join(rootDir, "src", "main.tsx"));
  const useStaticDist =
    (process.env.NODE_ENV === "production" ||
      process.env.USE_DIST === "1" ||
      isBundledServer ||
      !hasViteSource) &&
    fs.existsSync(distIndexHtml);

  if (useStaticDist) {
    app.use(["/server.cjs", "/server.cjs.map"], (_req: any, res: any) => res.status(404).end());
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(distIndexHtml);
    });
  } else {
    try {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        root: rootDir,
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } catch (err: any) {
      if (fs.existsSync(distIndexHtml)) {
        app.use(express.static(distDir));
        app.use((_req, res) => {
          res.sendFile(distIndexHtml);
        });
      } else {
        console.error("[playglow-server] Failed to initialize Vite middleware:", err?.message || err);
      }
    }
  }

  const cliPort = parseCliArg("--port");
  const cliHost = parseCliArg("--host");
  const port = Number(cliPort || process.env.PORT || process.env.API_PORT || 8787);
  const listenHost = cliHost || process.env.HOST || "0.0.0.0";

  app.listen(port, listenHost, () => {
    console.log(`[playglow-server] listening on http://${listenHost}:${port}`);
    void ensureGamesmithBaked();
  });
}

startServer().catch((err) => {
  console.error("[playglow-server] Fatal startup error:", err);
  process.exit(1);
});
