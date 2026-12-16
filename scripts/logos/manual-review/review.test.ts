import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import { publishLogo, publishSchoolLogos, type LogoReview, type LogoRow, type School } from "./catalog.js";
import { buildLocalLogoUpdates, planLogoSync } from "../sync-school-logos.js";
import { collectPage, Discovery, insideSchool, newInventory } from "./discovery.js";
import { Review } from "./review.js";
import { createReviewServer } from "./server.js";
import { autoPalette, suggestPalette } from "./palette.js";

function school(id: number, website: string | null = null): School {
  return { id: `id-${id}`, source: "CCD", source_id: `000${id}`, name: `Fixture School ${id}`, normalized_name: `fixture school ${id}`,
    category: "high_school", city: "Boston", state: "MA", website };
}

function publishedFixture(review: LogoReview): LogoRow {
  const fields = Object.fromEntries(Object.entries(review.slots).map(([kind, choice]) =>
    [`${kind}_logo`, choice === null ? null : "key" in choice ? choice.key : `fixture-${kind}`]));
  const { primary, secondary, mode, source } = review.palette;
  return { id: "fixture-id", ...fields, logo_reviewed_at: "checked", palette_reviewed_at: "checked",
    primary_color: primary, secondary_color: secondary, palette_mode: mode, palette_source: source };
}

test("ranks image references, groups responsive variants, and finds branding pages inside the school section", () => {
  const fixture = school(1, "https://district.example/schools/fixture/home");
  const inventory = newInventory(fixture);
  collectPage(inventory, fixture, fixture.website!, `
    <header><img alt="Fixture School logo" src="https://cdn.example/crest.svg"></header>
    <main><picture><source srcset="/photos/small.jpg 1x, /photos/large.jpg 2x"><img src="/photos/cafe.jpg"></picture>
      <div class="menu" style="background: url(/menu.png)"></div>
      <svg viewBox="0 0 20 20"><title>Arrows</title><path d="M0 0L15 15"/></svg>
      <a href="/schools/fixture/staff">Staff</a><a href="/schools/fixture/about">About</a><a href="/schools/fixture/brand">Brand</a>
      <a href="/schools/different/about">Different school</a><a href="https://elsewhere.example/schools/fixture/brand">Different host</a>
    </main>`);
  const assets = [...inventory.assets.values()].sort((a, b) => b.rank - a.rank);
  assert.equal(assets[0].url, "https://cdn.example/crest.svg");
  assert.equal(assets.length, 6);
  assert.ok(assets.some((asset) => asset.svg?.includes("Arrows")));
  const variants = assets.filter((asset) => /\/(small|large)\.jpg$/.test(asset.url ?? ""));
  assert.equal(variants.length, 2);
  assert.equal(variants[0].group, variants[1].group);
  assert.deepEqual([...inventory.linkedPages], [
    ["https://district.example/schools/fixture/about", 1], ["https://district.example/schools/fixture/brand", 2],
  ]);
  assert.ok(!insideSchool("https://elsewhere.example/schools/fixture/staff", fixture.website!));
  assert.equal(newInventory(school(2, "https://www.instagram.com/school")).status, "manual");
});

