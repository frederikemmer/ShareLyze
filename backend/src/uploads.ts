import type Database from "better-sqlite3";
import { getUploadSettings } from "./upload-settings";
import { isUploadIgnored } from "../../shared/upload-filter";
import { Router, type RequestHandler } from "express";
import { randomUUID } from "node:crypto";
import { constants, createWriteStream, mkdirSync, openSync, closeSync, unlinkSync, linkSync, rmdirSync, lstatSync } from "node:fs";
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

export function receiveUpload(
  root: string,
  db: Database.Database,
  id: string,
  inbox?: { authorized: () => boolean; received: () => void },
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
      const target = () => {
        if (inbox) {
          try { mkdirSync(join(root, id), { mode: 0o700 }); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        }
        let fd = openSync(join(root, id), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        descriptors.push(fd);
        for (const part of parts.slice(0, -1)) {
          const child = `/proc/self/fd/${fd}/${part}`;
          try { mkdirSync(child, { mode: 0o700 }); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
          fd = openSync(child, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          descriptors.push(fd);
        }
        return `/proc/self/fd/${fd}/${parts.at(-1)}`;
      };
      if (!stagingPath) outputPath = target();
      if (stagingDirectory) mkdirSync(stagingDirectory, { mode: 0o700 });
      const outputFd = openSync(stagingPath ?? outputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      let bytes = 0;
      const limit = new Transform({ transform(chunk, _encoding, callback) { bytes += chunk.length; callback(bytes > 10 * 1024 ** 3 ? new Error("Upload too large") : null, chunk); } });
      await pipeline(req, limit, createWriteStream("", { fd: outputFd, autoClose: true }));
      if (inbox && stagingPath) {
        if (!inbox.authorized()) { res.sendStatus(404); return; }
        outputPath = target();
        linkSync(stagingPath, outputPath);
        published = true;
        inbox.received();
        res.status(201).json({ uploaded: true });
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
