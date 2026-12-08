import type Database from "better-sqlite3";
import { getUploadSettings } from "./upload-settings";
import { isUploadIgnored } from "../../shared/upload-filter";
import { Router, type RequestHandler } from "express";
import { randomUUID } from "node:crypto";
import { constants, createWriteStream, mkdirSync, openSync, closeSync, opendirSync, unlinkSync, linkSync, rmdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

import { privateInboxDirectory } from "./storage";
import { activeUploadBatches } from "./retention";

// Upload directories are private to ShareLyze and must not be writable by other users.
export function uploadsRouter(root: string, admin: RequestHandler, db: Database.Database) {
  const router = Router();
  router.post("/api/uploads", admin, (_req, res) => {
    if (process.platform !== "linux") {
      res.status(501).json({ error: "Upload storage requires Linux" });
      return;
    }
    const id = randomUUID();
    try { mkdirSync(join(root, id), { mode: 0o700 }); res.status(201).json({ id }); }
    catch { res.status(500).json({ error: "Upload storage unavailable" }); }
  });
  router.put("/api/uploads/:id", admin, (req, res, next) => {
    return receiveUpload(root, db, String(req.params.id))(req, res, next);
  });
  return router;
}

// Paths are resolved relative to open directory descriptors and never follow symlinks.
function uploadTarget(root: string, id: string, parts: string[], descriptors: number[], create: boolean, createBatch = create) {
  function openDirectory(path: string, createDirectory = create) {
    if (createDirectory) {
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    descriptors.push(fd);
    return fd;
  }
  let fd = openDirectory(join(root, id), createBatch);
  for (const part of parts.slice(0, -1)) fd = openDirectory(`/proc/self/fd/${fd}/${part}`);
  return `/proc/self/fd/${fd}/${parts.at(-1)}`;
}

function fileIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}` : null;
}

export function guestUploadReceipts() {
  const receipts = new Map<string, { shareId: string; path: string; identity: string; expires: number }>();
  return {
    issue(shareId: string, path: string, published: string) {
      const identity = fileIdentity(published);
      if (!identity) throw new Error("Upload unavailable");
      const now = Date.now();
      for (const [token, receipt] of receipts) {
        if (receipt.expires > now && receipts.size < 10000) break;
        receipts.delete(token);
      }
      const token = randomUUID();
      receipts.set(token, { shareId, path, identity, expires: now + 24 * 60 * 60 * 1000 });
      return token;
    },
    remove(root: string, shareId: string, token: string) {
      const receipt = receipts.get(token);
      if (!receipt || receipt.shareId !== shareId || receipt.expires <= Date.now()) return null;
      const descriptors: number[] = [];
      const parts = receipt.path.split("/");
      try {
        const path = uploadTarget(root, shareId, parts, descriptors, false);
        if (fileIdentity(path) !== receipt.identity) return null;
        unlinkSync(path);
        receipts.delete(token);
        // Keep the inbox itself and prune only empty directories of this entry.
        for (let index = parts.length - 2; index >= 0; index--) {
          try { rmdirSync(`/proc/self/fd/${descriptors[index]}/${parts[index]}`); }
          catch { break; }
        }
        const directory = opendirSync(`/proc/self/fd/${descriptors[0]}`);
        try { return { empty: directory.readSync() === null }; }
        finally { directory.closeSync(); }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      } finally {
        for (const fd of descriptors.reverse()) closeSync(fd);
      }
    },
  };
}

export function receiveUpload(
  root: string,
  db: Database.Database,
  id: string,
  inbox?: { authorized: () => boolean; received: (name: string, path: string) => string },
): RequestHandler {
  return async (req, res) => {
    const name = typeof req.query.path === "string" ? req.query.path : "";
    const parts = name.split("/");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) || parts.length > 32 || !name || name.length > 2048 || parts.some(p => !p || p === "." || p === ".." || p === privateInboxDirectory || p.includes("\\") || p.includes("\0") || Buffer.byteLength(p) > 255)) {
      res.status(400).json({ error: "Invalid upload path" }); return;
    }
    if (req.get("content-type") !== "application/octet-stream") { res.status(415).json({ error: "Invalid upload type" }); return; }
    if (isUploadIgnored(name,getUploadSettings(db))) {
      req.resume();
      res.json({skipped:true,reason:"ignored"});
      return;
    }
    if (Number(req.get("content-length")) > 10 * 1024 ** 3) { res.sendStatus(413); return; }
    const stagingId = inbox ? randomUUID() : null;
    const stagingDirectory = stagingId ? join(root, stagingId) : null;
    const stagingPath = stagingDirectory ? join(stagingDirectory, "file") : null;
    if (stagingId) activeUploadBatches.set(stagingId, 1);
    activeUploadBatches.set(id,(activeUploadBatches.get(id) ?? 0)+1);
    const descriptors: number[] = [];
    let outputPath = "";
    let created = false;
    let published = false;
    try {
      if (process.platform !== "linux") throw new Error("Linux required");
      if (inbox) {
        try { mkdirSync(root, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        if (!lstatSync(root).isDirectory()) throw new Error("Inbox storage unavailable");
      }
      if (!stagingPath) outputPath = uploadTarget(root, id, parts, descriptors, true, false);
      if (stagingDirectory) mkdirSync(stagingDirectory, { mode: 0o700 });
      const outputFd = openSync(stagingPath ?? outputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      let bytes = 0;
      const limit = new Transform({ transform(chunk, _encoding, callback) { bytes += chunk.length; callback(bytes > 10 * 1024 ** 3 ? new Error("Upload too large") : null, chunk); } });
      await pipeline(req, limit, createWriteStream("", { fd: outputFd, autoClose: true }));
      if (inbox && stagingPath) {
        if (!inbox.authorized()) { res.sendStatus(404); return; }
        outputPath = uploadTarget(root, id, parts, descriptors, true);
        linkSync(stagingPath, outputPath);
        published = true;
        const receipt = inbox.received(name, outputPath);
        res.status(201).json({ uploaded: true, receipt });
      } else res.status(201).json({ path: `${id}/${name}` });
    } catch (error) {
      if (published || (created && !stagingPath)) try { unlinkSync(outputPath); } catch { /* best effort */ }
      if (!res.headersSent && !res.destroyed) res.status((error as NodeJS.ErrnoException).code === "EEXIST" ? 409 : 400).json({ error: "Upload failed" });
    } finally {
      if (stagingId && stagingDirectory && stagingPath) {
        if (created) try { unlinkSync(stagingPath); } catch { /* retention can retry */ }
        try { rmdirSync(stagingDirectory); } catch { /* retention can retry */ }
        activeUploadBatches.delete(stagingId);
      }
      const remaining = (activeUploadBatches.get(id) ?? 1) - 1;
      if (remaining) activeUploadBatches.set(id, remaining);
      else activeUploadBatches.delete(id);
      for (const fd of descriptors.reverse()) closeSync(fd);
    }
  };
}