test("rebuilds untouched batches by enrollment while keeping existing review work", async () => {
  const storage = await mkdtemp(path.join(tmpdir(), "nukleio-logo-enrollment-"));
  const records = Array.from({ length: 25 }, (_, index) => ({
    ...school(index), enrollment_count: index === 1 ? null : index * 100,
    ...(index === 24 ? { logo_reviewed_at: "checked", palette_reviewed_at: "checked" } : {}),
  }));
  const key = (index: number) => JSON.stringify(["CCD", records[index].source_id]);
  await writeFile(path.join(storage, "review.json"), JSON.stringify({
    version: 3, legacy: {}, drafts: { [key(0)]: { slots: {}, finished: true }, [key(22)]: { slots: {}, deferred: true } },
    batch: { id: "old-batch", schools: [key(0), key(1), key(2)], existing: false },
    next: { id: "old-next", schools: [key(3), key(4)], existing: false },
  }));
  const review = new Review(records, storage, async (_school, logos) => publishedFixture(logos));
  try {
    review.start();
    const batch = review.summary().batch!;
    const ranks = [23, ...Array.from({ length: 18 }, (_, index) => 21 - index)];
    assert.equal(batch.id, "old-batch");
    assert.deepEqual(batch.schools.map(({ id }) => id), [records[0].id, ...ranks.map((index) => records[index].id)]);
    assert.equal(batch.schools[0].decision, "no-logo");
    assert.deepEqual(review.summary().followUps.map(({ id }) => id), [records[22].id]);
    for (const { id } of batch.schools.slice(1)) review.finishSchool(id, batch.id);
    review.submit(batch.id);
    assert.deepEqual(review.summary().batch?.schools.map(({ id }) => id), [records[3].id, records[2].id, records[1].id]);
    await until(() => review.summary().published === 20);
  } finally {
    await review.close();
    await rm(storage, { recursive: true, force: true });
  }
});

test("prepares the next batch while bounded fallback scans are still running", async () => {
  const storage = await mkdtemp(path.join(tmpdir(), "nukleio-logo-prefetch-"));
  const schools = Array.from({ length: 40 }, (_, index) => school(index, `https://school-${index}.example/`));
  const image = await sharp({ create: { width: 12, height: 12, channels: 4, background: "#17654f" } }).png().toBuffer();
  const discovery = new Discovery();
  const started: string[] = [];
  let wakeHomepages!: () => void;
  const homepages = new Promise<void>((resolve) => { wakeHomepages = resolve; });
  let wakeFallbacks!: () => void;
  const fallbacks = new Promise<void>((resolve) => { wakeFallbacks = resolve; });
  let fallbackCount = 0;
  let mostFallbacks = 0;
  discovery.homepage = async (record, inventory) => {
    started.push(record.id);
    await homepages;
    const count = record.id === "id-20" ? 30 : 1;
    for (let i = 0; i < count; i++) {
      const id = `home-${i}`;
      inventory.assets.set(id, { id, image, url: null, page: record.website!, metadata: "School image", source: "fixture",
        rank: 30 - i, likelyLogo: Number(record.id.slice(3)) >= 20 });
    }
    inventory.pages++;
    inventory.status = "ready";
  };
  discovery.fallback = async () => {
    mostFallbacks = Math.max(mostFallbacks, ++fallbackCount);
    await fallbacks;
    fallbackCount--;
  };
  const review = new Review(schools, storage, async (_record, logos) => publishedFixture(logos), discovery);
  try {
    review.start();
    await until(() => started.length === 10);
    assert.deepEqual(started, [0, 20, 1, 21, 2, 22, 3, 23, 4, 24].map((index) => `id-${index}`));
    assert.deepEqual(review.summary().next, { total: 20, ready: 0, scanning: 20, manual: 0 });
    wakeHomepages();
    await until(() => started.length === 40 && review.summary().next?.ready === 20 && review.summary().next?.scanning === 0 && fallbackCount === 6);
    assert.deepEqual(review.summary().next, { total: 20, ready: 20, scanning: 0, manual: 0 });
    const first = review.summary().batch!;
    for (const row of first.schools) review.finishSchool(row.id, first.id);
    review.submit(first.id);
    const promoted = review.detail("id-20");
    assert.equal(promoted.reviewable, true);
    assert.equal(promoted.status, "ready");
    assert.deepEqual(promoted.assets.map(({ id }) => id), Array.from({ length: 25 }, (_, i) => `home-${i}`));
    assert.equal((await sharp(await review.image("id-20", "home-0", false)).metadata()).format, "webp");
    assert.equal(mostFallbacks, 6);
    await until(() => review.summary().published === 20);
  } finally {
    wakeHomepages();
    wakeFallbacks();
    await review.close();
    await rm(storage, { recursive: true, force: true });
  }
});

