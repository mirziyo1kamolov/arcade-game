import type { Request, Response, Router } from "express";
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { CONFIG } from "../src/config";
import { BASE_AGENT, CANDIDATE_MODELS, DEFAULT_MODEL } from "../src/vendor/managed-agents.js";

const rootDir = process.cwd();

const UPSTREAM = (process.env.GEMINI_UPSTREAM || "https://generativelanguage.googleapis.com").replace(/\/$/, "");

const PLACEHOLDER_KEYS = new Set([
  "",
  "MY_GEMINI_API_KEY",
  "PLACEHOLDER_API_KEY",
  "YOUR_GEMINI_API_KEY",
  "YOUR_API_KEY",
  "unused",
]);

const EPHEMERAL_DEV_ADMIN_TOKEN = crypto.randomBytes(24).toString("hex");

export function getEffectiveAdminToken(): string {
  if (process.env.ADMIN_TOKEN) {
    return process.env.ADMIN_TOKEN;
  }
  if (process.env.NODE_ENV === "production") {
    return "";
  }
  return EPHEMERAL_DEV_ADMIN_TOKEN;
}

export function getServerApiKey(): string | undefined {
  // SECURITY: the key is read from the process environment only (no
  // .dev.env.json files on disk, which are writable/readable outside the app).
  const envCandidates = [process.env.GEMINI_API_KEY, process.env.API_KEY];
  for (const candidate of envCandidates) {
    if (typeof candidate === "string" && !PLACEHOLDER_KEYS.has(candidate.trim())) {
      return candidate.trim();
    }
  }

  return undefined;
}

let bakedForApiKey: string | null = null;
let inFlightBakeKey: string | null = null;
let activeBakePromise: Promise<void> | null = null;

export function invalidateGamesmithBakeCache(): void {
  bakedForApiKey = null;
  inFlightBakeKey = null;
  activeBakePromise = null;
}

export function ensureGamesmithBaked(apiKey?: string): Promise<void> {
  const key = apiKey || getServerApiKey();
  if (!key) return Promise.resolve();
  if ((bakedForApiKey === key || inFlightBakeKey === key) && activeBakePromise) {
    return activeBakePromise;
  }
  const bakeScript = path.join(rootDir, "scripts", "bake-agent.mjs");
  if (!fs.existsSync(bakeScript)) {
    return Promise.resolve();
  }
  inFlightBakeKey = key;
  activeBakePromise = new Promise<void>((resolve) => {
    execFile(
      process.execPath,
      [bakeScript, "--if-missing"],
      { cwd: rootDir, env: { ...process.env, GEMINI_API_KEY: key } },
      (err, stdout) => {
        inFlightBakeKey = null;
        if (err) {
          console.warn("[playglow-server] background bake-agent check warning:", err.message);
          bakedForApiKey = null;
          activeBakePromise = null;
        } else {
          bakedForApiKey = key;
          if (stdout) {
            console.log("[playglow-server] gamesmith-v1 ready on active project key");
          }
        }
        resolve();
      }
    );
  });
  return activeBakePromise;
}

const HOP_REQ_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "accept-encoding",
  "x-goog-api-key",
  "authorization",
  "x-admin-token",
  "x-guardrail-probe",
  "x-selftest",
  "origin",
  "referer",
  "cookie",
  "x-client-id",
]);

const HOP_RES_HEADERS = new Set([
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
]);

interface WindowCounter {
  timestamps: number[];
}

const ipBuildCounters = new Map<string, WindowCounter>();
const ipImageCounters = new Map<string, WindowCounter>();
const ipTextCounters = new Map<string, WindowCounter>();
const probeBuildCounters = new Map<string, WindowCounter>();
const globalBuildCounter: WindowCounter = { timestamps: [] };

const ONE_HOUR_MS = 3600_000;
const STREAM_HUB_TTL_MS = 15 * 60_000;

interface NormalizedFrame {
  eventId: string;
  sseText: string;
}

interface StreamHubEntry {
  interactionId: string;
  createdAt: number;
  frames: NormalizedFrame[];
  done: boolean;
  abortController: AbortController;
  subscribers: Set<(frame: NormalizedFrame | null) => void>;
}

const streamHub = new Map<string, StreamHubEntry>();
const cancelledInteractions = new Map<string, number>();

function pruneCounterMap(map: Map<string, WindowCounter>, now: number): void {
  for (const [k, counter] of map.entries()) {
    counter.timestamps = counter.timestamps.filter((t) => now - t < ONE_HOUR_MS);
    if (counter.timestamps.length === 0) {
      map.delete(k);
    }
  }
}

function pruneHub(now: number): void {
  for (const [id, entry] of streamHub.entries()) {
    if (now - entry.createdAt > STREAM_HUB_TTL_MS) {
      if (!entry.done) {
        try {
          entry.abortController.abort();
        } catch {
          // ignore
        }
      }
      streamHub.delete(id);
    }
  }
  for (const [id, ts] of cancelledInteractions.entries()) {
    if (now - ts > STREAM_HUB_TTL_MS) {
      cancelledInteractions.delete(id);
    }
  }
  pruneCounterMap(ipBuildCounters, now);
  pruneCounterMap(ipImageCounters, now);
  pruneCounterMap(ipTextCounters, now);
  pruneCounterMap(probeBuildCounters, now);
}

class SseNormalizer {
  private seenCreated = false;
  private deltaSeqByStep = new Map<number, number>();
  private genericSeq = 0;
  private pendingStepStart: { eventName: string; obj: any } | null = null;

