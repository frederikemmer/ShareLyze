import type Database from "better-sqlite3";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { privateInboxDirectory } from "./storage";
import { join } from "node:path";

export type RetentionSettings = { analyticsDays: number | null; deletedShareDays: number; orphanUploadDays: number; previewDays: number };
export function validateRetention(value: any): RetentionSettings {
  if (!value || ![value.deletedShareDays, value.orphanUploadDays, value.previewDays].every(n => Number.isInteger(n) && n >= 1 && n <= 3650) ||
      (value.analyticsDays !== null && (!Number.isInteger(value.analyticsDays) || value.analyticsDays < 1 || value.analyticsDays > 3650))) throw new Error("Invalid retention");
  return { analyticsDays: value.analyticsDays, deletedShareDays: value.deletedShareDays, orphanUploadDays: value.orphanUploadDays, previewDays: value.previewDays };
}
export function getSavedRetention(db: Database.Database): RetentionSettings {
  const row = db.prepare("SELECT value FROM settings WHERE key='retention'").get() as {value:string}|undefined;
  return row ? validateRetention(JSON.parse(row.value)) : {analyticsDays:null, deletedShareDays:1, orphanUploadDays:1, previewDays:30};
}
export function getRetention(db: Database.Database): RetentionSettings {
  const saved = getSavedRetention(db);
  return process.env.ANALYTICS_RETENTION_DAYS ? {...saved, analyticsDays: Number(process.env.ANALYTICS_RETENTION_DAYS)} : saved;
}
export function trashCutoff(days: number, now = Date.now()) {
  return new Date(now - days * 86400000).toISOString();
}

export const activeUploadBatches = new Map<string, number>();
const batchId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Deletes only private upload batches, never a source path. Analytics events remain subject to their own retention. */
export function runRetention(db: Database.Database, uploadRoot?: string, now = Date.now()) {
  db.prepare("DELETE FROM public_visits WHERE expires_at<=?").run(new Date(now).toISOString());
  const settings = getRetention(db);
  if (settings.analyticsDays !== null) db.prepare("DELETE FROM events WHERE created_at < ?").run(new Date(now - settings.analyticsDays * 86400000).toISOString());
  const cutoff = trashCutoff(settings.deletedShareDays, now);
  db.transaction(() => {
    db.prepare(`DELETE FROM shares WHERE deleted_at IS NOT NULL AND (
      id IN (SELECT share_id FROM links WHERE deleted_at IS NOT NULL AND COALESCE(legacy_trash_since, deleted_at)<=?)
      OR (deleted_at<=? AND NOT EXISTS (SELECT 1 FROM links WHERE share_id=shares.id))
    )`).run(cutoff, cutoff);
    db.prepare("DELETE FROM links WHERE share_id IS NULL AND deleted_at IS NOT NULL AND COALESCE(legacy_trash_since, deleted_at)<=?").run(cutoff);
  })();
  if (!uploadRoot) return;
  const references = db.prepare("SELECT i.relative_path FROM share_items i JOIN shares s ON s.id=i.share_id WHERE i.source_id='sharelyze-uploads' AND s.purged_at IS NULL").all() as {relative_path:string}[];
  const inboxes = db.prepare("SELECT id FROM shares WHERE purged_at IS NULL AND (allow_upload=1 OR upload_received=1)").all() as {id:string}[];
  const orphanAge = settings.orphanUploadDays * 86400000;
  function clean(root: string, keep: Set<string>) {
    if (!lstatSync(root, {throwIfNoEntry:false})?.isDirectory()) return;
    for (const entry of readdirSync(root, {withFileTypes:true})) {
      if (!entry.isDirectory() || !batchId.test(entry.name) || keep.has(entry.name) || activeUploadBatches.has(entry.name)) continue;
      const path = join(root, entry.name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || now - stat.mtimeMs < orphanAge) continue;
      rmSync(path, {recursive:true});
    }
  }
  // A reference to the admin upload root protects all ordinary batches.
  if (!references.some(r => r.relative_path === "")) clean(uploadRoot, new Set(references.map(r => r.relative_path.split("/")[0])));
  clean(join(uploadRoot, privateInboxDirectory), new Set(inboxes.map(inbox => inbox.id)));
}