test("fetches only the ranked shortlist and replaces broken previews within the attempt limit", async () => {
  const storage = await mkdtemp(path.join(tmpdir(), "nukleio-logo-shortlist-"));
  const image = await sharp({ create: { width: 24, height: 24, channels: 4, background: "#17654f" } }).png().toBuffer();
  const discovery = new Discovery();
  const requests: string[] = [];
  const photos = Array.from({ length: 80 }, (_, index) => `<img src="/photo-${index}.png">`).join("");
  discovery.web.read = async (url) => {
    requests.push(url);
    const address = new URL(url);
    if (address.pathname === "/") return { url, status: 200, type: "text/html", bytes: Buffer.from(`
      <header><img alt="Fixture School logo" src="/crest-120x60.png" srcset="/crest-120x60.png 120w, /crest-600x300.png 600w">
        <img alt="School logo" src="/broken.png"></header><main>${photos}</main><a href="/about">About</a>`) };
    if (address.hostname === "broken.example" || address.pathname === "/broken.png") throw new Error("Image unavailable");
    return { url, status: 200, type: "image/png", bytes: image };
  };
  discovery.fallback = async () => { throw new Error("A well-signposted homepage should skip the fallback"); };
  const review = new Review([school(0, "https://shortlist.example/"), school(1, "https://broken.example/")], storage, undefined, discovery);
  try {
    review.start();
    await until(() => ["id-0", "id-1"].every((id) => review.detail(id).status === "ready"));
    const usable = review.detail("id-0");
    const broken = review.detail("id-1");
    assert.equal(usable.assets.length, 25);
    assert.equal(usable.assets[0].url, "https://shortlist.example/crest-600x300.png");
    assert.ok(usable.assets.every(({ url }) => !url?.includes("broken")));
    assert.equal(requests.filter((url) => url.startsWith("https://shortlist.example/")).length, 27);
    assert.ok(!requests.includes("https://shortlist.example/crest-120x60.png"));
    assert.ok(!requests.includes("https://shortlist.example/about"));
    assert.equal(broken.needsResearch, true);
    assert.equal(broken.assets.length, 0);
    assert.equal(requests.filter((url) => url.startsWith("https://broken.example/")).length, 41);
  } finally {
    await review.close();
    await rm(storage, { recursive: true, force: true });
  }
});

test("uses one linked branding page when the homepage has weak logo clues", async () => {
  const discovery = new Discovery();
  const record = school(0, "https://district.example/schools/fixture/home");
  const inventory = newInventory(record);
  const requests: string[] = [];
  const branding = "https://district.example/schools/fixture/brand";
  discovery.web.read = async (url) => {
    requests.push(url);
    const html = url === branding ? '<header><img alt="School logo" src="/school-logo.svg"></header>' : `
      <main><img alt="School cafeteria" src="/photo.png"></main>
      <a href="./about">About</a><a href="./brand">Branding</a><a href="../other/brand">Brand guidelines</a>`;
    return { url, status: 200, type: "text/html", bytes: Buffer.from(html) };
  };
  try {
    await discovery.homepage(record, inventory);
    await discovery.fallback(record, inventory, () => true);
    assert.deepEqual(requests, [record.website, branding]);
    assert.equal(inventory.pages, 2);
    assert.ok([...inventory.assets.values()].some(({ url, likelyLogo }) => likelyLogo && url?.endsWith("/school-logo.svg")));
  } finally {
    await discovery.close();
  }
});