  processRawBlock(rawBlock: string): NormalizedFrame[] {
    const out: NormalizedFrame[] = [];
    const lines = rawBlock.split(/\r?\n/);
    let eventName = "";
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) return out;
    const payload = dataLines.join("\n").trim();

    if (payload === "[DONE]") {
      if (this.pendingStepStart) {
        out.push(this.finalizeObject(this.pendingStepStart.eventName, this.pendingStepStart.obj));
        this.pendingStepStart = null;
      }
      out.push({
        eventId: "__DONE__",
        sseText: `event: done\ndata: [DONE]\n\n`,
      });
      return out;
    }

    let obj: any;
    try {
      obj = JSON.parse(payload);
    } catch {
      return out;
    }

    // Rule A: Deduplicate repeated interaction.created frames emitted by GET ?stream=true
    if (obj.event_type === "interaction.created") {
      if (this.seenCreated) {
        return out;
      }
      this.seenCreated = true;
    }

    // Rule B: Merge split step.start + step.delta for code_execution_call / code_execution_result
    if (this.pendingStepStart) {
      const pendingObj = this.pendingStepStart.obj;
      if (
        obj.event_type === "step.delta" &&
        obj.index === pendingObj.index &&
        (obj.delta?.type === "code_execution_call" || obj.delta?.type === "code_execution_result")
      ) {
        if (obj.delta.arguments !== undefined) pendingObj.step.arguments = obj.delta.arguments;
        if (obj.delta.result !== undefined) pendingObj.step.result = obj.delta.result;
        if (obj.delta.is_error !== undefined) pendingObj.step.is_error = obj.delta.is_error;
        if (obj.delta.exit_code !== undefined) pendingObj.step.exit_code = obj.delta.exit_code;
        out.push(this.finalizeObject(this.pendingStepStart.eventName, pendingObj));
        this.pendingStepStart = null;
        return out;
      } else {
        out.push(this.finalizeObject(this.pendingStepStart.eventName, pendingObj));
        this.pendingStepStart = null;
      }
    }

    if (
      obj.event_type === "step.start" &&
      ((obj.step?.type === "code_execution_call" && obj.step.arguments === undefined) ||
        (obj.step?.type === "code_execution_result" && obj.step.result === undefined))
    ) {
      this.pendingStepStart = { eventName: eventName || "step.start", obj };
      return out;
    }

    out.push(this.finalizeObject(eventName || obj.event_type || "message", obj));
    return out;
  }

  flush(): NormalizedFrame[] {
    if (!this.pendingStepStart) return [];
    const frame = this.finalizeObject(this.pendingStepStart.eventName, this.pendingStepStart.obj);
    this.pendingStepStart = null;
    return [frame];
  }

  private finalizeObject(eventName: string, obj: any): NormalizedFrame {
    if (!obj.event_id) {
      const t = obj.event_type || eventName;
      if (t === "interaction.created") {
        obj.event_id = "evt_created";
      } else if (t === "interaction.status_update") {
        obj.event_id = `evt_status_${obj.status || "update"}`;
      } else if (t === "step.start") {
        obj.event_id = `evt_step_${obj.index ?? 0}_start`;
      } else if (t === "step.delta") {
        const idx = obj.index ?? 0;
        const seq = (this.deltaSeqByStep.get(idx) || 0) + 1;
        this.deltaSeqByStep.set(idx, seq);
        obj.event_id = `evt_step_${idx}_delta_${seq}`;
      } else if (t === "step.stop") {
        obj.event_id = `evt_step_${obj.index ?? 0}_stop`;
      } else if (typeof t === "string" && t.startsWith("interaction.")) {
        obj.event_id = `evt_terminal_${t}`;
      } else {
        this.genericSeq += 1;
        obj.event_id = `evt_${this.genericSeq}`;
      }
    }
    const eventId = String(obj.event_id);
    const sseText = `${eventName ? `event: ${eventName}\n` : ""}id: ${eventId}\ndata: ${JSON.stringify(obj)}\n\n`;
    return { eventId, sseText };
  }
}

function pruneAndCount(counter: WindowCounter, now: number): number {
  counter.timestamps = counter.timestamps.filter((t) => now - t < ONE_HOUR_MS);
  return counter.timestamps.length;
}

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

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "127.0.0.1";
}

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** Random per-browser id sent by the frontend; binds interactions/environments to their creator. */
function getClientId(req: Request): string {
  const raw = req.headers["x-client-id"];
  return typeof raw === "string" && CLIENT_ID_RE.test(raw) ? raw : "";
}

