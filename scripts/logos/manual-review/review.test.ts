import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { publishLogo, type School } from "./catalog.js";
import { collectPage, Discovery, insideSchool, newInventory } from "./discovery.js";
import { Review } from "./review.js";
import { createReviewServer } from "./server.js";

function school(id: number, website: string | null = null): School {
  return { id: `id-${id}`, source: "CCD", source_id: `000${id}`, name: `Fixture School ${id}`, normalized_name: `fixture school ${id}`,
    category: "high_school", city: "Boston", state: "MA", website };
}

test("keeps logo and lower-ranked assets and follows links inside the school section", () => {
  const fixture = school(1, "https://district.example/schools/fixture/home");
  const inventory = newInventory(fixture);
  collectPage(inventory, fixture, fixture.website!, `
    <header><img alt="Fixture School logo" src="https://cdn.example/crest.svg"></header>
    <main><picture><source srcset="/photos/small.jpg 1x, /photos/large.jpg 2x"><img src="/photos/cafe.jpg"></picture>
      <div class="menu" style="background: url(/menu.png)"></div>
      <svg viewBox="0 0 20 20"><title>Arrows</title><path d="M0 0L15 15"/></svg>
      <a href="/schools/fixture/staff">Staff</a><a href="/schools/different/staff">Different school</a>
      <a href="https://elsewhere.example/schools/fixture/staff">Different host</a>
    </main>`);
  const assets = [...inventory.assets.values()].sort((a, b) => b.rank - a.rank);
  assert.equal(assets[0].url, "https://cdn.example/crest.svg");
  assert.equal(assets.length, 6);
  assert.ok(assets.some((asset) => asset.svg?.includes("Arrows")));
  assert.ok(inventory.pending.has("https://district.example/schools/fixture/staff"));
  assert.ok(!inventory.pending.has("https://district.example/schools/different/staff"));
  assert.ok(!insideSchool("https://elsewhere.example/schools/fixture/staff", fixture.website!));
  assert.equal(newInventory(school(2, "https://www.instagram.com/school")).status, "manual");
});

test("prioritizes the next schools and makes their galleries reviewable while deeper pages wait", async () => {
  const storage = await mkdtemp(path.join(tmpdir(), "nukleio-logo-prefetch-"));
  const schools = Array.from({ length: 40 }, (_, index) => school(index, `https://school-${index}.example/`));
  const image = await sharp({ create: { width: 12, height: 12, channels: 4, background: "#17654f" } }).png().toBuffer();
  const discovery = new Discovery();
  const started: string[] = [];
  let wakeHomepages!: () => void;
  const homepages = new Promise<void>((resolve) => { wakeHomepages = resolve; });
  let wakeDeeper!: () => void;
  const deeper = new Promise<void>((resolve) => { wakeDeeper = resolve; });
  let deepCount = 0;
  let mostDeep = 0;
  discovery.crawl = async (record, inventory, budget, reviewing, onAssets) => {
    assert.equal(budget, 1);
    const page = inventory.pending.values().next().value!;
    const first = inventory.visited.size === 0;
    inventory.pending.delete(page);
    inventory.visited.add(page);
    if (first) {
      started.push(record.id);
      await homepages;
      if (!reviewing()) return;
      inventory.pending.add(`${page}about`);
    } else {
      mostDeep = Math.max(mostDeep, ++deepCount);
      await deeper;
      deepCount--;
    }
    const count = first ? (record.id === "id-20" ? 30 : 1) : 1;
    for (let i = 0; i < count; i++) {
      const id = `${first ? "home" : "about"}-${i}`;
      inventory.assets.set(id, { id, image, url: null, page, metadata: "School logo", source: "fixture", rank: 30 - i });
    }
    inventory.pages++;
    inventory.status = "ready";
    onAssets?.();
  };
  const review = new Review(schools, storage, async () => "fixture-key", discovery);
  try {
    review.start();
    await until(() => started.length === 10);
    assert.deepEqual(started, [0, 20, 1, 21, 2, 22, 3, 23, 4, 24].map((index) => `id-${index}`));
    assert.deepEqual(review.summary().next, { total: 20, ready: 0, scanning: 20, manual: 0 });
    wakeHomepages();
    await until(() => started.length === 40 && review.summary().next?.ready === 20 && deepCount === 6);
    assert.deepEqual(review.summary().next, { total: 20, ready: 20, scanning: 20, manual: 0 });
    const first = review.summary().batch!;
    for (const row of first.schools) review.setNoLogo(row.id, first.id);
    review.submit(first.id);
    const promoted = review.detail("id-20");
    assert.equal(promoted.reviewable, true);
    assert.equal(promoted.status, "crawling");
    assert.equal(promoted.assets.length, 30);
    assert.equal((await sharp(await review.image("id-20", "home-29", false)).metadata()).format, "webp");
    wakeDeeper();
    await until(() => review.detail("id-20").assets.some((asset) => asset.id === "about-0"));
    assert.equal(mostDeep, 6);
  } finally {
    wakeHomepages();
    wakeDeeper();
    await review.close();
    await rm(storage, { recursive: true, force: true });
  }
});