test("manual upload and no-logo decisions survive batch handoff and publish retry", async () => {
  const storage = await mkdtemp(path.join(tmpdir(), "nukleio-logo-review-"));
  const schools = Array.from({ length: 21 }, (_, index) => school(index));
  const image = await sharp({ create: { width: 32, height: 32, channels: 4, background: "#17654f" } }).png().toBuffer();
  let active = new Review(schools, storage, async (record, logos, progress) => {
    if (record.source_id !== schools[0].source_id) return publishedFixture(logos);
    progress?.("Uploading image to R2");
    throw new Error("Fixture Cloudflare failure");
  });
  const server = createReviewServer(active);
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    active.start();
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const origin = `http://127.0.0.1:${address.port}`;
    const state = active.summary();
    assert.deepEqual(state.next, { total: 1, ready: 0, scanning: 0, manual: 1 });
    assert.ok(state.batch);
    const batch = state.batch.id;
    const scope = { school: schools[0].id, batch };
    const endpoint = (name: string, params: Record<string, string> = scope) => `${origin}/api/${name}?${new URLSearchParams(params)}`;
    const headers = { Origin: origin, "X-Logo-Review": "1" };
    const upload = { method: "POST", headers, body: new Uint8Array(image) };
    const rejected = await fetch(endpoint("stage"), { method: "POST", body: new Uint8Array(image) });
    assert.equal(rejected.status, 403);
    const canceled = await (await fetch(endpoint("stage"), upload)).json();
    assert.equal((await fetch(endpoint("discard-staged", { ...scope, staged: canceled.staged }), { method: "POST", headers })).status, 200);
    assert.equal((await fetch(endpoint("select", { ...scope, kind: "lettermark", staged: canceled.staged }), { method: "POST", headers })).status, 409);
    const preview = await (await fetch(endpoint("stage"), upload)).json();
    const params = { ...scope, kind: "lettermark", staged: preview.staged };
    const previewBytes = Buffer.from(await (await fetch(endpoint("staged", params))).arrayBuffer());
    assert.equal((await sharp(previewBytes).metadata()).format, "webp");
    assert.equal(active.summary().batch?.schools[0].decision, undefined);
    const wrongSchool = await fetch(endpoint("select", { ...params, school: schools[1].id }), { method: "POST", headers });
    assert.equal(wrongSchool.status, 409);
    const selected = await fetch(endpoint("select", params), { method: "POST", headers });
    assert.equal(selected.status, 200);
    assert.deepEqual(await active.savedLogo(schools[0].id, "lettermark"), previewBytes);
    assert.equal(active.summary().batch?.schools[0].decision, "logo");
    assert.deepEqual(active.detail(schools[0].id).slots.map(({ status }) => status), ["saved", "open", "open"]);
    for (const record of schools.slice(1, 20)) active.finishSchool(record.id, batch);
    active.submit(batch);
    await until(() => active.summary().failures.length === 1 && active.summary().published === 19);
    assert.deepEqual(active.summary().publishProgress, { total: 20, processed: 20, failed: 1 });
    assert.match(active.summary().failures[0].error!, /Uploading image to R2 failed/);
    assert.ok(active.summary().publishLog.some((event) => event.failed));
    assert.equal(active.summary().batch?.schools[0].id, schools[20].id);
    await active.close();

    const reimported = schools.map((record) => ({ ...record, id: `${record.id}-reimported` }));
    active = new Review(reimported, storage, async (record, logos) => {
      if (record.source_id === schools[0].source_id) {
        const choice = logos.slots.lettermark;
        assert.ok(choice && "file" in choice);
        assert.equal((await sharp(await readFile(choice.file)).metadata()).format, "webp");
        assert.equal(logos.slots.seal, null);
        assert.equal(logos.slots.symbol, null);
      }
      return publishedFixture(logos);
    });
    active.start();
    active.retry();
    await until(() => active.summary().published === 20);
    assert.deepEqual(active.summary().publishProgress, { total: 1, processed: 1, failed: 0 });
    assert.equal(active.summary().failures.length, 0);
    assert.match(active.summary().publishLog[0].text, /Published Fixture School 0/);
    assert.ok(active.summary().publishLog.some((event) => event.text === "Queued 1 school for retry."));
    const next = active.summary().batch;
    assert.ok(next);
    assert.equal(next.schools.length, 1);
    active.finishSchool(reimported[20].id, next.id);
    active.submit(next.id);
    assert.equal(active.summary().batch, undefined);
    await until(() => active.summary().published === 21);
  } finally {
    server.close();
    await active.close();
    await rm(storage, { recursive: true, force: true });
  }
});