export function timingSafeTokenEqual(a: unknown, b: string): boolean {
  if (typeof a !== "string" || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAdmin(req: Request): boolean {
  const adminToken = getEffectiveAdminToken();
  if (!adminToken) return false;
  return timingSafeTokenEqual(req.headers["x-admin-token"], adminToken);
}

const OWNERSHIP_MAX_ENTRIES = 2000;

/** Insertion-ordered id -> owner (client id) map that evicts the oldest entries. */
class BoundedOwnerMap {
  private readonly map = new Map<string, string>();
  private readonly maxEntries: number;

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  add(id: string, owner: string): void {
    if (!id || !owner || id === "remote") return;
    // First writer wins: a later caller can never take over an existing id.
    if (this.map.has(id)) return;
    this.map.set(id, owner);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  isOwnedBy(id: string, owner: string): boolean {
    return owner !== "" && id !== "remote" && this.map.get(id) === owner;
  }

  remove(id: string): void {
    this.map.delete(id);
  }

  listForOwner(owner: string): string[] {
    if (!owner) return [];
    const out: string[] = [];
    for (const [id, mappedOwner] of this.map.entries()) {
      if (mappedOwner === owner) out.push(id);
    }
    return out;
  }
}

const ownedInteractions = new BoundedOwnerMap(OWNERSHIP_MAX_ENTRIES);
const ownedEnvironments = new BoundedOwnerMap(OWNERSHIP_MAX_ENTRIES);

const ALLOWED_INTERACTION_CREATE_FIELDS = new Set([
  "model",
  "input",
  "system_instruction",
  "tools",
  "generation_config",
  "response_format",
  "response_mime_type",
  "stream",
  "store",
  "background",
  "previous_interaction_id",
  "agent",
  "agent_config",
  "environment",
]);

function recordOwnedIdsFromText(text: string, owner: string): void {
  if (!owner || !text) return;
  for (const m of text.matchAll(/"(?:interaction_id|id)"\s*:\s*"(?:interactions\/)?(v1_[A-Za-z0-9_-]{1,128})"/g)) {
    ownedInteractions.add(m[1], owner);
  }
  for (const m of text.matchAll(/"(?:environment_id|env_id)"\s*:\s*"(?:environments\/)?(?:environment-)?([A-Za-z0-9_-]{1,128})"/g)) {
    if (m[1] === "remote") continue;
    ownedEnvironments.add(m[1], owner);
    ownedEnvironments.add(`environment-${m[1]}`, owner);
  }
  for (const m of text.matchAll(/"environment"\s*:\s*"(?:environments\/)?([A-Za-z0-9_-]{1,128})"/g)) {
    if (m[1] === "remote") continue;
    ownedEnvironments.add(m[1], owner);
    ownedEnvironments.add(m[1].replace(/^environment-/, ""), owner);
  }
  for (const m of text.matchAll(/"name"\s*:\s*"environments\/([A-Za-z0-9_-]{1,128})"/g)) {
    if (m[1] === "remote") continue;
    ownedEnvironments.add(m[1], owner);
    ownedEnvironments.add(m[1].replace(/^environment-/, ""), owner);
  }
}

// Models the bundled frontend actually uses (src/config.ts, src/gemini.ts).
const TEXT_MODELS = new Set<string>([CONFIG.FLASH_MODEL, DEFAULT_MODEL, ...CANDIDATE_MODELS]);
const IMAGE_MODELS = new Set<string>([CONFIG.NANO_BANANA_MODEL, "gemini-2.5-flash-image"]);
const AGENT_MODELS = new Set<string>([CONFIG.AGENT_MODEL, DEFAULT_MODEL, ...CANDIDATE_MODELS]);

export function isImageModel(model: string): boolean {
  return IMAGE_MODELS.has(model);
}

/**
 * Model allowlist + per-IP hourly caps for every direct model call
 * (`:generateContent`, direct-model interactions, `/api/generate-content`).
 */
export function checkModelCallGuardrails(
  req: Request,
  model: string,
  isImageCall: boolean,
): { ok: true } | { ok: false; status: number; message: string } {
  const allowed = isImageCall ? IMAGE_MODELS : TEXT_MODELS;
  if (!allowed.has(model)) {
    return { ok: false, status: 400, message: `Model "${model}" is not allowed` };
  }
  if (isAdmin(req)) return { ok: true };

  const now = Date.now();
  const isProbe = req.headers["x-guardrail-probe"] === "1";
  const cap = isImageCall
    ? Number(process.env.CAP_IMAGES_PER_IP_HOUR || (isProbe ? 36 : 180))
    : Number(process.env.CAP_TEXT_PER_IP_HOUR || (isProbe ? 120 : 600));
  const counters = isImageCall ? ipImageCounters : ipTextCounters;
  pruneCounterMap(counters, now);
  const bucketKey = getClientIp(req);
  let counter = counters.get(bucketKey);
  if (!counter) {
    counter = { timestamps: [] };
    counters.set(bucketKey, counter);
  }
  if (pruneAndCount(counter, now) >= cap) {
    return {
      ok: false,
      status: 429,
      message: `${isImageCall ? "Image" : "Text"} rate limit exceeded: max ${cap} requests per IP per hour`,
    };
  }
  counter.timestamps.push(now);
  return { ok: true };
}

const SAFE_ENV_FILE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/json",
  "text/plain",
]);

/** Allowlisted Content-Type for sandbox files; everything else is served as opaque bytes. */
function safeEnvFileContentType(upstreamType: string): string {
  const mime = upstreamType.split(";")[0].trim().toLowerCase();
  if (mime === "application/json" || mime === "text/plain") return `${mime}; charset=utf-8`;
  if (SAFE_ENV_FILE_TYPES.has(mime) || /^audio\/[a-z0-9.+-]+$/.test(mime)) return mime;
  return "application/octet-stream";
}

export function isSelftestContext(req: Request): boolean {
  return isAdmin(req);
}

const ALLOWED_PATTERNS: Array<{ method: string; regex: RegExp; selftestOnly?: boolean }> = [
  { method: "POST", regex: /^\/v1beta\/interactions$/ },
  { method: "GET", regex: /^\/v1beta\/interactions\/[A-Za-z0-9_-]{1,128}$/ },
  { method: "POST", regex: /^\/v1beta\/interactions\/[A-Za-z0-9_-]{1,128}\/cancel$/ },
  { method: "DELETE", regex: /^\/v1beta\/interactions\/[A-Za-z0-9_-]{1,128}$/ },
  { method: "GET", regex: /^\/v1beta\/environments\/[A-Za-z0-9_-]{1,128}\/files(\/[A-Za-z0-9._/-]{1,512})?$/ },
  { method: "DELETE", regex: /^\/v1beta\/environments\/[A-Za-z0-9_-]{1,128}$/ },
  { method: "GET", regex: /^\/v1beta\/agents\/[A-Za-z0-9._-]{1,128}$/ },
  { method: "POST", regex: /^\/v1beta\/models\/[A-Za-z0-9._-]{1,64}:generateContent$/ },
  { method: "GET", regex: /^\/v1beta\/environments$/ },
];

const ALLOWED_BASE_AGENTS = new Set([
  BASE_AGENT,
  "antigravity-preview-09-2026",
]);

function checkAllowedPath(req: Request, v1Path: string): { ok: boolean; status?: number; message?: string } {
  for (const rule of ALLOWED_PATTERNS) {
    if (rule.method === req.method && rule.regex.test(v1Path)) {
      if (rule.selftestOnly && !isSelftestContext(req)) {
        return { ok: false, status: 403, message: "GET /v1beta/environments is only allowed during ?selftest" };
      }
      return { ok: true };
    }
  }
  return { ok: false, status: 403, message: `${req.method} ${v1Path} is not allowlisted on /api/gemini` };
}

export function resetProbeCaps(): void {
  probeBuildCounters.clear();
}

export function resetClientProbeCaps(req: Request): void {
  const bucketKey = getClientIp(req);
  probeBuildCounters.delete(bucketKey);
}

export function resetAllCaps(): void {
  ipBuildCounters.clear();
  ipImageCounters.clear();
  ipTextCounters.clear();
  probeBuildCounters.clear();
  globalBuildCounter.timestamps = [];
}

function writeSseHeaders(res: Response): void {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
}

function flushRes(res: Response, chunk: string | Buffer): void {
  if (res.writableEnded) return;
  res.write(chunk);
  const flushable = res as Response & { flush?: () => void };
  if (typeof flushable.flush === "function") {
    flushable.flush();
  }
}

function attachClientToHubEntry(entry: StreamHubEntry, res: Response, lastEventId?: string | null): void {
  writeSseHeaders(res);

  let startIndex = 0;
  if (lastEventId) {
    const idx = entry.frames.findIndex((f) => f.eventId === lastEventId);
    if (idx !== -1) {
      startIndex = idx + 1;
    }
  }

  for (let i = startIndex; i < entry.frames.length; i++) {
    flushRes(res, entry.frames[i].sseText);
  }

  if (entry.done) {
    res.end();
    return;
  }

  const onFrame = (frame: NormalizedFrame | null) => {
    if (res.writableEnded) {
      entry.subscribers.delete(onFrame);
      return;
    }
    if (frame === null) {
      entry.subscribers.delete(onFrame);
      res.end();
      return;
    }
    flushRes(res, frame.sseText);
  };

  entry.subscribers.add(onFrame);
  res.on("close", () => {
    entry.subscribers.delete(onFrame);
  });
}

export function createGeminiProxyRouter(): Router {
  const router = express.Router();

  router.use(express.raw({ type: "*/*", limit: "15mb" }));

  router.use(async (req: Request, res: Response) => {
    if (req.app && !req.app.get("trust proxy")) {
      req.app.set("trust proxy", 2);
    }
    const now = Date.now();
    pruneHub(now);

    const rawUrlCheck = String(req.originalUrl || "").split("?")[0];
    const subPath = req.path.startsWith("/") ? req.path : `/${req.path}`;
    if (
      rawUrlCheck.includes("..") ||
      rawUrlCheck.includes("//") ||
      rawUrlCheck.includes("\\") ||
      /%2e|%2f|%5c/i.test(rawUrlCheck) ||
      subPath.includes("..") ||
      subPath.includes("//") ||
      subPath.includes("\\") ||
      !subPath.startsWith("/v1beta/")
    ) {
      res.status(400).json({ error: { message: "Malformed or disallowed proxy path" } });
      return;
    }
    const v1Path = subPath;

    const allowCheck = checkAllowedPath(req, v1Path);
    if (!allowCheck.ok) {
      res.status(allowCheck.status || 403).json({ error: { message: allowCheck.message } });
      return;
    }

    const admin = isAdmin(req);
    const clientId = getClientId(req);
    const interactionIdMatch = v1Path.match(/^\/v1beta\/interactions\/([A-Za-z0-9_-]{1,128})(?:\/cancel)?$/);
    if (interactionIdMatch && !admin && !ownedInteractions.isOwnedBy(interactionIdMatch[1], clientId)) {
      res.status(403).json({ error: { message: "Forbidden: interaction does not belong to this server" } });
      return;
    }
    const envIdMatch = v1Path.match(/^\/v1beta\/environments\/([A-Za-z0-9_-]{1,128})(?:\/|$)/);
    if (envIdMatch && !admin && !ownedEnvironments.isOwnedBy(envIdMatch[1], clientId)) {
      res.status(403).json({ error: { message: "Forbidden: environment does not belong to this server" } });
      return;
    }
    const ip = getClientIp(req);
    const bucketKey = ip;
    const isProbe = req.headers["x-guardrail-probe"] === "1";

    if (req.method === "GET" && v1Path === "/v1beta/environments") {
      const owned = clientId
        ? ownedEnvironments
            .listForOwner(clientId)
            .filter((id) => !id.startsWith("environment-"))
            .map((id) => ({ name: `environments/${id}`, id }))
        : [];
      res.status(200).json({ environments: owned });
      return;
    }

    const capBuildsPerIp = Number(process.env.CAP_BUILDS_PER_IP_HOUR || (isProbe ? 3 : 60));
    const capBuildsGlobal = Number(process.env.CAP_BUILDS_GLOBAL_HOUR || 120);
    const capImagesPerIp = Number(process.env.CAP_IMAGES_PER_IP_HOUR ?? 180);

    // 1. Handle POST /v1beta/interactions/{id}/cancel
    const cancelMatch = req.method === "POST" ? v1Path.match(/^\/v1beta\/interactions\/([^/]+)\/cancel$/) : null;
    if (cancelMatch) {
      const interactionId = cancelMatch[1];
      cancelledInteractions.set(interactionId, now);

      const hubEntry = streamHub.get(interactionId);
      if (hubEntry && !hubEntry.done) {
        hubEntry.abortController.abort();
        hubEntry.done = true;
        for (const sub of hubEntry.subscribers) sub(null);
        hubEntry.subscribers.clear();
      }

      const apiKey = getServerApiKey();
      if (!apiKey) {
        res.status(503).json({
          error: {
            code: "MISSING_SERVER_GEMINI_KEY",
            message: "Server missing GEMINI_API_KEY",
          },
        });
        return;
      }

      try {
        const cancelRes = await fetch(`${UPSTREAM}/v1beta/interactions/${interactionId}/cancel`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
          body: "{}",
        });
        if (cancelRes.ok) {
          const data = await cancelRes.json().catch(() => ({}));
          res.status(200).json({ id: interactionId, status: "cancelled", object: "interaction", ...data });
          return;
        }
        // Fallback: preview API terminates in-progress interactions via DELETE /v1beta/interactions/{id}
        await fetch(`${UPSTREAM}/v1beta/interactions/${interactionId}`, {
          method: "DELETE",
          headers: { "x-goog-api-key": apiKey },
        }).catch(() => {});
        res.status(200).json({ id: interactionId, status: "cancelled", object: "interaction" });
        return;
      } catch {
        res.status(200).json({ id: interactionId, status: "cancelled", object: "interaction" });
        return;
      }
    }

    // 2. Handle GET /v1beta/interactions/{id} when cancelled or when reconnecting to an active hub stream
    const getInteractionMatch = req.method === "GET" ? v1Path.match(/^\/v1beta\/interactions\/([^/]+)$/) : null;
    if (getInteractionMatch) {
      const interactionId = getInteractionMatch[1];
      const isStreamReq = req.query.stream === "true" || (req.headers.accept || "").includes("text/event-stream");
      const lastEventId = typeof req.query.last_event_id === "string" ? req.query.last_event_id : null;

      if (!isStreamReq && cancelledInteractions.has(interactionId)) {
        res.status(200).json({ id: interactionId, status: "cancelled", object: "interaction" });
        return;
      }

      if (isStreamReq) {
        const hubEntry = streamHub.get(interactionId);
        if (hubEntry) {
          attachClientToHubEntry(hubEntry, res, lastEventId);
          return;
        }
      }
    }

    // 3. Guardrails for POST /v1beta/interactions
    let isStreamingCreate = false;
    let isGamesmithRequest = false;
    if (req.method === "POST" && v1Path === "/v1beta/interactions") {
      let parsedBody: unknown = null;
      try {
        const text = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : typeof req.body === "string" ? req.body : "";
        parsedBody = text ? JSON.parse(text) : {};
      } catch {
        res.status(400).json({ error: { message: "Invalid JSON body in POST /v1beta/interactions" } });
        return;
      }
      if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
        res.status(400).json({ error: { message: "JSON body in POST /v1beta/interactions must be an object" } });
        return;
      }

      // Explicitly strip webhook_config (SSRF vector) and allowlist top-level fields.
      const bodyJson: Record<string, any> = {};
      for (const [key, val] of Object.entries(parsedBody as Record<string, any>)) {
        if (key === "webhook_config" || key === "__proto__" || key === "constructor" || key === "prototype") {
          continue;
        }
        if (ALLOWED_INTERACTION_CREATE_FIELDS.has(key)) {
          bodyJson[key] = val;
        }
      }

      if (Array.isArray(bodyJson.tools)) {
        bodyJson.tools = bodyJson.tools.filter(
          (t: any) => t && typeof t === "object" && t.type !== "mcp_server"
        );
      }

      isStreamingCreate = Boolean(bodyJson.stream);

      if (bodyJson.environment !== undefined) {
        if (typeof bodyJson.environment === "string") {
          if (bodyJson.environment === "remote") {
            bodyJson.environment = { type: "remote", network: "disabled" };
          } else {
            const cleanReqEnv = bodyJson.environment.replace(/^environments\//, "");
            if (!cleanReqEnv || cleanReqEnv === "remote" || (!admin && !ownedEnvironments.isOwnedBy(cleanReqEnv, clientId))) {
              res.status(403).json({ error: { message: "Forbidden: unauthorized environment ID" } });
              return;
            }
            bodyJson.environment = { type: "remote", environment_id: cleanReqEnv, network: "disabled" };
          }
        } else if (bodyJson.environment && typeof bodyJson.environment === "object" && !Array.isArray(bodyJson.environment)) {
          const envObj = bodyJson.environment as Record<string, unknown>;
          const idFields = ["environment_id", "env_id", "id", "name", "from_environment"] as const;
          let resolvedEnvId: string | undefined;
          for (const key of idFields) {
            if (envObj[key] !== undefined) {
              if (typeof envObj[key] !== "string") {
                res.status(403).json({ error: { message: `Forbidden: invalid environment.${key}` } });
                return;
              }
              const cleaned = (envObj[key] as string).replace(/^environments\//, "");
              if (!cleaned || cleaned === "remote" || (!admin && !ownedEnvironments.isOwnedBy(cleaned, clientId))) {
                res.status(403).json({ error: { message: "Forbidden: unauthorized environment ID" } });
                return;
              }
              resolvedEnvId = cleaned;
            }
          }
          // Force network: "disabled" and strip any client-supplied network.allowlist or env secrets.
          const sanitizedEnv: Record<string, unknown> = {
            type: "remote",
            network: "disabled",
          };
          if (resolvedEnvId) {
            sanitizedEnv.environment_id = resolvedEnvId;
          }
          if (Array.isArray(envObj.sources)) {
            sanitizedEnv.sources = envObj.sources
              .filter((s: any) => s && typeof s === "object" && s.type === "inline" && typeof s.target === "string")
              .map((s: any) => ({
                type: "inline",
                target: s.target,
                content: typeof s.content === "string" ? s.content : "",
                ...(typeof s.encoding === "string" ? { encoding: s.encoding } : {}),
              }));
          }
          bodyJson.environment = sanitizedEnv;
        } else {
          res.status(400).json({ error: { message: "Invalid environment parameter" } });
          return;
        }
      }

      if (bodyJson.previous_interaction_id !== undefined) {
        if (typeof bodyJson.previous_interaction_id !== "string") {
          res.status(400).json({ error: { message: "Invalid previous_interaction_id" } });
          return;
        }
        const cleanPrevId = bodyJson.previous_interaction_id.replace(/^interactions\//, "");
        if (!cleanPrevId || (!admin && !ownedInteractions.isOwnedBy(cleanPrevId, clientId))) {
          res.status(403).json({ error: { message: "Forbidden: unauthorized previous_interaction_id" } });
          return;
        }
      }

      const requestedModel = typeof bodyJson?.model === "string" ? bodyJson.model.replace(/^models\//, "") : "";
      const requestedAgent = bodyJson?.agent;
      const isDirectModelInteraction =
        !requestedAgent &&
        (["gemini-4-neon", "gemini-3.8-flash"].includes(
          requestedModel
        ) || requestedModel.startsWith("gemini-"));

      if (isDirectModelInteraction) {
        // Direct model calls get the same model allowlist + per-IP caps as :generateContent,
        // and may not attach tools or sandbox environments.
        if (
          bodyJson?.tools !== undefined ||
          bodyJson?.environment !== undefined ||
          bodyJson?.agent_config !== undefined
        ) {
          res.status(400).json({
            error: { message: "Direct model interactions may not set tools, environment, or agent_config" },
          });
          return;
        }
        const guard = checkModelCallGuardrails(req, requestedModel, false);
        if (!guard.ok) {
          res.status(guard.status).json({ error: { message: guard.message } });
          return;
        }
      }

      if (!isDirectModelInteraction) {
        const maxTokens = bodyJson?.agent_config?.max_total_tokens;
        if (
          typeof maxTokens !== "number" ||
          !Number.isFinite(maxTokens) ||
          maxTokens <= 0 ||
          maxTokens > CONFIG.MAX_AGENT_TOKENS
        ) {
          res.status(400).json({
            error: {
              message: `POST /interactions requires agent_config.max_total_tokens between 1 and ${CONFIG.MAX_AGENT_TOKENS}`,
            },
          });
          return;
        }

        const isAllowedAgent =
          requestedAgent === CONFIG.GAMESMITH_AGENT ||
          ALLOWED_BASE_AGENTS.has(requestedAgent);
        if (!isAllowedAgent) {
          res.status(403).json({
            error: {
              message: `Agent "${requestedAgent}" is not allowed. Only "${CONFIG.GAMESMITH_AGENT}" or "${BASE_AGENT}" is permitted.`,
            },
          });
          return;
        }

        const requestedAgentModel = bodyJson?.agent_config?.model;
        if (
          ALLOWED_BASE_AGENTS.has(requestedAgent) &&
          requestedAgentModel !== undefined &&
          !AGENT_MODELS.has(requestedAgentModel)
        ) {
          res.status(400).json({ error: { message: `Agent model "${requestedAgentModel}" is not allowed` } });
          return;
        }

        isGamesmithRequest = requestedAgent === CONFIG.GAMESMITH_AGENT;

        if (isProbe) {
          if (!admin) {
            let probeCounter = probeBuildCounters.get(bucketKey);
            if (!probeCounter) {
              probeCounter = { timestamps: [] };
              probeBuildCounters.set(bucketKey, probeCounter);
            }
            const probeCount = pruneAndCount(probeCounter, now);
            if (probeCount >= capBuildsPerIp) {
              res.status(429).json({
                error: {
                  message: `Rate limit exceeded: max ${capBuildsPerIp} builds per IP per hour`,
                },
              });
              return;
            }
            probeCounter.timestamps.push(now);
          }
          res.status(200).json({ ok: true, probe: true });
          return;
        }

        if (!admin) {
          let ipCounter = ipBuildCounters.get(bucketKey);
          if (!ipCounter) {
            ipCounter = { timestamps: [] };
            ipBuildCounters.set(bucketKey, ipCounter);
          }
          const ipCount = pruneAndCount(ipCounter, now);
          const globalCount = pruneAndCount(globalBuildCounter, now);

          if (ipCount >= capBuildsPerIp) {
            res.status(429).json({
              error: {
                message: `Rate limit exceeded: max ${capBuildsPerIp} builds per IP per hour`,
              },
            });
            return;
          }
          if (globalCount >= capBuildsGlobal) {
            res.status(429).json({
              error: {
                message: `Global rate limit exceeded: max ${capBuildsGlobal} builds per hour`,
              },
            });
            return;
          }

          ipCounter.timestamps.push(now);
          globalBuildCounter.timestamps.push(now);
        }

        if (ALLOWED_BASE_AGENTS.has(requestedAgent) && bodyJson) {
          bodyJson.agent_config = {
            ...bodyJson.agent_config,
            type: "antigravity",
            model: bodyJson.agent_config?.model || CONFIG.AGENT_MODEL,
          };
        } else if (bodyJson?.agent_config) {
          // Custom agents (e.g. gamesmith-v1) already have base_agent & model
          // baked in and upstream returns 400 "AntigravityConfig cannot be overridden for custom agents" if agent_config is sent on POST /interactions.
          delete bodyJson.agent_config;
        }
      }

      req.body = Buffer.from(JSON.stringify(stripHttpOptions(bodyJson)), "utf8");
    }

    // 4. Guardrails for POST /v1beta/models/{model}:generateContent (model allowlist + rate limits)
    const generateContentMatch =
      req.method === "POST" ? v1Path.match(/^\/v1beta\/models\/([^/:]+):generateContent$/) : null;
    if (generateContentMatch) {
      const gcModel = generateContentMatch[1];
      let isImageCall = IMAGE_MODELS.has(gcModel);
      if (Buffer.isBuffer(req.body) && req.body.length > 0) {
        let parsed: any;
        try {
          parsed = JSON.parse(req.body.toString("utf8"));
        } catch {
          res.status(400).json({ error: { message: "Invalid JSON body for generateContent" } });
          return;
        }
        const sanitized = stripHttpOptions(parsed);
        const modalities =
          sanitized?.generationConfig?.responseModalities ||
          sanitized?.config?.responseModalities ||
          [];
        if (Array.isArray(modalities) && modalities.includes("IMAGE")) {
          isImageCall = true;
        }
        req.body = Buffer.from(JSON.stringify(sanitized), "utf8");
      }

      const guard = checkModelCallGuardrails(req, gcModel, isImageCall);
      if (!guard.ok) {
        res.status(guard.status).json({ error: { message: guard.message } });
        return;
      }
    }

    const apiKey = getServerApiKey();
    if (!apiKey) {
      res.status(503).json({
        error: {
          code: "MISSING_SERVER_GEMINI_KEY",
          message: "Server missing GEMINI_API_KEY",
        },
      });
      return;
    }

    // Ensure gamesmith-v1 is baked on the active project key (and await if this request targets gamesmith-v1)
    const bakeTask = ensureGamesmithBaked(apiKey);
    if (isGamesmithRequest || v1Path === `/v1beta/agents/${CONFIG.GAMESMITH_AGENT}`) {
      await Promise.race([
        bakeTask,
        new Promise<void>((r) => setTimeout(r, 25_000)),
      ]);
    }

    // Forward to upstream
    const queryStr = req.originalUrl.includes("?")
      ? req.originalUrl.slice(req.originalUrl.indexOf("?"))
      : "";
    const upstreamParams = new URLSearchParams(queryStr);
    upstreamParams.delete("selftest");
    const requestedLastEventId = upstreamParams.get("last_event_id");
    const qs = upstreamParams.toString();
    const targetUrl = `${UPSTREAM}${v1Path}${qs ? `?${qs}` : ""}`;

    const outHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP_REQ_HEADERS.has(k.toLowerCase())) continue;
      if (typeof v === "string") outHeaders[k] = v;
      else if (Array.isArray(v)) outHeaders[k] = v.join(", ");
    }
    outHeaders["x-goog-api-key"] = apiKey;

    // For streaming POST /v1beta/interactions, do NOT abort upstream when client socket drops so reconnects succeed
    const upstreamAbort = new AbortController();
    if (!isStreamingCreate) {
      res.on("close", () => {
        if (!res.writableEnded) {
          upstreamAbort.abort();
        }
      });
    }

    try {
      const hasBody = !["GET", "HEAD"].includes(req.method) && Buffer.isBuffer(req.body) && req.body.length > 0;
      const upstreamRes = await fetch(targetUrl, {
        method: req.method,
        headers: outHeaders,
        body: hasBody ? req.body : undefined,
        redirect: "error",
        signal: upstreamAbort.signal,
      });

      if (
        (upstreamRes.status === 404 || upstreamRes.status === 400) &&
        (isGamesmithRequest || v1Path === `/v1beta/agents/${CONFIG.GAMESMITH_AGENT}`)
      ) {
        invalidateGamesmithBakeCache();
        void ensureGamesmithBaked(apiKey);
      }

      const deleteEnvMatch = req.method === "DELETE" ? v1Path.match(/^\/v1beta\/environments\/([A-Za-z0-9_-]{1,128})$/) : null;
      if (deleteEnvMatch && (upstreamRes.ok || upstreamRes.status === 404)) {
        const deletedRaw = deleteEnvMatch[1];
        const deletedClean = deletedRaw.replace(/^environment-/, "");
        ownedEnvironments.remove(deletedRaw);
        ownedEnvironments.remove(deletedClean);
        ownedEnvironments.remove(`environment-${deletedClean}`);
      }

      const contentType = upstreamRes.headers.get("content-type") || "";
      const isInteractionSse =
        upstreamRes.ok &&
        contentType.includes("text/event-stream") &&
        v1Path.startsWith("/v1beta/interactions") &&
        upstreamRes.body;

      if (isInteractionSse && upstreamRes.body) {
        // Normalize SSE frames, populate event_id, support StreamHub + last_event_id resume
        writeSseHeaders(res);

        let hubEntry = null as StreamHubEntry | null;
        const normalizer = new SseNormalizer();
        const reader = upstreamRes.body.getReader();
        const dec = new TextDecoder();
        let buf = "";

        let skippingUntil = !isStreamingCreate ? requestedLastEventId : null;
        let foundLast = !skippingUntil;

        const handleFrames = (frames: NormalizedFrame[]) => {
          for (const frame of frames) {
            if (clientId) {
              recordOwnedIdsFromText(frame.sseText, clientId);
            }
            if (!hubEntry && isStreamingCreate && frame.eventId === "evt_created") {
              const m = frame.sseText.match(/"id"\s*:\s*"(v1_[^"]+)"/);
              if (m) {
                const iid = m[1];
                hubEntry = {
                  interactionId: iid,
                  createdAt: Date.now(),
                  frames: [],
                  done: false,
                  abortController: upstreamAbort,
                  subscribers: new Set(),
                };
                streamHub.set(iid, hubEntry);
              }
            }

            if (hubEntry) {
              hubEntry.frames.push(frame);
              for (const sub of hubEntry.subscribers) {
                sub(frame);
              }
            }

            if (!foundLast) {
              if (frame.eventId === skippingUntil) {
                foundLast = true;
              }
              continue;
            }

            flushRes(res, frame.sseText);
          }
        };

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let sepMatch: RegExpExecArray | null;
            while ((sepMatch = /\r?\n\r?\n/.exec(buf)) !== null) {
              const rawBlock = buf.slice(0, sepMatch.index);
              buf = buf.slice(sepMatch.index + sepMatch[0].length);
              handleFrames(normalizer.processRawBlock(rawBlock));
            }
          }
          buf += dec.decode();
          if (buf.trim()) {
            handleFrames(normalizer.processRawBlock(buf));
          }
          handleFrames(normalizer.flush());
        } catch {
          // Upstream closed or aborted
        } finally {
          if (hubEntry) {
            hubEntry.done = true;
            for (const sub of hubEntry.subscribers) {
              sub(null);
            }
            hubEntry.subscribers.clear();
          }
          if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }

      res.status(upstreamRes.status);

      const isEnvFileGet = req.method === "GET" && /^\/v1beta\/environments\/[^/]+\/files(?:\/|$)/.test(v1Path);
      upstreamRes.headers.forEach((val, key) => {
        const lower = key.toLowerCase();
        if (HOP_RES_HEADERS.has(lower)) return;
        // SECURITY: never mirror the sandbox file's own type/disposition (stored XSS).
        if (isEnvFileGet && (lower === "content-type" || lower === "content-disposition")) return;
        if (lower === "location") {
          const appOrigin = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
          const base = appOrigin ? `${appOrigin}/api/gemini` : "/api/gemini";
          res.setHeader("Location", val.replace(UPSTREAM, base));
          return;
        }
        res.setHeader(key, val);
      });

      if (isEnvFileGet) {
        res.setHeader("Content-Type", safeEnvFileContentType(contentType));
        res.setHeader("Content-Disposition", "attachment");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
        res.setHeader("Cache-Control", "private, no-store");
      }

      if (contentType.includes("text/event-stream")) {
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("X-Accel-Buffering", "no");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();
      }

      if (!upstreamRes.body) {
        res.end();
        return;
      }

      const shouldRecordOwnedIds =
        Boolean(clientId) &&
        upstreamRes.ok &&
        ((req.method === "POST" && v1Path === "/v1beta/interactions") ||
          (req.method === "GET" && /^\/v1beta\/interactions\/[A-Za-z0-9_-]{1,128}$/.test(v1Path)));

      const reader = upstreamRes.body.getReader();
      try {
        if (shouldRecordOwnedIds && !contentType.includes("text/event-stream")) {
          const chunks: Buffer[] = [];
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(Buffer.from(value));
            }
          }
          const fullBuf = Buffer.concat(chunks);
          recordOwnedIdsFromText(fullBuf.toString("utf8"), clientId);
          if (fullBuf.length > 0) {
            flushRes(res, fullBuf);
          }
          res.end();
        } else if (shouldRecordOwnedIds) {
          const dec = new TextDecoder();
          let lineBuf = "";
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              const bufChunk = Buffer.from(value);
              lineBuf += dec.decode(value, { stream: true });
              let nlIdx: number;
              while ((nlIdx = lineBuf.indexOf("\n")) !== -1) {
                const line = lineBuf.slice(0, nlIdx);
                lineBuf = lineBuf.slice(nlIdx + 1);
                recordOwnedIdsFromText(line, clientId);
              }
              flushRes(res, bufChunk);
            }
          }
          lineBuf += dec.decode();
          if (lineBuf.trim()) {
            recordOwnedIdsFromText(lineBuf, clientId);
          }
          res.end();
        } else {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              flushRes(res, Buffer.from(value));
            }
          }
          res.end();
        }
      } catch {
        if (!res.writableEnded) {
          res.end();
        }
      }
    } catch (err: any) {
      if (upstreamAbort.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (!res.headersSent) {
        res.status(502).json({ error: { message: `Upstream error: ${err?.message || String(err)}` } });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return router;
}