test("manual upload and no-logo decisions survive batch handoff and publish retry", async () => {
  const storage = await mkdtemp(path.join(tmpdir(), "nukleio-logo-review-"));
  const schools = Array.from({ length: 21 }, (_, index) => school(index));
  const image = await sharp({ create: { width: 32, height: 32, channels: 4, background: "#17654f" } }).png().toBuffer();
  let active = new Review(schools, storage, async (_record, _file, progress) => {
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
    assert.equal((await fetch(endpoint("select", { ...scope, staged: canceled.staged }), { method: "POST", headers })).status, 409);
    const preview = await (await fetch(endpoint("stage"), upload)).json();
    const params = { ...scope, staged: preview.staged };
    const previewBytes = Buffer.from(await (await fetch(endpoint("staged", params))).arrayBuffer());
    assert.equal((await sharp(previewBytes).metadata()).format, "webp");
    assert.equal(active.summary().batch?.schools[0].decision, undefined);
    const wrongSchool = await fetch(endpoint("select", { ...params, school: schools[1].id }), { method: "POST", headers });
    assert.equal(wrongSchool.status, 409);
    const selected = await fetch(endpoint("select", params), { method: "POST", headers });
    assert.equal(selected.status, 200);
    assert.deepEqual(active.selected(schools[0].id), previewBytes);
    for (const record of schools.slice(1, 20)) active.setNoLogo(record.id, batch);
    active.submit(batch);
    await until(() => active.summary().failures.length === 1);
    assert.deepEqual(active.summary().publishProgress, { total: 1, processed: 1, failed: 1 });
    assert.match(active.summary().failures[0].error!, /Uploading image to R2 failed/);
    assert.equal(active.summary().publishLog[0].failed, true);
    assert.equal(active.summary().batch?.schools[0].id, schools[20].id);
    await active.close();

    const reimported = schools.map((record) => ({ ...record, id: `${record.id}-reimported` }));
    active = new Review(reimported, storage, async (record, file) => {
      assert.equal(record.source_id, schools[0].source_id);
      assert.equal((await sharp(await readFile(file)).metadata()).format, "webp");
      return "fixture-key";
    });
    active.start();
    active.retry();
    await until(() => active.summary().published === 1);
    assert.deepEqual(active.summary().publishProgress, { total: 1, processed: 1, failed: 0 });
    assert.equal(active.summary().failures.length, 0);
    assert.match(active.summary().publishLog[0].text, /Published Fixture School 0/);
    assert.ok(active.summary().publishLog.some((event) => event.text === "Queued 1 logo for retry."));
    const next = active.summary().batch;
    assert.ok(next);
    assert.equal(next.schools.length, 1);
    active.setNoLogo(reimported[20].id, next.id);
    active.submit(next.id);
    assert.equal(active.summary().batch, undefined);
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
  const publish: typeof publishLogo = async (record) => {
    published.push(record.source_id);
    return "fixture-key";
  };
  let review = new Review(schools, storage, publish);
  try {
    review.start();
    const [first, second, third, selected] = schools;
    const firstBatch = review.summary().batch!;
    review.finishLater(first.id, firstBatch.id);
    review.finishLater(second.id, firstBatch.id);
    review.finishLater(third.id, firstBatch.id);
    assert.throws(() => review.submit(firstBatch.id), /Review the remaining schools/);
    await confirmUpload(review, selected.id, firstBatch.id, image);
    for (const record of schools.slice(4, 20)) review.setNoLogo(record.id, firstBatch.id);
    review.submit(firstBatch.id);
    await until(() => review.summary().published === 1);
    assert.deepEqual(published, [selected.source_id]);
    await review.close();

    review = new Review(schools, storage, publish);
    review.start();
    const next = review.summary().batch!;
    assert.equal(next.schools[0].id, schools[20].id);
    assert.deepEqual(review.summary().followUps.map(({ id, decision }) => [id, decision]),
      [[first.id, "deferred"], [second.id, "deferred"], [third.id, "deferred"]]);
    assert.equal(review.detail(first.id).school.name, first.name);
    await confirmUpload(review, first.id, next.id, image);
    assert.equal(review.detail(first.id).readyFollowUp, true);
    review.clear(first.id, next.id);
    assert.equal(review.detail(first.id).decided, "deferred");
    await confirmUpload(review, first.id, next.id, image);
    assert.deepEqual(published, [selected.source_id]);
    review.setNoLogo(schools[20].id, next.id);
    review.submit(next.id);
    await until(() => review.summary().published === 2);
    assert.equal(review.summary().batch, undefined);
    assert.deepEqual(published, [selected.source_id, first.source_id]);

    await confirmUpload(review, second.id, "", image);
    review.setNoLogo(third.id, "");
    assert.deepEqual(review.summary().followUps.map(({ id, decision }) => [id, decision]), [[second.id, "logo"]]);
    review.submitReady();
    await until(() => review.summary().published === 3);
    assert.deepEqual(published, [selected.source_id, first.source_id, second.source_id]);
    assert.deepEqual(review.summary().followUps, []);
    assert.throws(() => review.submitReady(), /no finished follow-up logos/);
  } finally {
    await review.close();
    await rm(storage, { recursive: true, force: true });
  }
});

async function confirmUpload(review: Review, school: string, batch: string, upload: Buffer): Promise<void> {
  const staged = await review.stageImage(school, batch, { upload });
  await review.select(school, batch, { staged });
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

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail("Publishing did not reach the expected state.");
}
