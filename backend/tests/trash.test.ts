import { expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";
import { openDatabase } from "../src/database";
import { runRetention } from "../src/retention";

it("restores protected links and shares, and releases a slug only after trash purge", async () => {
  const db = openDatabase(":memory:");
  const origin = "http://localhost:5173";
  const setupToken = "0123456789abcdef0123456789abcdef";
  const app = createApp({ db, publicOrigin: origin, setupToken, secureCookies: false });
  try {
    const setup = await request(app).post("/api/auth/setup").set("Origin", origin)
      .send({ username: "admin", password: "correct horse battery staple", setupToken }).expect(201);
    const admin = setup.headers["set-cookie"][0] as unknown as string;
    const api = request(app);
    const get = (path: string) => api.get(path).set("Cookie", admin);
    const post = (path: string, body: object = {}) => api.post(path).set("Cookie", admin).set("Origin", origin).send(body);
    const remove = (path: string) => api.delete(path).set("Cookie", admin).set("Origin", origin);
    const trash = "/api/settings/trash";
    const password = "protected link password";
    const linkBody = { slug: "Archive", url: "https://example.net", password };
    const link = (await post("/api/links", linkBody).expect(201)).body;
    const share = (await post("/api/shares", { slug: "Eingang", allowUpload: true, password }).expect(201)).body;
    const shareLink = db.prepare("SELECT id FROM links WHERE share_id=?").get(share.id) as { id: string };
    await api.get(trash).expect(401);
    const taken = await post("/api/links", linkBody).expect(409);
    expect(taken.body.code).toBe("SLUG_TAKEN");
    await remove(`/api/links/${link.id}`).expect(204);
    await remove(`/api/shares/${share.id}`).expect(200);
    await api.get("/r/Archive").expect(404);
    await api.get("/Archive").expect(404);
    await api.get("/Eingang").expect(404);
    await api.get("/api/public/Eingang").expect(404);
    const reserved = await post("/api/links", { ...linkBody, slug: "archive" }).expect(409);
    expect(reserved.body.code).toBe("SLUG_IN_TRASH");
    const listed = await get(trash).expect(200);
    expect(listed.body.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: link.id, kind: "link", canRestore: true }),
      expect.objectContaining({ id: shareLink.id, kind: "share", canRestore: true }),
    ]));
    expect(listed.text).not.toContain(password);
    await post(`${trash}/${link.id}/restore`).expect(204);
    await post(`${trash}/${shareLink.id}/restore`).expect(204);
    expect((await api.get("/r/Archive").set("Accept-Language","de").expect(200)).text).toContain("Passwort eingeben");
    expect((await api.get("/api/public/Eingang").expect(200)).body.locked).toBe(true);
    await remove(`${trash}/${link.id}`).expect(404);
    await remove(`/api/links/${link.id}`).expect(204);
    await remove(`${trash}/${link.id}`).expect(204);
    await post("/api/links", { ...linkBody, slug: "archive" }).expect(201);
    await api.patch("/api/settings/retention").set("Cookie", admin).set("Origin", origin)
      .send({ deletedShareDays: 2 }).expect(200);
    await remove(`/api/shares/${share.id}`).expect(200);
    const now = Date.now();
    runRetention(db, undefined, now + 86400000);
    expect((await get(trash).expect(200)).body.entries).toHaveLength(1);
    runRetention(db, undefined, now + 3 * 86400000);
    expect((await get(trash).expect(200)).body.entries).toEqual([]);
    await post("/api/shares", { slug: "Eingang", allowUpload: true }).expect(201);
  } finally { db.close(); }
});

it("gives legacy entries a new retention window and restores them without enabling unprotected access", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "sharelyze-trash-migration-"));
  const file = join(root, "store.sqlite");
  const old = openDatabase(file);
  old.exec(`ALTER TABLE links DROP COLUMN legacy_trash_since;
    ALTER TABLE shares DROP COLUMN text_blocks; PRAGMA user_version=18;
    INSERT INTO shares(id,title,created_at,active,deleted_at,purged_at)
      VALUES ('old-share','old','2020-01-01',0,'2020-01-02','2020-01-04');
    INSERT INTO links(id,slug,share_id,target_url,created_at,active,deleted_at) VALUES
      ('old-link','old-link',NULL,'https://example.net','2020-01-01',0,'2020-01-02'),
      ('old-share-link','old-share','old-share',NULL,'2020-01-01',0,'2020-01-02');`);
  old.close();
  const db = openDatabase(file);
  const origin = "http://localhost:5173";
  const setupToken = "0123456789abcdef0123456789abcdef";
  const app = createApp({ db, publicOrigin: origin, setupToken, secureCookies: false });
  try {
    runRetention(db);
    const setup = await request(app).post("/api/auth/setup").set("Origin", origin)
      .send({ username: "admin", password: "correct horse battery staple", setupToken }).expect(201);
    const admin = setup.headers["set-cookie"][0] as unknown as string;
    const listed = await request(app).get("/api/settings/trash").set("Cookie", admin).expect(200);
    expect(listed.body.entries).toHaveLength(2);
    for (const id of ["old-link", "old-share-link"]) {
      expect(listed.body.entries).toContainEqual(expect.objectContaining({ id, legacy: true, canRestore: true }));
      await request(app).post(`/api/settings/trash/${id}/restore`).set("Cookie", admin).set("Origin", origin).expect(204);
    }
    await request(app).get("/r/old-link").expect(404);
    await request(app).get("/api/public/old-share").expect(404);
    expect(db.prepare("SELECT purged_at, deleted_at FROM shares WHERE id='old-share'").get()).toEqual({ purged_at: null, deleted_at: null });
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