test("unfinished edits survive restart and finished logos publish with the next batch or on their own", async () => {
  const storage = await mkdtemp(path.join(tmpdir(), "nukleio-logo-follow-up-"));
  const schools = Array.from({ length: 21 }, (_, index) => school(index));
  const image = await sharp({ create: { width: 32, height: 32, channels: 4, background: "#17654f" } }).png().toBuffer();
  const published: string[] = [];
  const publish: typeof publishSchoolLogos = async (record, logos) => {
    if (Object.values(logos.slots).some(Boolean)) published.push(record.source_id);
    return publishedFixture(logos);
  };
  let review = new Review(schools, storage, publish);
  try {
    review.start();
    const [first, second, third, selected] = schools;
    const firstBatch = review.summary().batch!;
    await saveUpload(review, first.id, firstBatch.id, image);
    review.finishLater(first.id, firstBatch.id);
    review.finishLater(second.id, firstBatch.id);
    review.finishLater(third.id, firstBatch.id);
    assert.throws(() => review.submit(firstBatch.id), /Review the remaining schools/);
    await confirmUpload(review, selected.id, firstBatch.id, image);
    for (const record of schools.slice(4, 20)) review.finishSchool(record.id, firstBatch.id);
    review.submit(firstBatch.id);
    await until(() => review.summary().published === 17);
    assert.deepEqual(published, [selected.source_id]);
    await review.close();

    review = new Review(schools, storage, publish);
    review.start();
    const next = review.summary().batch!;
    assert.equal(next.schools[0].id, schools[20].id);
    assert.deepEqual(review.summary().followUps.map(({ id, decision }) => [id, decision]),
      [[first.id, "deferred"], [second.id, "deferred"], [third.id, "deferred"]]);
    assert.equal(review.detail(first.id).school.name, first.name);
    assert.equal(review.detail(first.id).slots[0].status, "saved");
    await confirmUpload(review, first.id, next.id, image);
    assert.equal(review.detail(first.id).readyFollowUp, true);
    review.clear(first.id, next.id, "lettermark");
    assert.equal(review.detail(first.id).decided, "deferred");
    await confirmUpload(review, first.id, next.id, image);
    assert.deepEqual(published, [selected.source_id]);
    review.finishSchool(schools[20].id, next.id);
    review.submit(next.id);
    await until(() => review.summary().published === 19);
    assert.equal(review.summary().batch, undefined);
    assert.deepEqual(published, [selected.source_id, first.source_id]);

    await confirmUpload(review, second.id, "", image);
    review.finishSchool(third.id, "");
    assert.deepEqual(review.summary().followUps.map(({ id, decision }) => [id, decision]), [[second.id, "logo"], [third.id, "no-logo"]]);
    review.submitReady();
    await until(() => review.summary().published === 21);
    assert.deepEqual(published, [selected.source_id, first.source_id, second.source_id]);
    assert.deepEqual(review.summary().followUps, []);
    assert.throws(() => review.submitReady(), /no finished follow-up schools/);
  } finally {
    await review.close();
    await rm(storage, { recursive: true, force: true });
  }
});

test("ChatGPT edits keep a school open across batches and save only to the pending slot", async () => {
  const storage = await mkdtemp(path.join(tmpdir(), "nukleio-logo-chat-edit-"));
  const source = await sharp({ create: { width: 24, height: 24, channels: 4, background: "#235484" } }).png().toBuffer();
  const result = await sharp({ create: { width: 18, height: 18, channels: 4, background: "#b55025" } }).png().toBuffer();
  const records = [school(0), school(1)];
  const jobs: LogoReview[] = [];
  const publish: typeof publishSchoolLogos = async (_school, logos) => {
    jobs.push(logos);
    return publishedFixture(logos);
  };
  let review = new Review(records, storage, publish);
  try {
    review.start();
    const batch = review.summary().batch!;
    review.startChatEdit(records[0].id, batch.id, "symbol");
    review.startChatEdit(records[0].id, batch.id, "seal");
    await saveUpload(review, records[0].id, batch.id, source);
    assert.equal(review.detail(records[0].id).decided, "deferred");
    assert.equal(review.detail(records[0].id).slots[0].status, "saved");
    review.finishSchool(records[1].id, batch.id);
    review.submit(batch.id);
    await until(() => review.summary().published === 1);
    await review.close();
    review = new Review(records, storage, publish);
    review.start();
    const [seal, symbol] = review.summary().pendingEdits;
    assert.equal(symbol.kind, "symbol");
    assert.equal(review.summary().batch, undefined);
    const token = await review.stageImage(records[0].id, "", { upload: result });
    await assert.rejects(review.select(records[0].id, "", "seal", { staged: token }, undefined, symbol.id), /no longer pending/);
    review.cancelChatEdit(records[0].id, "", "seal", seal.id);
    assert.throws(() => review.submitReady(), /no finished follow-up/);
    await review.select(records[0].id, "", "symbol", { staged: token }, undefined, symbol.id);
    assert.deepEqual(review.summary().pendingEdits, []);
    assert.equal(review.detail(records[0].id).readyFollowUp, true);
    review.submitReady();
    await until(() => review.summary().published === 2);
    assert.ok(jobs[1].slots.lettermark && jobs[1].slots.symbol);
    assert.equal(jobs[1].slots.seal, null);
  } finally {
    await review.close();
    await rm(storage, { recursive: true, force: true });
  }
});

