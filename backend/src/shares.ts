import { shareTextLimits, type ShareTextBlock } from "../../shared/share-text";
import type { DirectDownloadTarget } from "./direct-download-paths";
import { encryptLinkPassword, decryptLinkPassword } from "./password-vault";
import { getDateTimeSettings } from "./date-time-settings";
import { verifiedTail } from "./verified-stream";
import { observeTransfer,errorCode,diagnose } from "./transfer-observer";
import { createVisit,getVisit,previousTransferAttempt } from "./visits";
import { readCampaign,validateClientContext,fileType } from "../../shared/telemetry";
import type { VisitorSnapshot } from "../../shared/analytics";
import { Router, type Request, type RequestHandler,type NextFunction,type Response } from "express";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { closeSync, createReadStream, fstatSync, readSync, type Stats } from "node:fs";
import { ZipFile } from "yazl";
import { Readable } from "node:stream";
import {
  createSessionToken,
  hashSessionToken,
  hashPassword,
  verifyPassword,
} from "./auth";
import { normalizeSlug, slugConflict } from "./links";
import { getSlugSettings, suggestSlug } from "./slug-settings";
import {
  DirectoryLimitError,
  privateInboxDirectory,
  listSourceDirectory,
  measureSourceItem,
  openSourceFile,
} from "./storage";
import { parseRange } from "./range";
import { recordEvent, decodeEvent } from "./analytics";
import { GeoIpService } from "./geoip";
import { guestUploadReceipts, receiveUpload } from "./uploads";
import { getUploadSettings } from "./upload-settings";
import { PreviewCache, previewPattern } from "./previews";

type Source = { id: string; name: string; root: string };
type Item = {
  id: string;
  share_id: string;
  source_id: string;
  relative_path: string;
  kind: "file" | "directory";
  root: string;
  source_active: number;
};
function validTextBlocks(value: unknown): value is ShareTextBlock[] {
  return Array.isArray(value) && value.length <= shareTextLimits.blocks && value.every(block =>
    block && typeof block.text === "string" && block.text.trim() &&
    block.text.length <= shareTextLimits.text &&
    (block.title === undefined || (typeof block.title === "string" && block.title.length <= shareTextLimits.title))
  );
}

type Share = {
  text_blocks: string;
  id: string;
  title: string;
  password_hash: string | null;
  expires_at: string | null;
  link_id: string;
  allow_upload: number;
  show_uploads: number;
  upload_received: number;
};
const validPath = (path: string, empty = false) =>
  (empty && path === "") ||
  (!!path &&
    !path.startsWith("/") &&
    !path.includes("\0") &&
    path.split("/").every((p) => p && p !== "." && p !== ".."));
