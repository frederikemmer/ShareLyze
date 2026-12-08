import type Database from "better-sqlite3";
import { Router, type RequestHandler } from "express";
import { getRetention, trashCutoff } from "./retention";

export function trashRouter(db: Database.Database, admin: RequestHandler) {
  const router = Router();
  const select = `SELECT l.id, l.slug, l.target_url, l.share_id, s.description,
    l.deleted_at, l.legacy_trash_since,
    s.purged_at IS NOT NULL AND (s.upload_received=1 OR EXISTS (
      SELECT 1 FROM share_items i WHERE i.share_id=s.id AND i.source_id='sharelyze-uploads'
    )) AS may_have_lost_uploads
    FROM links l LEFT JOIN shares s ON s.id=l.share_id`;
  const byId = db.prepare(`${select} WHERE l.id=? AND l.deleted_at IS NOT NULL`);
  type Entry = {
    id: string;
    slug: string;
    target_url: string | null;
    share_id: string | null;
    description: string | null;
    deleted_at: string;
    legacy_trash_since: string | null;
    may_have_lost_uploads: number;
  };

  router.get("/api/settings/trash", admin, (_req, res) => {
    const days = getRetention(db).deletedShareDays;
    const cutoff = trashCutoff(days);
    const entries = db.prepare(`${select} WHERE l.deleted_at IS NOT NULL ORDER BY l.deleted_at DESC, l.id`).all() as Entry[];
    res.json({ days, entries: entries.map(entry => {
      const since = entry.legacy_trash_since ?? entry.deleted_at;
      return {
        id: entry.id,
        slug: entry.slug,
        kind: entry.share_id ? "share" : "link",
        detail: entry.target_url ?? entry.description,
        deletedAt: entry.deleted_at,
        expiresAt: new Date(Date.parse(since) + days * 86400000).toISOString(),
        canRestore: !entry.may_have_lost_uploads && since > cutoff,
        legacy: !!entry.legacy_trash_since,
      };
    }) });
  });

  const restore = db.transaction((id: string) => {
    const entry = byId.get(id) as Entry | undefined;
    if (!entry || entry.may_have_lost_uploads || (entry.legacy_trash_since ?? entry.deleted_at) <= trashCutoff(getRetention(db).deletedShareDays)) return false;
    if (entry.share_id) {
      db.prepare("UPDATE shares SET deleted_at=NULL, purged_at=NULL WHERE id=?").run(entry.share_id);
      db.prepare("UPDATE links SET deleted_at=NULL, legacy_trash_since=NULL, active=CASE WHEN legacy_trash_since IS NOT NULL THEN 1 ELSE active END WHERE id=?").run(id);
    } else {
      db.prepare(`UPDATE links SET deleted_at=NULL, legacy_trash_since=NULL,
        active=CASE WHEN legacy_trash_since IS NOT NULL THEN 1 ELSE active END,
        expires_at=CASE WHEN legacy_trash_since IS NOT NULL THEN '1970-01-01T00:00:00.000Z' ELSE expires_at END
        WHERE id=?`).run(id);
    }
    return true;
  });
  const purge = db.transaction((id: string) => {
    const entry = byId.get(id) as Entry | undefined;
    if (!entry) return false;
    if (entry.share_id) return !!db.prepare("DELETE FROM shares WHERE id=? AND deleted_at IS NOT NULL").run(entry.share_id).changes;
    else db.prepare("DELETE FROM links WHERE id=?").run(id);
    return true;
  });

  router.post("/api/settings/trash/:id/restore", admin, (req, res) => {
    if (!restore(String(req.params.id))) { res.sendStatus(404); return; }
    res.sendStatus(204);
  });
  router.delete("/api/settings/trash/:id", admin, (req, res) => {
    if (!purge(String(req.params.id))) { res.sendStatus(404); return; }
    res.sendStatus(204);
  });
  return router;
}