async function confirmUpload(review: Review, school: string, batch: string, upload: Buffer): Promise<void> {
  await saveUpload(review, school, batch, upload);
  review.finishSchool(school, batch);
}

async function saveUpload(review: Review, school: string, batch: string, upload: Buffer): Promise<void> {
  const staged = await review.stageImage(school, batch, { upload });
  await review.select(school, batch, "lettermark", { staged });
}

test("publishes the same R2 key to rows with different local and remote IDs", async () => {
  let key: string | null = null;
  let uploaded = 0;
  let writtenLocally = false;
  const needsSourceIdentity = /source = 'CCD' AND source_id = '0001'/;
  const store = {
    async remote(sql: string) {
      assert.match(sql, needsSourceIdentity);
      if (sql.startsWith("UPDATE")) {
        assert.ok(key);
        assert.ok(sql.includes(key));
        assert.match(sql, /logo_key IS NULL/);
      }
      return [{ id: "remote-id", logo_key: key }];
    },
    async local(sql: string) {
      assert.match(sql, needsSourceIdentity);
      assert.ok(key);
      assert.ok(sql.includes(key));
      writtenLocally = true;
      return [{ id: "local-id", logo_key: key }];
    },
    async upload(objectKey: string) {
      assert.match(objectKey, /^education\/high-schools\/remote-id-[a-f\d]+\.webp$/);
      key = objectKey;
      uploaded++;
    },
  };
  const steps: string[] = [];
  await publishLogo(school(1), fileURLToPath(import.meta.url), (step) => steps.push(step), store);
  assert.deepEqual(steps, ["Checking remote D1", "Uploading image to R2", "Updating remote D1", "Updating local D1"]);
  steps.length = 0;
  await publishLogo(school(1), fileURLToPath(import.meta.url), (step) => steps.push(step), store);
  assert.deepEqual(steps, ["Checking remote D1", "Updating local D1"]);
  assert.equal(uploaded, 1);
  assert.equal(writtenLocally, true);
});

