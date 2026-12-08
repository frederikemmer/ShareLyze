import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { openDatabase } from "../src/database";
import { createApp } from "../src/app";

const origin = "http://localhost:5173";
describe("upload storage", () => {
  it("requires authentication and origin and validates upload paths", async () => {
    const root = mkdtempSync(join(tmpdir(), "sharelyze-upload-"));
    const db = openDatabase(":memory:");
    const app = createApp({ db, publicOrigin: origin, setupToken: "0123456789abcdef0123456789abcdef", secureCookies: false, uploadRoot: root });
    try {
      await request(app).post("/api/uploads").set("Origin", origin).send({}).expect(401);
      const setup = await request(app).post("/api/auth/setup").set("Origin", origin).send({ username: "admin", password: "correct horse battery staple", setupToken: "0123456789abcdef0123456789abcdef" }).expect(201);
      const cookie = setup.headers["set-cookie"][0] as string;
      await request(app).post("/api/uploads").set("Cookie", cookie).set("Origin", "http://evil.example").send({}).expect(403);
      if (process.platform !== "linux") {
        await request(app).post("/api/uploads").set("Cookie", cookie).set("Origin", origin).send({}).expect(501);
        return;
      }
      const batch = await request(app).post("/api/uploads").set("Cookie", cookie).set("Origin", origin).send({}).expect(201);
      const id = batch.body.id as string;
      await request(app).put(`/api/uploads/${id}?path=${encodeURIComponent("../escape")}`).set("Cookie", cookie).set("Origin", origin).set("Content-Type", "application/octet-stream").send(Buffer.from("bad")).expect(400);
      if (process.platform === "linux") {
        await request(app).put(`/api/uploads/${id}?path=${encodeURIComponent("folder/test.txt")}`).set("Cookie", cookie).set("Origin", origin).set("Content-Type", "application/octet-stream").send(Buffer.from("hello")).expect(201);
        expect(readFileSync(join(root, id, "folder", "test.txt"), "utf8")).toBe("hello");
        symlinkSync(tmpdir(), join(root, id, "escape"));
        await request(app).put(`/api/uploads/${id}?path=${encodeURIComponent("escape/test.txt")}`).set("Cookie", cookie).set("Origin", origin).set("Content-Type", "application/octet-stream").send(Buffer.from("bad")).expect(400);
        db.prepare("INSERT INTO sources(id,name,root,active) VALUES(?,?,?,1)").run("sharelyze-uploads", "Uploads", root);
        await request(app).post("/api/shares").set("Cookie", cookie).set("Origin", origin).send({ slug: "uploaded-test", items: [{ sourceId: "sharelyze-uploads", path: `${id}/folder/test.txt`, kind: "file" }] }).expect(201);
        await request(app).get("/api/public/uploaded-test").expect(200);
        await request(app).put(`/api/uploads/${id}?path=${encodeURIComponent("folder/test.txt")}`).set("Cookie", cookie).set("Origin", origin).set("Content-Type", "application/octet-stream").send(Buffer.from("again")).expect(409);
      }
    } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
  });
});

it.skipIf(process.platform !== "linux")("applies slug defaults and case rules to real file shares", async () => {
 const root=mkdtempSync(join(tmpdir(),"sharelyze-slug-"));
 const db=openDatabase(":memory:");
 const setupToken="0123456789abcdef0123456789abcdef";
 const app=createApp({db,publicOrigin:origin,setupToken,secureCookies:false,uploadRoot:root});
 try {
 const setup=await request(app).post("/api/auth/setup").set("Origin",origin).send({username:"admin",password:"correct horse battery staple",setupToken}).expect(201);
 const cookie=setup.headers["set-cookie"][0] as string;
 const batch=await request(app).post("/api/uploads").set("Cookie",cookie).set("Origin",origin).send({}).expect(201);
 await request(app).put(`/api/uploads/${batch.body.id}?path=test.txt`).set("Cookie",cookie).set("Origin",origin).set("Content-Type","application/octet-stream").send(Buffer.from("hello")).expect(201);
 db.prepare("INSERT INTO sources(id,name,root,active) VALUES('upload','Uploads',?,1)").run(root);
 await request(app).put("/api/settings/slugs").set("Cookie",cookie).set("Origin",origin).send({length:6,alphabet:"letters",letterCase:"upper",caseSensitive:true,avoidAmbiguous:false}).expect(200);
 const created=await request(app).post("/api/shares").set("Cookie",cookie).set("Origin",origin).send({items:[{sourceId:"upload",path:`${batch.body.id}/test.txt`,kind:"file"}]}).expect(201);
 const slug=created.body.slug as string;expect(slug).toMatch(/^[A-Z]{6}$/);
 await request(app).get(`/${slug}`).expect(302);
 await request(app).get(`/api/public/${slug}`).expect(200);
 await request(app).get(`/${slug.toLowerCase()}`).expect(404);
 await request(app).get(`/api/public/${slug.toLowerCase()}`).expect(404);
 } finally {db.close();rmSync(root,{recursive:true,force:true});}
});