const sameFile = (a: Stats, b: Stats) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs;
function imageContentType(fd: number): string | null {
  const bytes = Buffer.alloc(16);
  const n = readSync(fd, bytes, 0, bytes.length, 0);
  if (n >= 3 && bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (n >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (n >= 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (n >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (n >= 12 && bytes.toString("ascii", 4, 8) === "ftyp" && ["avif", "avis"].includes(bytes.toString("ascii", 8, 12))) return "image/avif";
  return null;
}
function videoContentType(fd: number, path: string): string | null {
  const bytes = Buffer.alloc(16);
  const n = readSync(fd, bytes, 0, bytes.length, 0);
  const ext = path.toLowerCase().split(".").pop();
  if (n >= 12 && bytes.toString("ascii", 4, 8) === "ftyp" && !imageContentType(fd)) {
    if (ext === "mp4" || ext === "m4v") return "video/mp4";
    if (ext === "mov") return "video/quicktime";
  }
  if (n >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    if (ext === "webm") return "video/webm";
    if (ext === "mkv") return "video/x-matroska";
  }
  if (ext === "ogv" && n >= 4 && bytes.toString("ascii", 0, 4) === "OggS") return "video/ogg";
  if (ext === "avi" && n >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "AVI ") return "video/x-msvideo";
  return null;
}

export function sharesRouter(
  db: Database.Database,
  admin: RequestHandler,
  secureCookies: boolean,
  rateLimit: RequestHandler,
  browseLimit: RequestHandler,
  previewCache = new PreviewCache(),
  geoIp = new GeoIpService(),
  passwordKey?: Buffer,
  copyLimit: RequestHandler = (_req, _res, next) => next(),
  uploadRoot?: string,
  uploadLimit: RequestHandler = (_req, _res, next) => next(),
  directDownloadPaths?: ReadonlyMap<string, DirectDownloadTarget>,
) {
  const router = Router();
  const uploadsAvailable = !!uploadRoot && process.platform === "linux";
  const receipts = guestUploadReceipts();
  let activeGuestUploads = 0;
  let activeZips = 0;
  let activeDownloads = 0;
  let activePreviews = 0;
  let activeMeasurements = 0;
  const source = (id: string) =>
    db
      .prepare("SELECT id,name,root FROM sources WHERE id=? AND active=1")
      .get(id) as Source | undefined;
  const find = (slug: string): Share | undefined =>
    db
      .prepare(
        `SELECT s.*, l.id AS link_id FROM links l JOIN shares s ON s.id=l.share_id WHERE (l.slug=? OR (l.case_sensitive=0 AND l.slug=? COLLATE NOCASE)) AND l.active=1 AND l.deleted_at IS NULL AND s.active=1 AND s.deleted_at IS NULL AND (s.expires_at IS NULL OR s.expires_at>?)`,
      )
      .get(slug, slug, new Date().toISOString()) as Share | undefined;
  const items = (shareId: string) => {
    const found = db
      .prepare(
        "SELECT i.*,s.root,s.active AS source_active FROM share_items i JOIN sources s ON s.id=i.source_id WHERE i.share_id=? ORDER BY i.rowid",
      )
      .all(shareId) as Item[];
    if (found.some((i) => !i.source_active))
      throw new Error("Source unavailable");
    return found;
  };
  const granted = (share: Share, cookie?: string) => {
    if (!share.password_hash) return true;
    const token = cookie
      ?.split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith("sharelyze_grant="))
      ?.slice("sharelyze_grant=".length);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    return !!db
      .prepare(
        "SELECT 1 FROM share_grants WHERE token_hash=? AND share_id=? AND expires_at>?",
      )
      .get(hashSessionToken(token), share.id, new Date().toISOString());
  };
  const event = (
    req: Request,
    share: Share,
    type: string,
    itemId?: string,
    filePath?: string,
    details?:Partial<VisitorSnapshot>,
  ) => recordEvent(db,req,{linkId:share.link_id,shareId:share.id,type,itemId,filePath,details},geoIp);
  router.use("/api/public/:slug",(req,res,next) => {
    const category = /\/(preview|view|download|zip|telemetry|uploads)(?:\?|$)/.test(req.url);
    if(category || !["GET","HEAD"].includes(req.method)) {next();return;}
    const share=find(String(req.params.slug));
    if(!share) {next();return;}
    const started=performance.now();
    res.once("finish",() => {
      try {event(req,share,"api_response",undefined,undefined,{quality:{origin:"server",resource:"api",durationMs:performance.now()-started,status:res.statusCode}});}
      catch {console.error("ShareLyze: response analytics result could not be persisted.");}
    });
    next();
  });
  router.get("/api/sources", admin, (_req, res) => {
    res.json({
      sources: db
        .prepare("SELECT id,name FROM sources WHERE active=1 ORDER BY name")
        .all(),
    });
  });
  router.get("/api/sources/:id/browse", admin, (req, res) => {
    const s = source(String(req.params.id));
    const path = typeof req.query.path === "string" ? req.query.path : "";
    if (!s || !validPath(path, true)) {
      res.status(400).json({ error: "Invalid source or path" });
      return;
    }
    try {
      res.json({ entries: listSourceDirectory(s.root, path) });
    } catch (error) {
      res.status(error instanceof DirectoryLimitError ? 413 : 404).json({
        error:
          error instanceof DirectoryLimitError
            ? "Directory contains too many entries"
            : "Directory unavailable",
      });
    }
  });
  router.get("/api/sources/:id/size", admin, async (req, res) => {
    const s = source(String(req.params.id));
    const path = typeof req.query.path === "string" ? req.query.path : "";
    const kind = req.query.kind;
    if (!s || (kind !== "file" && kind !== "directory") || !validPath(path, kind === "directory")) {
      res.status(400).json({ error: "Invalid source or path" }); return;
    }
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    try { res.json(await measureSourceItem(s.root, path, kind, controller.signal)); }
    catch (error) { if (!res.destroyed) res.status(error instanceof DirectoryLimitError ? 413 : 404).json({ error: "Size unavailable" }); }
  });
  router.get("/api/shares", admin, (_req, res) => {
    res.json({
      shares: db
        .prepare(
          "SELECT s.id,s.title,s.description,s.text_blocks,s.active,s.allow_upload,s.show_uploads,s.upload_received,s.expires_at,s.password_hash IS NOT NULL AS has_password,s.password_encrypted IS NOT NULL AS has_copyable_password,s.created_at,l.slug,CASE (SELECT count(*) FROM share_items i WHERE i.share_id=s.id) WHEN 0 THEN CASE WHEN s.allow_upload=0 AND s.text_blocks!='[]' THEN 'text' ELSE 'inbox' END WHEN 1 THEN (SELECT i.kind FROM share_items i WHERE i.share_id=s.id LIMIT 1) ELSE 'multiple' END AS content_kind FROM shares s JOIN links l ON l.share_id=s.id WHERE s.deleted_at IS NULL ORDER BY s.created_at DESC",
        )
        .all(),
    });
  });
  router.get("/api/shares/:id/items", admin, (req, res) => {
    if (!db.prepare("SELECT 1 FROM shares WHERE id=? AND deleted_at IS NULL").get(req.params.id)) {
      res.sendStatus(404);
      return;
    }
    res.json(db.prepare(
      "SELECT source_id AS sourceId, relative_path AS path, kind FROM share_items WHERE share_id=? ORDER BY rowid",
    ).all(req.params.id));
  });

  router.post("/api/shares/:id/password", admin, copyLimit, (req, res) => {
    const row = db.prepare("SELECT password_hash,password_encrypted FROM shares WHERE id=? AND deleted_at IS NULL").get(req.params.id) as {password_hash:string|null;password_encrypted:string|null}|undefined;
    if (!row?.password_hash) { res.sendStatus(404); return; }
    if (!row.password_encrypted || !passwordKey) { res.status(409).json({code:"PASSWORD_NOT_COPYABLE"}); return; }
    try { res.json({password:decryptLinkPassword(row.password_encrypted,passwordKey,String(req.params.id))}); }
    catch { res.status(409).json({code:"PASSWORD_NOT_COPYABLE"}); }
  });
  router.get("/api/analytics", admin, (_req, res) => {
    res.json({
      recent: db.prepare("SELECT e.*,l.slug FROM events e LEFT JOIN links l ON l.id=e.link_id ORDER BY e.id DESC LIMIT 200").all().map(decodeEvent),
      totals: db
        .prepare(
          "SELECT type, count(*) AS count FROM events GROUP BY type ORDER BY type",
        )
        .all(),
      links: db
        .prepare(
          "SELECT l.slug,e.type,count(*) AS count FROM events e JOIN links l ON l.id=e.link_id GROUP BY l.id,e.type ORDER BY l.slug,e.type",
        )
        .all(),
      daily: db
        .prepare(
          "SELECT substr(created_at,1,10) AS day,type,count(*) AS count FROM events GROUP BY day,type ORDER BY day DESC LIMIT 300",
        )
        .all(),
      dailyByLink: db
        .prepare(
          "SELECT l.slug,substr(e.created_at,1,10) AS day,e.type,count(*) AS count FROM events e JOIN links l ON l.id=e.link_id GROUP BY l.id,day,e.type ORDER BY day DESC LIMIT 1000",
        )
        .all(),
      files: db
        .prepare(
          "SELECT l.slug,l.slug AS title,i.relative_path,e.file_path,count(*) AS count FROM events e JOIN share_items i ON i.id=e.item_id JOIN shares s ON s.id=e.share_id JOIN links l ON l.id=e.link_id WHERE e.type='download_start' GROUP BY e.link_id,e.share_id,e.item_id,e.file_path ORDER BY count DESC LIMIT 100",
        )
        .all(),
    });
  });
  router.post("/api/shares", admin, async (req, res) => {
    const { title, slug, password, expiresAt, description, allowUpload, showUploads } = req.body ?? {};
    const textBlocks = req.body?.textBlocks ?? [];
    const selected = req.body?.items ?? [];
    if (
      (title !== undefined && (typeof title !== "string" || !title.trim() || title.length > 150)) ||
      (description !== undefined && (typeof description !== "string" || description.length > 2000)) ||
      !Array.isArray(selected) ||
      (!validTextBlocks(textBlocks)) ||
      (!selected.length && !textBlocks.length && allowUpload !== true) ||
      (allowUpload !== undefined && typeof allowUpload !== "boolean") ||
      (showUploads !== undefined && typeof showUploads !== "boolean") ||
      selected.length > 500 ||
      (slug !== undefined && typeof slug !== "string") ||
      (password !== undefined &&
        (typeof password !== "string" ||
          password.length < 12 ||
          Buffer.byteLength(password) > 1024)) ||
      (expiresAt != null &&
        (typeof expiresAt !== "string" ||
          !Number.isFinite(Date.parse(expiresAt)) ||
          Date.parse(expiresAt) <= Date.now()))
    ) {
      res.status(400).json({ error: "Invalid share" });
      return;
    }
    let short: string;
    try {
      short = slug ? normalizeSlug(slug, true) : suggestSlug(db);
    } catch {
      res.status(400).json({ error: "Invalid slug" });
      return;
    }
    for (const entry of selected) {
      if (
        !entry ||
        typeof entry.sourceId !== "string" ||
        typeof entry.path !== "string" ||
        !validPath(entry.path, true) ||
        !["file", "directory"].includes(entry.kind) ||
        (entry.kind === "file" && !entry.path)
      ) {
        res.status(400).json({ error: "Invalid selection" });
        return;
      }
      const s = source(entry.sourceId);
      if (!s) {
        res.status(400).json({ error: "Invalid source" });
        return;
      }
      try {
        if (entry.kind === "file") {
          const fd = openSourceFile(s.root, entry.path);
          closeSync(fd);
        } else listSourceDirectory(s.root, entry.path);
      } catch {
        res.status(400).json({ error: "Selection unavailable" });
        return;
      }
    }
    const id = randomUUID(),
      linkId = randomUUID(),
      hash = password ? await hashPassword(password) : null;
    try {
      db.transaction(() => {
        db.prepare(
          "INSERT INTO shares(id,title,password_hash,expires_at,created_at,description,password_encrypted,allow_upload,show_uploads,text_blocks) VALUES (?,?,?,?,?,?,?,?,?,?)",
        ).run(
          id,
          title?.trim() || short,
          hash,
          expiresAt ? new Date(expiresAt).toISOString() : null,
          new Date().toISOString(),
          description?.trim() || null,
          password && passwordKey ? encryptLinkPassword(password,passwordKey,id) : null,
          allowUpload ? 1 : 0,
          showUploads ? 1 : 0,
          JSON.stringify(textBlocks),
        );
        const insert = db.prepare(
          "INSERT INTO share_items(id,share_id,source_id,relative_path,kind) VALUES (?,?,?,?,?)",
        );
        for (const item of selected)
          insert.run(randomUUID(), id, item.sourceId, item.path, item.kind);
        db.prepare(
          "INSERT INTO links(id,slug,share_id,created_at,case_sensitive) VALUES (?,?,?,?,?)",
        ).run(linkId, short, id, new Date().toISOString(), getSlugSettings(db).caseSensitive ? 1 : 0);
      })();
    } catch (e) {
      if (
        e instanceof Error &&
        e.message.includes("links.slug")
      ) {
        res.status(409).json(slugConflict(db, short));
        return;
      }
      throw e;
    }
    void previewCache.warm(db);
    res.status(201).json({ id, slug: short });
  });
  router.delete("/api/shares/:id", admin, (req,res) => {
    db.transaction(() => {
      const timestamp = new Date().toISOString();
      const changed = db.prepare("UPDATE shares SET deleted_at=? WHERE id=? AND deleted_at IS NULL").run(timestamp,req.params.id);
      if (!changed.changes) {res.sendStatus(404);return;}
      db.prepare("UPDATE links SET deleted_at=? WHERE share_id=?").run(timestamp,req.params.id);
      db.prepare("DELETE FROM share_grants WHERE share_id=?").run(req.params.id);
      db.prepare("DELETE FROM public_visits WHERE share_id=?").run(req.params.id);
      res.json({ok:true});
    })();
  });
  router.patch("/api/shares/:id", admin, async (req, res) => {
    const old = db
      .prepare("SELECT * FROM shares WHERE id=? AND deleted_at IS NULL")
      .get(req.params.id) as
      | {
          title: string;
          active: number;
          expires_at: string | null;
          password_hash: string | null;
        }
      | undefined;
    if (!old) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const { active, title, expiresAt, password, slug, description, allowUpload, showUploads } = req.body ?? {};
    const selected = req.body?.items;
    const textBlocks = req.body?.textBlocks;
    if (
      (allowUpload !== undefined && typeof allowUpload !== "boolean") ||
      (showUploads !== undefined && typeof showUploads !== "boolean") ||
      (description !== undefined && (typeof description !== "string" || description.length > 2000)) ||
      (textBlocks !== undefined && !validTextBlocks(textBlocks)) ||
      (active !== undefined && typeof active !== "boolean") ||
      (title !== undefined &&
        (typeof title !== "string" || !title.trim() || title.length > 150)) ||
      (expiresAt !== undefined &&
        expiresAt !== null &&
        (typeof expiresAt !== "string" ||
          !Number.isFinite(Date.parse(expiresAt)) ||
          Date.parse(expiresAt) <= Date.now())) ||
      (password !== undefined &&
        password !== null &&
        (typeof password !== "string" ||
          password.length < 12 ||
          Buffer.byteLength(password) > 1024)) ||
      (slug !== undefined && typeof slug !== "string")
    ) {
      res.status(400).json({ error: "Invalid share" });
      return;
    }
    let normalized: string | undefined;
    try {
      normalized = slug === undefined ? undefined : normalizeSlug(slug, true);
    } catch {
      res.status(400).json({ error: "Invalid slug" });
      return;
    }
    if (selected !== undefined) {
      if (
        !Array.isArray(selected) ||
        selected.length > 500
      ) {
        res.status(400).json({ error: "Invalid selection" });
        return;
      }
      for (const entry of selected) {
        if (
          !entry ||
          typeof entry.sourceId !== "string" ||
          typeof entry.path !== "string" ||
          !validPath(entry.path, true) ||
          !["file", "directory"].includes(entry.kind) ||
          (entry.kind === "file" && !entry.path)
        ) {
          res.status(400).json({ error: "Invalid selection" });
          return;
        }
        const s = source(entry.sourceId);
        if (!s) {
          res.status(400).json({ error: "Invalid source" });
          return;
        }
        try {
          if (entry.kind === "file") {
            const fd = openSourceFile(s.root, entry.path);
            closeSync(fd);
          } else listSourceDirectory(s.root, entry.path);
        } catch {
          res.status(400).json({ error: "Selection unavailable" });
          return;
        }
      }
    }
    const hash =
      password === undefined
        ? old.password_hash
        : password === null
          ? null
          : await hashPassword(password);
    const current = db.prepare("SELECT allow_upload FROM shares WHERE id=? AND deleted_at IS NULL").get(req.params.id) as {allow_upload:number} | undefined;
    if (!current) { res.sendStatus(404); return; }
    if (selected?.length === 0 && !(allowUpload ?? !!current.allow_upload)) {
      res.status(400).json({error:"Invalid selection"});
      return;
    }
    try {
      db.transaction(() => {
        db.prepare(
          "UPDATE shares SET title=?,active=?,expires_at=?,password_hash=?,description=COALESCE(?,description),allow_upload=COALESCE(?,allow_upload),show_uploads=COALESCE(?,show_uploads),text_blocks=COALESCE(?,text_blocks) WHERE id=?",
        ).run(
          title === undefined ? old.title : title.trim(),
          active === undefined ? old.active : active ? 1 : 0,
          expiresAt === undefined
            ? old.expires_at
            : expiresAt === null
              ? null
              : new Date(expiresAt).toISOString(),
          hash,
          description === undefined ? null : description.trim(),
          allowUpload === undefined ? null : Number(allowUpload),
          showUploads === undefined ? null : Number(showUploads),
          textBlocks === undefined ? null : JSON.stringify(textBlocks),
          req.params.id,
        );
        if (normalized !== undefined)
          db.prepare("UPDATE links SET slug=? WHERE share_id=?").run(
            normalized,
            req.params.id,
          );
        if (password !== undefined)
          db.prepare("UPDATE shares SET password_encrypted=? WHERE id=?").run(password && passwordKey ? encryptLinkPassword(password,passwordKey,String(req.params.id)) : null, req.params.id);
        if (password !== undefined)
          db.prepare("DELETE FROM share_grants WHERE share_id=?").run(
            req.params.id,
          );
        if (selected !== undefined) {
          const existing = db
            .prepare(
              "SELECT id,source_id,relative_path,kind FROM share_items WHERE share_id=?",
            )
            .all(req.params.id) as {
            id: string;
            source_id: string;
            relative_path: string;
            kind: string;
          }[];
          const keep = new Set<string>();
          const insert = db.prepare(
            "INSERT INTO share_items(id,share_id,source_id,relative_path,kind) VALUES (?,?,?,?,?)",
          );
          for (const item of selected) {
            const match = existing.find(
              (x) =>
                !keep.has(x.id) &&
                x.source_id === item.sourceId &&
                x.relative_path === item.path &&
                x.kind === item.kind,
            );
            if (match) keep.add(match.id);
            else
              insert.run(
                randomUUID(),
                req.params.id,
                item.sourceId,
                item.path,
                item.kind,
              );
          }
          const del = db.prepare("DELETE FROM share_items WHERE id=?");
          for (const item of existing) if (!keep.has(item.id)) del.run(item.id);
        }
      })();
    } catch (e) {
      if (
        e instanceof Error &&
        e.message.includes("links.slug")
      ) {
        res.status(409).json(slugConflict(db, normalized ?? ""));
        return;
      }
      throw e;
    }
    void previewCache.warm(db);
    res.json({ ok: true });
  });
  router.post("/api/public/:slug/unlock", rateLimit, async (req, res) => {
    const share = find(String(req.params.slug));
    if (!share || !share.password_hash) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (
      typeof req.body?.password !== "string" ||
      !(await verifyPassword(req.body.password, share.password_hash))
    ) {
      event(req,share,"unlock_failed");
      res.status(401).json({ error: "Invalid password" });
      return;
    }
    const current = find(String(req.params.slug));
    if (!current || current.password_hash !== share.password_hash) {res.sendStatus(404);return;}
    const token = createSessionToken(),
      expires = new Date(Date.now() + 60 * 60 * 1000);
    db.prepare("DELETE FROM share_grants WHERE expires_at<=?").run(
      new Date().toISOString(),
    );
    db.prepare(
      "INSERT INTO share_grants(token_hash,share_id,expires_at) VALUES (?,?,?)",
    ).run(hashSessionToken(token), share.id, expires.toISOString());
    res.cookie("sharelyze_grant", token, {
      httpOnly: true,
      secure: secureCookies,
      sameSite: "strict",
      path: "/",
      expires,
    });
    res.json({ ok: true });
  });
  router.post("/api/public/:slug/telemetry",browseLimit,(req,res) => {
    const share=find(String(req.params.slug));
    if(!share) {res.sendStatus(404);return;}
    const visit=getVisit(db,req,share.link_id);
    if(!visit) {res.sendStatus(403);return;}
    if(visit.reports>=200) {res.sendStatus(429);return;}
    const body=req.body;
    let client,details:Partial<VisitorSnapshot>,type:string,reportItemId:string|undefined,reportPath:string|undefined;
    try {
      client=validateClientContext(body?.client);
      details={client};
      if(body.kind==="context") type="client_context";
      else if(body.kind==="view_change") type="view_change";
      else if(["navigation","resource","resource_error"].includes(body.kind)) {
        let extension="unknown";
        if(body.itemId!==undefined) {
          if(!granted(share,req.headers.cookie) || typeof body.itemId!=="string" || typeof (body.path ?? "")!=="string") throw new Error();
          const item=resolveItem(share,body.itemId,body.path || "");
          if(!item) throw new Error();
          extension=fileType(item.path);reportItemId=item.item.id;reportPath=body.path || "";
        }
        if(body.kind==="resource_error") {
          if(!["preview","media","download"].includes(body.resource)) throw new Error();
          type="client_error";details.diagnostic=diagnose("browser_load_error");details.fileType=extension;details.resource=body.resource;
        } else {
          const finite=(n:unknown,max:number) => typeof n==="number" && Number.isFinite(n) && n>=0 && n<=max;
          const value=body.timing;
          if(!value || !finite(value.durationMs,86400000) || (value.ttfbMs!==undefined && !finite(value.ttfbMs,86400000)) || !Number.isInteger(value.status) || (value.status!==0 && (value.status<100 || value.status>599))) throw new Error();
          if(body.kind==="resource" && !["api","preview","media"].includes(body.resource)) throw new Error();
          type=body.kind==="navigation" ? "page_performance" : "resource_performance";
          details.quality={origin:"browser",resource:body.kind==="navigation" ? "navigation" : body.resource,durationMs:value.durationMs,...(value.ttfbMs!==undefined ? {ttfbMs:value.ttfbMs} : {}),status:value.status,fileType:extension};
          if(value.domReadyMs!==undefined) {if(!finite(value.domReadyMs,86400000)) throw new Error();details.quality.domReadyMs=value.domReadyMs;}
          if(value.transferBytes!==undefined) {if(!finite(value.transferBytes,1e12)) throw new Error();details.quality.transferBytes=value.transferBytes;}
        }
      } else throw new Error();
    } catch {res.status(400).json({error:"Invalid telemetry"});return;}
    db.transaction(() => {
      if(!visit.client_json || body.kind==="context" || body.kind==="view_change") db.prepare("UPDATE public_visits SET client_json=? WHERE id=?").run(JSON.stringify(client),visit.id);
      db.prepare("UPDATE public_visits SET reports=reports+1 WHERE id=?").run(visit.id);
      // Only add clearly identified browser context to this visit's initial view, never overwrite passive facts.
      if(!visit.client_json && visit.event_id) db.prepare("UPDATE events SET details_json=json_set(details_json,'$.client',json(?)) WHERE id=?").run(JSON.stringify(client),visit.event_id);
      event(req,share,type,reportItemId,reportPath,details);
    })();
    res.status(202).json({ok:true});
  });
  router.put("/api/public/:slug/upload", uploadLimit, async (req, res, next) => {
    const slug = String(req.params.slug);
    const cookie = req.headers.cookie;
    const share = find(slug);
    if (!uploadsAvailable || !uploadRoot || !share?.allow_upload || !granted(share, cookie)) {
      res.sendStatus(404);
      return;
    }
    if (activeGuestUploads >= 8) { res.sendStatus(503); return; }
    activeGuestUploads++;
    try {
      await receiveUpload(join(uploadRoot, privateInboxDirectory), db, share.id, {
        authorized: () => {
          const current = find(slug);
          return !!current?.allow_upload && current.id === share.id && granted(current, cookie);
        },
        received: (name, path) => {
          db.prepare("UPDATE shares SET upload_received=1 WHERE id=? AND upload_received=0").run(share.id);
          return receipts.issue(share.id, name, path);
        },
      })(req, res, next);
    } finally { activeGuestUploads--; }
  });
  router.delete("/api/public/:slug/upload", uploadLimit, (req, res) => {
    const share = find(String(req.params.slug));
    const receipt = req.body?.receipt;
    if (!uploadsAvailable || !uploadRoot || !share?.allow_upload || !granted(share, req.headers.cookie)
      || typeof receipt !== "string" || receipt.length !== 36) {
      res.sendStatus(404);
      return;
    }
    const removed = receipts.remove(join(uploadRoot, privateInboxDirectory), share.id, receipt);
    if (!removed) {
      res.sendStatus(404);
      return;
    }
    if (removed.empty) db.prepare("UPDATE shares SET upload_received=0 WHERE id=?").run(share.id);
    res.sendStatus(204);
  });
  router.get("/api/public/:slug/uploads", browseLimit, (req, res) => {
    const share = find(String(req.params.slug));
    if (!uploadsAvailable || !uploadRoot || !share?.allow_upload || !share.show_uploads || !granted(share, req.headers.cookie)) {
      res.sendStatus(404);
      return;
    }
    const files: string[] = [];
    if (!share.upload_received) { res.json({ files }); return; }
    const root = join(uploadRoot, privateInboxDirectory);
    let remaining = 10000;
    function list(path: string, prefix: string, depth = 0) {
      if (depth > 32) throw new DirectoryLimitError("Inbox is too deeply nested");
      for (const entry of listSourceDirectory(root, path, remaining)) {
        if (--remaining < 0) throw new DirectoryLimitError("Too many inbox entries");
        const relative = prefix + entry.name;
        if (entry.kind === "directory") list(`${path}/${entry.name}`, `${relative}/`, depth + 1);
        else files.push(relative);
      }
    }
    try {
      list(share.id, "");
      res.json({ files });
    } catch (error) {
      res.sendStatus(error instanceof DirectoryLimitError ? 413 : 404);
    }
  });
  router.get("/api/public/:slug", (req, res) => {
    const share = find(String(req.params.slug));
    if (!share) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const visit=createVisit(db,share.link_id,share.id,readCampaign(req.query));
    req.headers["x-sharelyze-visit"]=visit.token;
    const viewEvent=event(req, share, "view");
    db.prepare("UPDATE public_visits SET event_id=? WHERE id=?").run(Number(viewEvent.lastInsertRowid),visit.id);
    if (!granted(share, req.headers.cookie)) {
      res.json({ locked: true,telemetry:visit.token });
      return;
    }
    res.json({
      locked: false,
      telemetry:visit.token,
      title: String(req.params.slug),
      textBlocks: JSON.parse(share.text_blocks),
      ...(share.expires_at ? { expiresAt: share.expires_at, guestTimeFormat: getDateTimeSettings(db).guestTimeFormat } : {}),
      upload: uploadsAvailable && share.allow_upload ? { filter: getUploadSettings(db), showUploads: !!share.show_uploads } : null,
      items: items(share.id).map((i) => ({
        id: i.id,
        name: i.relative_path
          ? basename(i.relative_path)
          : source(i.source_id)?.name,
        kind: i.kind,
      })),
    });
  });
  function resolveItem(share: Share, itemId: string, subpath: string) {
    const item = items(share.id).find((i) => i.id === itemId);
    if (!item || !validPath(subpath, true) || (item.kind === "file" && subpath))
      return null;
    const path = [item.relative_path, subpath].filter(Boolean).join("/");
    return { item, path };
  }
  router.get("/api/public/:slug/items/:itemId", browseLimit, (req, res) => {
    const share = find(String(req.params.slug));
    if (!share || !granted(share, req.headers.cookie)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const sub = typeof req.query.path === "string" ? req.query.path : "";
    const target = resolveItem(share, String(req.params.itemId), sub);
    if (!target || target.item.kind !== "directory") {
      res.status(404).json({ error: "Not found" });
      return;
    }
    try {
      res.json({ entries: listSourceDirectory(target.item.root, target.path) });
    } catch (error) {
      res.status(error instanceof DirectoryLimitError ? 413 : 404).json({
        error:
          error instanceof DirectoryLimitError
            ? "Directory contains too many entries"
            : "Not found",
      });
    }
  });
  router.get("/api/public/:slug/items/:itemId/size", async (req, res) => {
    const share = find(String(req.params.slug));
    if (!share || !granted(share, req.headers.cookie)) { res.sendStatus(404); return; }
    const sub = typeof req.query.path === "string" ? req.query.path : "";
    const target = resolveItem(share, String(req.params.itemId), sub);
    if (!target || (sub && target.item.kind !== "directory")) { res.sendStatus(404); return; }
    const kind = req.query.kind;
    if (kind !== "file" && kind !== "directory") { res.sendStatus(400); return; }
    if (!sub && kind !== target.item.kind) { res.sendStatus(404); return; }
    if (activeMeasurements >= 8) { res.set("Retry-After", "2").sendStatus(503); return; }
    const controller = new AbortController();
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    activeMeasurements++;
    try { res.json(await measureSourceItem(target.item.root, target.path, kind, controller.signal)); }
    catch (error) { if (!res.destroyed) res.sendStatus(error instanceof DirectoryLimitError ? 413 : 404); }
    finally { activeMeasurements--; }
  });
  router.get("/api/public/:slug/items/:itemId/preview", async (req, res) => {
    const share = find(String(req.params.slug));
    if (!share || !granted(share, req.headers.cookie)) { res.sendStatus(404); return; }
    let resourceType="unknown";
    let resourceItemId:string|undefined,resourcePath:string|undefined;
    const transfer=observeTransfer(req,res,"preview",resourceType,(type,metrics,diagnostic) => event(req,share,type,resourceItemId,resourcePath,{transfer:{...metrics,fileType:resourceType},...(diagnostic ? {diagnostic} : {}),fileType:resourceType,resource:metrics.kind,...(metrics.outcome!=="started" ? {quality:{origin:"server",resource:metrics.kind,durationMs:metrics.durationMs,status:metrics.status,fileType:resourceType}} : {})}));
    const sub = typeof req.query.path === "string" ? req.query.path : "";
    const target = resolveItem(share, String(req.params.itemId), sub);
    if(target) {resourceType=fileType(target.path);resourceItemId=target.item.id;resourcePath=sub;}
    if (!target || !previewPattern.test(target.path)) {if(target) transfer.fail("unsupported_format");res.sendStatus(404);return;}
    if (activePreviews >= 32) {res.set("Retry-After","5").sendStatus(503);return;}
    activePreviews++;
    try {
      const buffer = await previewCache.get(target.item.root,target.path);
      // Recheck after background work: a share may have been deleted meanwhile.
      const current = find(String(req.params.slug));
      if (!current || !granted(current,req.headers.cookie)) {res.sendStatus(404);return;}
      if (!res.destroyed) {transfer.buffered(buffer.length);res.type("image/jpeg").set("Content-Security-Policy","default-src 'none'; sandbox").send(buffer);}
    } catch(error) {transfer.failure(error,"render_failed");if (!res.destroyed) res.sendStatus(404);}
    finally {activePreviews--;}
  });
  router.get("/api/public/:slug/items/:itemId/view", async (req, res) => {
    const share = find(String(req.params.slug));
    if (!share || !granted(share, req.headers.cookie)) { res.sendStatus(404); return; }
    let resourceType="unknown";
    let resourceItemId:string|undefined,resourcePath:string|undefined;
    const transfer=observeTransfer(req,res,"media",resourceType,(type,metrics,diagnostic) => event(req,share,type,resourceItemId,resourcePath,{transfer:{...metrics,fileType:resourceType},...(diagnostic ? {diagnostic} : {}),fileType:resourceType,resource:metrics.kind,...(metrics.outcome!=="started" ? {quality:{origin:"server",resource:metrics.kind,durationMs:metrics.durationMs,status:metrics.status,fileType:resourceType}} : {})}));
    const sub = typeof req.query.path === "string" ? req.query.path : "";
    const target = resolveItem(share, String(req.params.itemId), sub);
    if(target) {resourceType=fileType(target.path);resourceItemId=target.item.id;resourcePath=sub;}
    if (target && previewPattern.test(target.path) && !/\.(jpe?g|png|webp|gif|avif)$/i.test(target.path)) {
      try {
        const output = await previewCache.get(target.item.root,target.path);
        const current = find(String(req.params.slug));
        if (!current || !granted(current,req.headers.cookie)) {res.sendStatus(404);return;}
        transfer.buffered(output.length);
        res.type("image/jpeg").set("Content-Security-Policy","default-src 'none'; sandbox").send(output);
      } catch(error) {transfer.failure(error,"render_failed");res.sendStatus(404);}
      return;
    }
    if (!target || !/\.(jpe?g|png|webp|gif|avif|mp4|m4v|mov|webm|mkv|ogv|avi)$/i.test(target.path)) { res.sendStatus(404); return; }
    if (activeDownloads >= 32) { res.set("Retry-After", "5").sendStatus(503); return; }
    let fd: number;
    try { fd = openSourceFile(target.item.root, target.path); } catch(error) {transfer.failure(error);res.sendStatus(404);return;}
    let type: string | null;
    let size: number;
    let stat: Stats;
    try { type = imageContentType(fd) || videoContentType(fd, target.path); stat = fstatSync(fd); size = stat.size; } catch { closeSync(fd); res.sendStatus(404); return; }
    if (!type) {transfer.fail("unsupported_format");closeSync(fd);res.sendStatus(404);return;}
    const etag = `"${stat.dev.toString(16)}-${stat.ino.toString(16)}-${size.toString(16)}-${stat.mtimeMs.toString(16)}-${stat.ctimeMs.toString(16)}"`;
    const header = req.get("range"), ifRange = req.get("if-range");
    const range = header && (!ifRange || ifRange === etag) ? parseRange(header, size) : null;
    if (header && (!ifRange || ifRange === etag) && !range) { closeSync(fd); res.set("Content-Range", `bytes */${size}`).status(416).end(); return; }
    res.set({ "Content-Type": type, "Content-Length": String(range ? range.end - range.start + 1 : size), "Content-Disposition": "inline", "Content-Security-Policy": "default-src 'none'; sandbox", "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes", ETag: etag });
    if (range) res.status(206).set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    if (req.method === "HEAD") { closeSync(fd); res.end(); return; }
    activeDownloads++;
    const stream = createReadStream("", {fd, autoClose:true, ...(range ? {start:range.start, end:range.end} : {})});
    transfer.expected(range ? range.end-range.start+1 : size);transfer.range(!!range);
    stream.on("error",error => {transfer.failure(error);res.destroy();});
    res.on("close", () => { activeDownloads--; stream.destroy(); });
    stream.pipe(transfer.meter).pipe(res);
  });
  function sendDownload(req: Request, res: Response, slug: string, itemId: string, sub: string, fileOnly = false) {
    const share = find(slug);
    if (!share || !granted(share, req.headers.cookie)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    let resourceType="unknown";
    let resourceItemId:string|undefined,resourcePath:string|undefined;
    const transfer=observeTransfer(req,res,"download",resourceType,(type,metrics,diagnostic) => event(req,share,type,resourceItemId,resourcePath,{transfer:{...metrics,fileType:resourceType},...(diagnostic ? {diagnostic} : {}),fileType:resourceType,resource:metrics.kind,...(metrics.outcome!=="started" ? {quality:{origin:"server",resource:metrics.kind,durationMs:metrics.durationMs,status:metrics.status,fileType:resourceType}} : {})}));
    const target = resolveItem(share, itemId, sub);
    if(target) {resourceType=fileType(target.path);resourceItemId=target.item.id;resourcePath=sub;}
    if (!target || (fileOnly && target.item.kind !== "file")) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (req.method !== "HEAD" && activeDownloads >= 32) {
      res
        .status(503)
        .set("Retry-After", "5")
        .json({ error: "Download capacity reached; try again later" });
      return;
    }
    let fd: number;
    try {
      fd = openSourceFile(target.item.root, target.path);
    } catch(error) {
      transfer.failure(error);
      res.status(404).json({ error: "Not found" });
      return;
    }
    let stat;
    try {
      stat = fstatSync(fd);
    } catch {
      closeSync(fd);
      res.status(404).json({ error: "Not found" });
      return;
    }
    // Keep sub-second timestamp precision so same-size replacements made in
    // the same second are less likely to reuse a validator for old bytes.
    const etag = `"${stat.dev.toString(16)}-${stat.ino.toString(16)}-${stat.size.toString(16)}-${stat.mtimeMs.toString(16)}-${stat.ctimeMs.toString(16)}"`;
    res.set({
      "Accept-Ranges": "bytes",
      ETag: etag,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(basename(target.path)).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())}`,
    });
    const header = req.get("range");
    const ifRange = req.get("if-range");
    const range =
      header && (!ifRange || ifRange === etag)
        ? parseRange(header, stat.size)
        : null;
    if (header && (!ifRange || ifRange === etag) && !range) {
      closeSync(fd);
      res.set("Content-Range", `bytes */${stat.size}`).status(416).end();
      return;
    }
    if (range) {
      res.status(206).set({
        "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`,
        "Content-Length": String(range.end - range.start + 1),
      });
    } else res.set("Content-Length", String(stat.size));
    if (req.method === "HEAD") {
      closeSync(fd);
      res.end();
      return;
    }
    try {
      transfer.expected(range ? range.end-range.start+1 : stat.size);
      transfer.range(!!range);
      transfer.retry(previousTransferAttempt(db,req,share.link_id,target.item.id,sub,"download"));
      transfer.start();
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    activeDownloads++;
    const stream = createReadStream("", {
      fd,
      autoClose: true,
      highWaterMark: 64 * 1024,
      ...(range ? { start: range.start, end: range.end } : {}),
    });
    const verified = verifiedTail(() => {
      try {
        if (sameFile(fstatSync(fd), stat)) return;
      } catch { /* A closed/unavailable descriptor cannot establish integrity. */ }
      throw new Error("Source changed");
    });
    const fail = (error: Error) => {
      transfer.failure(error);
      if (!res.destroyed) res.destroy();
    };
    stream.on("error", fail);
    verified.on("error", fail);
    res.on("close", () => {
      activeDownloads--;
      stream.destroy();
      verified.destroy();
    });
    stream.pipe(verified).pipe(transfer.meter).pipe(res);
  }

  router.get("/api/public/:slug/items/:itemId/download", (req, res) => {
    const sub = typeof req.query.path === "string" ? req.query.path : "";
    sendDownload(req, res, req.params.slug, req.params.itemId, sub);
  });
  if (directDownloadPaths?.size) {
    router.get([...directDownloadPaths.keys()], (req, res, next) => {
      const target = directDownloadPaths.get(req.path);
      if (!target) { next(); return; }
      sendDownload(req, res, target.slug, target.itemId, "", true);
    });
  }
  const sendZip: RequestHandler = (req, res) => {
    const inboxId = req.params.id;
    const inbox = inboxId ? db.prepare(`SELECT s.*, l.id AS link_id FROM shares s JOIN links l ON l.share_id=s.id
      WHERE s.id=? AND s.deleted_at IS NULL AND s.upload_received=1`).get(inboxId) as Share | undefined : undefined;
    if (req.method === "HEAD") {
      res.status(405).set("Allow", "GET").end();
      return;
    }
    const share = inboxId ? inbox : find(String(req.params.slug));
    if (!share || (inboxId ? !uploadRoot : !granted(share, req.headers.cookie))) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    let zipItemId:string|undefined,zipPath:string|undefined;
    const transfer = observeTransfer(req, res, "zip", "zip", (type, metrics, diagnostic) => {
      if (inboxId) return;
      event(req, share, type, zipItemId, zipPath, {
        transfer: metrics, ...(diagnostic ? { diagnostic } : {}), fileType: "zip", resource: "zip",
        ...(metrics.outcome !== "started" ? { quality: { origin: "server", resource: "zip", durationMs: metrics.durationMs, status: metrics.status, fileType: "zip" } } : {}),
      });
    });
    const sub = typeof req.query.path === "string" ? req.query.path : "";
    const selected = req.params.itemId ? resolveItem(share, String(req.params.itemId), sub) : null;
    if(selected) {zipItemId=selected.item.id;zipPath=sub;}
    if ((req.params.itemId && (!selected || selected.item.kind !== "directory")) || (!req.params.itemId && sub)) { res.sendStatus(404); return; }
    if (!inboxId && !req.params.itemId && !db.prepare("SELECT 1 FROM share_items WHERE share_id=? LIMIT 1").get(share.id)) {
      res.sendStatus(404);
      return;
    }
    if (activeZips >= 3) {
      res
        .status(503)
        .json({ error: "Archive capacity reached; try again later" });
      return;
    }
    const zip = new ZipFile();
    let count = 0;
    let activeStream: Readable | undefined;
    let cancelled = false;
    zip.on("error",error => {
      transfer.failure(error);
      activeStream?.destroy();
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else res.status(500).json({ error: "Archive unavailable" });
    });
    try {
      function add(
        item: Item,
        path: string,
        archivePath: string,
        depth: number,
      ) {
        if (depth > 50 || ++count > 10000) throw new Error("Archive too large");
        const entries = listSourceDirectory(item.root, path);
        if (!entries.length) zip.addEmptyDirectory(archivePath + "/");
        for (const entry of entries) {
          const child = [path, entry.name].filter(Boolean).join("/");
          const target = archivePath + "/" + entry.name;
          if (entry.kind === "directory") add(item, child, target, depth + 1);
          else addFile(item, child, target);
        }
      }
      function addFile(item: Item, path: string, name: string) {
        if (++count > 10000) throw new Error("Archive too large");
        const initialFd = openSourceFile(item.root, path);
        let initial;
        try {
          initial = fstatSync(initialFd);
        } finally {
          closeSync(initialFd);
        }
        zip.addReadStreamLazy(
          name,
          { compress: false, forceZip64Format: true, size: initial.size },
          (callback) => {
            setImmediate(() => {
              if (cancelled) return;
              let fd: number | undefined;
              try {
                fd = openSourceFile(item.root, path);
                const current = fstatSync(fd);
                if (!sameFile(current, initial))
                  throw new Error("File changed");
                const stream = createReadStream("", { fd, autoClose: true });
                const streamFd = fd;
                fd = undefined;
                activeStream = stream;
                stream.on("error", (error) => zip.emit("error", error));
                stream.on("end", () => {
                  try {
                    if (!sameFile(fstatSync(streamFd), initial))
                      zip.emit("error", new Error("File changed"));
                  } catch (error) {
                    zip.emit("error", error);
                  }
                });
                callback(null, stream);
              } catch (error) {
                if (fd !== undefined) closeSync(fd);
                callback(
                  error as Error,
                  null as unknown as NodeJS.ReadableStream,
                );
              }
            });
          },
        );
      }
      if (inboxId && uploadRoot) {
        add({ id: share.id, share_id: share.id, source_id: "sharelyze-uploads", relative_path: share.id, kind: "directory", root: join(uploadRoot, privateInboxDirectory), source_active: 1 }, share.id, "Eingänge", 0);
      } else if (selected) {
        const name = basename(selected.path) || source(selected.item.source_id)?.name || "folder";
        add(selected.item, selected.path, name, 0);
      } else for (const [index, item] of items(share.id).entries()) {
        const name = `${index + 1}-${item.relative_path ? basename(item.relative_path) : (source(item.source_id)?.name ?? "folder")}`;
        if (item.kind === "directory") add(item, item.relative_path, name, 0);
        else addFile(item, item.relative_path, name);
      }
    } catch (error) {
      transfer.failure(error);
      res
        .status(error instanceof DirectoryLimitError ? 413 : 400)
        .json({ error: "Archive unavailable" });
      return;
    }
    activeZips++;
    let released = false;
    const releaseZip = () => {
      if (released) return;
      released = true;
      activeZips--;
      cancelled = true;
      activeStream?.destroy();
      (zip.outputStream as Readable).destroy();
    };
    res.set({
      "Content-Type": "application/zip",
      "Content-Disposition": inboxId ? 'attachment; filename="sharelyze-eingaenge.zip"' : selected ? `attachment; filename="sharelyze.zip"; filename*=UTF-8''${encodeURIComponent((basename(selected.path) || "folder") + ".zip").replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase())}` : 'attachment; filename="sharelyze.zip"',
    });
    if (!inboxId) transfer.retry(previousTransferAttempt(db,req,share.link_id,zipItemId,zipPath,"zip"));
    transfer.start();
    zip.outputStream.on("error",error => {transfer.failure(error);res.destroy();});
    res.on("close", releaseZip);
    zip.outputStream.pipe(transfer.meter).pipe(res);
    zip.end({ forceZip64Format: true, comment: "" });
  };
  router.get("/api/shares/:id/inbox.zip", admin, sendZip);
  router.get(["/api/public/:slug/zip", "/api/public/:slug/items/:itemId/zip"], sendZip);
  router.use((error:unknown,_req:Request,res:Response,next:NextFunction) => {res.locals.telemetryError=errorCode(error,"request_failed");next(error);});
  return router;
}