test("opens existing schools first, preserves legacy drafts and skips, and reuses the old default", async () => {
  const storage = await mkdtemp(path.join(tmpdir(), "nukleio-logo-backfill-"));
  const existing = { ...school(1), logo_key: "published/default.webp" };
  const legacy = school(2);
  const image = await sharp({ create: { width: 24, height: 24, channels: 4, background: "#17654f" } }).webp().toBuffer();
  const jobs = new Map<string, LogoReview>();
  await mkdir(path.join(storage, "selected"));
  await writeFile(path.join(storage, "selected", "legacy.webp"), image);
  await writeFile(path.join(storage, "review.json"), JSON.stringify({ decisions: {
    [JSON.stringify([legacy.source, legacy.source_id])]: { ...legacy, kind: "logo", status: "draft", file: "legacy.webp" },
    [JSON.stringify([school(3).source, school(3).source_id])]: { kind: "no-logo" },
  } }));
  const upgraded = new Review([school(0), existing, legacy, school(3)], storage, async (record, logos) => {
    jobs.set(record.source_id, logos);
    return publishedFixture(logos);
  }, undefined, async (key) => {
    assert.equal(key, existing.logo_key);
    return image;
  });
  try {
    upgraded.start();
    const initial = upgraded.summary().batch!;
    assert.equal(initial.existing, true);
    assert.deepEqual(initial.schools.map(({ id }) => id), [existing.id, legacy.id]);
    assert.deepEqual(await upgraded.savedLogo(existing.id, "existing"), image);
    assert.ok(upgraded.detail(existing.id).existing?.url);
    await upgraded.useExisting(existing.id, initial.id, "seal");
    assert.equal(upgraded.detail(existing.id).slots[1].status, "saved");
    assert.equal(upgraded.detail(existing.id).decided, "logo");
    assert.deepEqual(upgraded.detail(existing.id).slots.map(({ status }) => status), ["open", "saved", "open"]);
    await upgraded.useExisting(legacy.id, initial.id, "symbol");
    upgraded.submit(initial.id);
    assert.deepEqual(upgraded.summary().batch?.schools.map(({ id }) => id), [school(0).id]);
    assert.equal(upgraded.summary().batch?.existing, false);
    await until(() => upgraded.summary().published === 2);
    assert.deepEqual(jobs.get(existing.source_id)?.slots.seal, { key: existing.logo_key });
    assert.equal(jobs.get(existing.source_id)?.palette.source, "seal");
    assert.deepEqual(jobs.get(legacy.source_id)?.slots.symbol, { file: path.join(storage, "selected", "legacy.webp") });
  } finally {
    await upgraded.close();
    await rm(storage, { recursive: true, force: true });
  }
});

test("migration, publishing, and sync preserve typed keys and palettes across different school IDs", async () => {
  const remote = new DatabaseSync(":memory:");
  const local = new DatabaseSync(":memory:");
  const other = new DatabaseSync(":memory:");
  const { source, source_id } = school(1);
  const key = "education/high-schools/original.webp";
  const bootstrap = await readFile(path.join(import.meta.dirname, "../../../migrations/0001_initial_schema.sql"), "utf8");
  const slotsMigration = await readFile(path.join(import.meta.dirname, "../../../migrations/0005_school_logo_slots.sql"), "utf8");
  const migration = await readFile(path.join(import.meta.dirname, "../../../migrations/0006_school_logo_fields_and_palette.sql"), "utf8");
  const file = fileURLToPath(import.meta.url);
  const uploaded: string[] = [];
  async function sql(db: DatabaseSync, value: string) {
    return db.prepare(value).all() as LogoRow[];
  }
  try {
    for (const [db, id] of [[remote, "remote-id"], [local, "local-id"], [other, "other-id"]] as const) {
      db.exec(bootstrap);
      db.prepare(`INSERT INTO educational_institutions (id, source, source_id, name, normalized_name, category, logo_key)
VALUES (?, ?, ?, 'Fixture School', 'fixture school', 'high_school', ?)`).run(id, source, source_id, key);
      db.exec(slotsMigration);
      if (db !== other) {
        db.prepare("INSERT INTO school_logo_slots (school_id, kind, logo_key) VALUES (?, 'lettermark', NULL), (?, 'seal', ?), (?, 'symbol', NULL)").run(id, id, key, id);
      }
      db.exec(migration);
      const copied = db.prepare("SELECT logo_key, seal_logo, logo_reviewed_at, palette_reviewed_at FROM educational_institutions").get()!;
      assert.equal(copied.logo_key, key);
      assert.equal(copied.seal_logo, db === other ? null : key);
      assert.equal(Boolean(copied.logo_reviewed_at), db !== other);
      assert.equal(copied.palette_reviewed_at, null);
    }
    const store = { remote: (value: string) => sql(remote, value), local: (value: string) => sql(local, value),
      async upload(object: string) { uploaded.push(object); } };
    const palette = { primary: "#175694", secondary: null, mode: "manual", source: "lettermark" } as const;
    const review: LogoReview = { slots: { lettermark: { file }, seal: { key }, symbol: null }, palette };
    const published = await publishSchoolLogos(school(1), review, undefined, store);
    assert.equal(published.logo_key, key);
    assert.equal(uploaded.length, 1);
    assert.equal(published.lettermark_logo, uploaded[0]);
    assert.equal(published.seal_logo, key);
    assert.equal(published.symbol_logo, null);
    assert.equal(published.palette_source_key, uploaded[0]);
    assert.equal(published.primary_color, palette.primary);
    assert.equal(local.prepare("SELECT lettermark_logo FROM educational_institutions WHERE id = 'local-id'").get()?.lettermark_logo, uploaded[0]);
    await publishSchoolLogos(school(1), { ...review, palette: { ...palette, primary: "#ffffff" } }, undefined, store);
    assert.equal(uploaded.length, 1);
    assert.equal(remote.prepare("SELECT primary_color FROM educational_institutions").get()?.primary_color, palette.primary);
    const plan = planLogoSync([{ ...published, source, source_id }], [{ source, source_id, logo_key: key }]);
    other.exec(buildLocalLogoUpdates(plan.updates));
    const synced = other.prepare("SELECT logo_key, symbol_logo, primary_color FROM educational_institutions WHERE id = 'other-id'").get()!;
    assert.equal(synced.logo_key, key);
    assert.equal(synced.symbol_logo, null);
    assert.equal(synced.primary_color, palette.primary);
  } finally {
    remote.close();
    local.close();
    other.close();
  }
});