it.skipIf(process.platform !== "linux")("accepts protected guest submissions into a private, retained inbox", async () => {
  const root = mkdtempSync(join(tmpdir(), "sharelyze-inbox-"));
  const db = openDatabase(":memory:");
  const setupToken = "0123456789abcdef0123456789abcdef";
  const app = createApp({ db, publicOrigin: origin, setupToken, secureCookies: false, uploadRoot: root });
  try {
    const setup = await request(app).post("/api/auth/setup").set("Origin", origin)
      .send({ username: "admin", password: "correct horse battery staple", setupToken }).expect(201);
    const admin = setup.headers["set-cookie"][0] as string;
    const create = (body: object) => request(app).post("/api/shares").set("Cookie", admin).set("Origin", origin).send(body);
    await create({ slug: "empty", items: [] }).expect(400);
    const password = "password example long";
    const created = await create({ slug: "inbox", items: [], allowUpload: true, password }).expect(201);
    const id = created.body.id as string;
    const archive = `/api/shares/${id}/inbox.zip`;
    const folder = "Fotos/Urlaub.txt";
    const put = (path: string, cookie = "", requestOrigin = origin) => request(app)
      .put(`/api/public/inbox/upload?path=${encodeURIComponent(path)}`)
      .set("Cookie", cookie).set("Origin", requestOrigin)
      .set("Content-Type", "application/octet-stream").send(Buffer.from("photo"));
    await put(folder).expect(404);
    const unlock = await request(app).post("/api/public/inbox/unlock").set("Origin", origin).send({ password }).expect(200);
    const grant = unlock.headers["set-cookie"][0] as string;
    const page = await request(app).get("/api/public/inbox").set("Cookie", grant).expect(200);
    expect(page.body).toMatchObject({ locked: false, items: [], upload: { filter: { enabled: true } } });
    await put(folder, grant, "https://other.invalid").expect(403);
    await put("../escape", grant).expect(400);
    const ignored = await put("Fotos/.DS_Store", grant).expect(200);
    expect(ignored.body.skipped).toBe(true);
    await request(app).get(archive).set("Cookie", admin).expect(404);
    const uploads = await Promise.all([put(folder, grant), put(folder, grant)]);
    expect(uploads.map(result => result.status).sort()).toEqual([201, 409]);
    await request(app).get(archive).set("Cookie", grant).expect(401);
    await request(app).get("/api/public/inbox/zip").set("Cookie", grant).expect(404);

    const listingUrl = "/api/public/inbox/uploads";
    const updateListing = (showUploads: boolean) => request(app).patch(`/api/shares/${id}`)
      .set("Cookie", admin).set("Origin", origin).send({ showUploads });
    await request(app).get(listingUrl).set("Cookie", grant).expect(404);
    await updateListing(true).expect(200);
    await request(app).get(listingUrl).expect(404);
    await request(app).get(listingUrl).set("Cookie", grant).expect(200, { files: [folder] });
    await updateListing(false).expect(200);
    await request(app).get(listingUrl).set("Cookie", grant).expect(404);
    await updateListing(true).expect(200);

    const zip = await request(app).get(archive).set("Cookie", admin).buffer(true).parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => done(null, Buffer.concat(chunks)));
    }).expect(200);
    expect(zip.headers["content-type"]).toBe("application/zip");
    const { fromBuffer } = await import("yauzl");
    const entries = await new Promise<string[]>((resolve, reject) => {
      fromBuffer(zip.body, { lazyEntries: true }, (error, file) => {
        if (error || !file) { reject(error); return; }
        const names: string[] = [];
        file.on("entry", entry => { names.push(entry.fileName); file.readEntry(); });
        file.on("end", () => resolve(names));
        file.on("error", reject);
        file.readEntry();
      });
    });
    expect(entries).toEqual(["Eingänge/Fotos/Urlaub.txt"]);

    db.prepare("INSERT INTO sources(id,name,root) VALUES('store','Uploads',?)").run(root);
    const sourceShare = await create({ slug: "combined", allowUpload: true, items: [{ sourceId: "store", path: "", kind: "directory" }] }).expect(201);
    const combined = await request(app).get("/api/public/combined").expect(200);
    expect(combined.body.upload).toBeTruthy();
    const item = combined.body.items[0].id;
    const listing = await request(app).get(`/api/public/combined/items/${item}`).expect(200);
    expect(listing.body.entries).toEqual([]);
    const { privateInboxDirectory } = await import("../src/storage");
    await request(app).get(`/api/public/combined/items/${item}?path=${privateInboxDirectory}`).expect(404);
    const remove = (slug: string, receipt: string | undefined, cookie = grant, requestOrigin = origin) =>
      request(app).delete(`/api/public/${slug}/upload`).set("Cookie", cookie).set("Origin", requestOrigin)
        .send({ receipt, path: folder });
    const first = uploads.find(result => result.status === 201)!.body.receipt as string;
    expect(first).toHaveLength(36);
    expect(page.body.upload).not.toHaveProperty("receipt");
    await remove("inbox", undefined).expect(404);
    await remove("inbox", first, "").expect(404);
    await remove("inbox", first, grant, "https://other.invalid").expect(403);
    await remove("combined", first).expect(404);
    await remove("inbox", first).expect(204);
    await request(app).get(listingUrl).set("Cookie", grant).expect(200, { files: [] });
    await request(app).get(archive).set("Cookie", admin).expect(404);
    expect(() => readFileSync(join(root, privateInboxDirectory, id, folder))).toThrow();
    const replacement = await put(folder, grant).expect(201);
    await remove("inbox", first).expect(404);
    const { runRetention } = await import("../src/retention");
    await request(app).patch(`/api/shares/${id}`).set("Cookie", admin).set("Origin", origin).send({ allowUpload: false }).expect(200);
    await put("another.txt", grant).expect(404);
    await remove("inbox", replacement.body.receipt).expect(404);
    runRetention(db, root, Date.now() + 2 * 86400000);
    expect(readFileSync(join(root, privateInboxDirectory, id, folder), "utf8")).toBe("photo");
    await request(app).get(archive).set("Cookie", admin).expect(200);
    await request(app).delete(`/api/shares/${id}`).set("Cookie", admin).set("Origin", origin).expect(200);
    runRetention(db, root, Date.now() + 2 * 86400000);
    expect(() => readFileSync(join(root, privateInboxDirectory, id, folder))).toThrow();
    expect(sourceShare.body.id).not.toBe(id);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