test("recommends meaningful colors past a monochrome lettermark and accepts an explicit palette override", async () => {
  const fixture = (content: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">${content}</svg>`);
  const lettermark = fixture('<rect width="64" height="64" fill="white"/><rect x="16" y="16" width="32" height="32" fill="#111111"/>');
  const symbol = fixture('<rect x="10" y="10" width="29" height="44" fill="#16417a"/><rect x="39" y="10" width="15" height="44" fill="#f8aa29"/>');
  const seal = fixture('<rect width="64" height="64" fill="#40703e"/>');
  const suggestions = { lettermark: await suggestPalette(lettermark), symbol: await suggestPalette(symbol), seal: await suggestPalette(seal) };
  assert.equal(suggestions.lettermark.primary, "#111111");
  assert.equal(suggestions.lettermark.secondary, null);
  assert.deepEqual(autoPalette(suggestions), { primary: "#16417a", secondary: "#f8aa29", mode: "auto", source: "symbol" });

  const storage = await mkdtemp(path.join(tmpdir(), "nukleio-logo-color-only-"));
  const typed = { ...school(1), logo_reviewed_at: "checked", logo_key: "old.webp", lettermark_logo: "old.webp", symbol_logo: "mascot.webp", seal_logo: null };
  const jobs: LogoReview[] = [];
  const review = new Review([school(0), typed], storage, async (_school, logos) => {
    jobs.push(logos);
    return publishedFixture(logos);
  }, undefined, async (key) => key === "old.webp" ? lettermark : symbol);
  try {
    review.start();
    const batch = review.summary().batch!;
    assert.equal(batch.existing, true);
    assert.equal(review.detail(typed.id).decided, undefined);
    await until(() => review.detail(typed.id).palette.ready);
    assert.equal(review.detail(typed.id).palette.value.source, "symbol");
    await review.editPalette(typed.id, batch.id, "lettermark", { mode: "manual", primary: "#004466", secondary: null });
    review.submit(batch.id);
    await until(() => review.summary().published === 1);
    assert.equal(review.summary().batch?.existing, false);
    assert.deepEqual(jobs[0].palette, { primary: "#004466", secondary: null, mode: "manual", source: "lettermark" });
    assert.deepEqual(jobs[0].slots, { lettermark: { key: "old.webp" }, seal: null, symbol: { key: "mascot.webp" } });
  } finally {
    await review.close();
    await rm(storage, { recursive: true, force: true });
  }
});

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail("Publishing did not reach the expected state.");
}
