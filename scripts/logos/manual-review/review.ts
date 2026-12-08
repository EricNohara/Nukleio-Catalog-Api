import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { renderableSvg } from "../scrape-website-logos.js";
import { publishLogo, type School, type SchoolIdentity } from "./catalog.js";
import { Discovery, message, newInventory, PAGE_BUDGET, type Asset, type Inventory } from "./discovery.js";

export const IMAGE_LIMIT = 12 * 1024 * 1024;
const BATCH_SIZE = 20;
const PRIMED_PREVIEWS = 16;
const PUBLISH_LOG_LIMIT = 24;

type Selection = SchoolIdentity & {
  kind: "logo";
  file: string;
  name: string;
  status: "draft" | "queued" | "failed" | "published";
  deferred?: true;
  error?: string;
};
type Decision = Selection | { kind: "no-logo" } | { kind: "deferred" };
type Batch = { id: string; schools: string[] };
type State = { decisions: Record<string, Decision>; batch?: Batch; next?: Batch };

type ImageFiles = { full: Buffer; thumbnail: Buffer };
type SchoolReview = { school: School; inventory: Inventory; previews: Map<string, Promise<ImageFiles>> };
type PublishEvent = { time: string; text: string; failed: boolean };

function decisionKey(school: SchoolIdentity): string {
  return JSON.stringify([school.source, school.source_id]);
}

function isReadyFollowUp(decision: Decision | undefined): boolean {
  return decision?.kind === "logo" && decision.deferred === true && decision.status === "draft";
}

function isFollowUp(decision: Decision | undefined): boolean {
  return decision?.kind === "deferred" || isReadyFollowUp(decision);
}

class WorkQueue {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>, priority = false): Promise<T> {
    if (this.running >= this.limit) {
      await new Promise<void>((resolve) => priority ? this.waiting.unshift(resolve) : this.waiting.push(resolve));
    } else this.running++;
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}

export class Review {
  private state: State;
  private readonly stateFile: string;
  private readonly selectedDir: string;
  private readonly schoolById: Map<string, School>;
  private readonly schoolByKey: Map<string, School>;
  private readonly reviews = new Map<string, SchoolReview>();
  private readonly crawler = new WorkQueue(5);
  private readonly prefetch = new WorkQueue(3);
  private readonly previews = new WorkQueue(10);
  private readonly discovery = new Discovery();
  private publishing = false;
  private currentPublish?: { name: string; step: string };
  private readonly publishLog: PublishEvent[] = [];

  constructor(schools: School[], storage: string, private readonly publish = publishLogo) {
    this.stateFile = path.join(storage, "review.json");
    this.selectedDir = path.join(storage, "selected");
    mkdirSync(this.selectedDir, { recursive: true });
    this.schoolById = new Map(schools.map((school) => [school.id, school]));
    this.schoolByKey = new Map(schools.map((school) => [decisionKey(school), school]));
    this.state = existsSync(this.stateFile) ? JSON.parse(readFileSync(this.stateFile, "utf8")) : { decisions: {} };
    for (const batch of [this.state.batch, this.state.next]) {
      if (batch) batch.schools = batch.schools.filter((key) => this.schoolByKey.has(key));
    }
  }

  start(): void {
    this.fillBatches();
    const queued = Object.values(this.state.decisions).filter((row) => row.kind === "logo" && row.status === "queued").length;
    if (queued) this.logPublishing(`Resuming ${queued} queued ${queued === 1 ? "logo" : "logos"}.`);
    void this.publishQueued();
  }

  close(): Promise<void> {
    return this.discovery.close();
  }

  private save(update: (state: State) => void): void {
    const state = structuredClone(this.state);
    update(state);
    const temporary = `${this.stateFile}.tmp`;
    writeFileSync(temporary, JSON.stringify(state), { flush: true });
    renameSync(temporary, this.stateFile);
    this.state = state;
  }

  private fillBatches(): void {
    const assigned = new Set([...(this.state.batch?.schools ?? []), ...(this.state.next?.schools ?? [])]);
    const remaining: string[] = [];
    for (const key of this.schoolByKey.keys()) {
      if (!assigned.has(key) && !this.state.decisions[key]) remaining.push(key);
      if (remaining.length >= BATCH_SIZE * 2) break;
    }
    if (!this.state.batch?.schools.length || !this.state.next?.schools.length) {
      this.save((state) => {
        if (!state.batch?.schools.length) state.batch = state.next?.schools.length ? state.next : undefined;
        if (state.batch === state.next) state.next = undefined;
        if (!state.batch && remaining.length) state.batch = { id: randomUUID(), schools: remaining.splice(0, BATCH_SIZE) };
        if (!state.next?.schools.length && remaining.length) state.next = { id: randomUUID(), schools: remaining.splice(0, BATCH_SIZE) };
      });
    }
    for (const batch of [this.state.batch, this.state.next]) {
      for (const key of batch?.schools ?? []) {
        const school = this.schoolByKey.get(key)!;
        const id = school.id;
        if (this.reviews.has(id)) continue;
        const review = { school, inventory: newInventory(school), previews: new Map() };
        this.reviews.set(id, review);
        if (review.inventory.status === "waiting" && !this.decision(id)) void this.prepare(review, false, batch === this.state.next);
      }
    }
  }

  private async prepare(review: SchoolReview, priority = false, ahead = false, budget = 1): Promise<void> {
    review.inventory.status = "crawling";
    const worker = ahead ? this.prefetch : this.crawler;
    const reviewing = () => {
      const decision = this.decision(review.school.id);
      return this.reviews.has(review.school.id) && (!decision || isFollowUp(decision));
    };
    let continueScan = false;
    await worker.run(async () => {
      try {
        await this.discovery.crawl(review.school, review.inventory, budget, reviewing);
        if (!reviewing()) return;
        for (const asset of this.sortedAssets(review).slice(0, PRIMED_PREVIEWS)) {
          void this.preview(review, asset).catch(() => {});
        }
        continueScan = budget === 1 && review.inventory.pending.size > 0;
      } catch (error) {
        review.inventory.notes.add(`Asset collection stopped. ${message(error)}`);
        review.inventory.status = review.inventory.pages ? "ready" : "manual";
      }
    }, priority);
    if (continueScan) void this.prepare(review, false, ahead, PAGE_BUDGET - 1);
  }

  private decision(id: string): Decision | undefined {
    const school = this.schoolById.get(id);
    return school && this.state.decisions[decisionKey(school)];
  }

  summary() {
    const { batch, next, decisions } = this.state;
    const entries = Object.entries(decisions);
    const rows = entries.map(([, decision]) => decision).filter((value): value is Selection => value.kind === "logo");
    const followUps = entries.flatMap(([key, decision]) => {
      const school = this.schoolByKey.get(key);
      if (!school || !isFollowUp(decision)) return [];
      return [{ id: school.id, name: school.name, city: school.city, state: school.state,
        decision: decision.kind, inBatch: batch?.schools.includes(key) ?? false }];
    });
    return {
      batch: batch && { id: batch.id, schools: batch.schools.map((key) => {
        const { school, inventory } = this.reviews.get(this.schoolByKey.get(key)!.id)!;
        return { id: school.id, name: school.name, city: school.city, state: school.state, status: inventory.status,
          available: inventory.assets.size > 0 || inventory.status === "ready" || inventory.status === "manual", decision: decisions[key]?.kind };
      }) },
      next: next && { total: next.schools.length, ready: next.schools.filter((key) =>
        ["ready", "manual"].includes(this.reviews.get(this.schoolByKey.get(key)!.id)!.inventory.status)).length },
      followUps,
      publishing: rows.filter((row) => row.status === "queued").length,
      published: rows.filter((row) => row.status === "published").length,
      currentPublish: this.currentPublish,
      publishLog: this.publishLog.slice(),
      failures: rows.filter((row) => row.status === "failed").map(({ name, error }) => ({ name, error })),
    };
  }

  private schoolReview(id: string, batchId?: string): SchoolReview {
    const batch = this.state.batch;
    const school = this.schoolById.get(id);
    if (batchId !== undefined && batchId !== (batch?.id ?? "")) {
      throw new ReviewError(409, "The active batch changed. Refresh the review and try again.");
    }
    if (!school || (!batch?.schools.includes(decisionKey(school)) && !isFollowUp(this.decision(id)))) {
      throw new ReviewError(409, "This school is no longer in the review queue.");
    }
    const existing = this.reviews.get(id);
    if (existing) return existing;
    const review: SchoolReview = { school, inventory: newInventory(school), previews: new Map() };
    this.reviews.set(id, review);
    return review;
  }

  private sortedAssets(review: SchoolReview): Asset[] {
    return [...review.inventory.assets.values()].sort((a, b) => b.rank - a.rank);
  }

  detail(id: string) {
    const review = this.schoolReview(id);
    const { inventory, school } = review;
    const decision = this.decision(id);
    if (inventory.status === "waiting" && (!decision || isFollowUp(decision))) void this.prepare(review, true);
    return {
      school, pages: inventory.pages, notes: [...inventory.notes], more: inventory.pending.size > 0 && inventory.status === "ready",
      status: inventory.status, website: inventory.root,
      decided: decision?.kind, readyFollowUp: isReadyFollowUp(decision),
      assets: this.sortedAssets(review).map(({ id: assetId, url, page, source, metadata }) =>
        ({ id: assetId, url: url?.startsWith("data:") ? null : url, page, source, metadata })),
    };
  }

  more(id: string, batchId: string): void {
    const review = this.schoolReview(id, batchId);
    if (review.inventory.status === "ready" && review.inventory.pending.size) void this.prepare(review, true, false, PAGE_BUDGET);
  }

  private preview(review: SchoolReview, asset: Asset, priority = false): Promise<ImageFiles> {
    const existing = review.previews.get(asset.id);
    if (existing) {
      if (priority) {
        review.previews.delete(asset.id);
        review.previews.set(asset.id, existing);
      }
      return existing;
    }
    const result = this.previews.run(async () => {
      const bytes = asset.image ?? (asset.svg
        ? await renderableSvg(asset.svg, asset.page, async (url) => (await this.discovery.web.read(url, IMAGE_LIMIT, asset.page)).bytes.toString())
        : await this.imageBytes(asset.url!, asset.page));
      const full = await normalizeImage(bytes);
      const thumbnail = await sharp(full).resize(280, 180, { fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
      return { full, thumbnail };
    }, priority);
    review.previews.set(asset.id, result);
    if (review.previews.size > 80) review.previews.delete(review.previews.keys().next().value!);
    return result;
  }

  private async imageBytes(url: string, referer?: string): Promise<Buffer> {
    const data = url.match(/^data:image\/[\w.+-]+(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/i);
    if (data) {
      if (url.length > IMAGE_LIMIT * 2) throw new ReviewError(413, "Image exceeds the 12 MB limit.");
      return Buffer.from(data[1] ? data[2] : decodeURIComponent(data[2]), data[1] ? "base64" : "utf8");
    }
    if (url.length > 16_384 || !/^https?:\/\//i.test(url)) throw new ReviewError(422, "Paste an image or a direct image address.");
    const { bytes } = await this.discovery.web.read(url, IMAGE_LIMIT, referer);
    return bytes;
  }

  async image(id: string, assetId: string, full: boolean): Promise<Buffer> {
    const review = this.schoolReview(id);
    const asset = review.inventory.assets.get(assetId);
    if (!asset) throw new ReviewError(404, "Asset unavailable.");
    const image = await this.preview(review, asset, true);
    return full ? image.full : image.thumbnail;
  }

  async select(id: string, batch: string, input: { asset?: string; url?: string; upload?: Buffer }): Promise<void> {
    const { school } = this.schoolReview(id, batch);
    const bytes = input.asset ? await this.image(id, input.asset, true) : await normalizeImage(
      input.upload ?? await this.imageBytes(input.url ?? ""),
    );
    const file = createHash("sha256").update(school.id).update(bytes).digest("hex") + ".webp";
    await writeFile(path.join(this.selectedDir, file), bytes, { flush: true });
    this.schoolReview(id, batch);
    const deferred = isFollowUp(this.decision(id));
    this.save((state) => {
      const { source, source_id, category, name } = school;
      state.decisions[decisionKey(school)] = { kind: "logo", file, name, source, source_id, category, status: "draft",
        ...(deferred ? { deferred: true } : {}) };
    });
  }

  selected(id: string): Buffer {
    this.schoolReview(id);
    const decision = this.decision(id);
    if (decision?.kind !== "logo") throw new ReviewError(404, "No image selected.");
    return readFileSync(path.join(this.selectedDir, decision.file));
  }

  setNoLogo(id: string, batch: string): void {
    const { school } = this.schoolReview(id, batch);
    const key = decisionKey(school);
    this.save((state) => { state.decisions[key] = { kind: "no-logo" }; });
    if (!this.state.batch?.schools.includes(key)) this.reviews.delete(id);
  }

  finishLater(id: string, batch: string): void {
    const { school } = this.schoolReview(id, batch);
    this.save((state) => { state.decisions[decisionKey(school)] = { kind: "deferred" }; });
  }

  clear(id: string, batch: string): void {
    const review = this.schoolReview(id, batch);
    const key = decisionKey(review.school);
    if (isReadyFollowUp(this.state.decisions[key])) {
      this.save((state) => { state.decisions[key] = { kind: "deferred" }; });
    } else if (this.state.batch?.schools.includes(key)) {
      this.save((state) => { delete state.decisions[key]; });
    } else {
      throw new ReviewError(409, "This school is already waiting for an image.");
    }
    if (["waiting", "ready"].includes(review.inventory.status) && review.inventory.pending.size) {
      void this.prepare(review, true, false, review.inventory.pages ? PAGE_BUDGET : 1);
    }
  }

  submit(batchId: string): void {
    const batch = this.state.batch;
    if (!batch || batch.id !== batchId) throw new ReviewError(409, "This batch has already moved on.");
    if (batch.schools.some((key) => !this.state.decisions[key])) throw new ReviewError(409, "Review the remaining schools first.");
    const ready = this.readyFollowUpKeys();
    const queued = [...batch.schools.filter((key) => this.state.decisions[key].kind === "logo"), ...ready];
    this.save((state) => {
      for (const key of queued) {
        const decision = state.decisions[key];
        if (decision.kind === "logo") decision.status = "queued";
      }
      state.batch = state.next;
      state.next = undefined;
    });
    for (const key of [...batch.schools, ...ready]) {
      if (!isFollowUp(this.state.decisions[key])) this.reviews.delete(this.schoolByKey.get(key)!.id);
    }
    this.fillBatches();
    const followUp = ready.length ? ` including ${ready.length} finished later` : "";
    this.logPublishing(queued.length ? `Queued ${queued.length} ${queued.length === 1 ? "logo" : "logos"} from the batch${followUp}.` : "Batch completed with no logos to publish.");
    void this.publishQueued();
  }

  private readyFollowUpKeys(): string[] {
    const current = new Set(this.state.batch?.schools);
    return Object.entries(this.state.decisions).flatMap(([key, decision]) =>
      isReadyFollowUp(decision) && !current.has(key) && this.schoolByKey.has(key) ? [key] : []);
  }

  submitReady(): void {
    const ready = this.readyFollowUpKeys();
    if (!ready.length) throw new ReviewError(409, "There are no finished follow-up logos ready to publish.");
    this.save((state) => {
      for (const key of ready) {
        const decision = state.decisions[key];
        if (decision.kind === "logo") decision.status = "queued";
      }
    });
    for (const key of ready) this.reviews.delete(this.schoolByKey.get(key)!.id);
    this.logPublishing(`Queued ${ready.length} ${ready.length === 1 ? "logo" : "logos"} finished later.`);
    void this.publishQueued();
  }

  retry(): void {
    let queued = 0;
    this.save((state) => {
      for (const decision of Object.values(state.decisions)) {
        if (decision.kind === "logo" && decision.status === "failed") {
          decision.status = "queued";
          delete decision.error;
          queued++;
        }
      }
    });
    if (queued) this.logPublishing(`Queued ${queued} ${queued === 1 ? "logo" : "logos"} for retry.`);
    void this.publishQueued();
  }

  private logPublishing(text: string, failed = false): void {
    const time = new Date().toISOString();
    this.publishLog.unshift({ time, text, failed });
    if (this.publishLog.length > PUBLISH_LOG_LIMIT) this.publishLog.pop();
    const line = `[${time}] Logo publishing · ${text}`;
    if (failed) console.error(line);
    else console.log(line);
  }

  private async publishQueued(): Promise<void> {
    if (this.publishing) return;
    this.publishing = true;
    try {
      for (;;) {
        const row = Object.entries(this.state.decisions).find(([, decision]) => decision.kind === "logo" && decision.status === "queued");
        if (!row) return;
        const [key, decision] = row as [string, Selection];
        let error: string | undefined;
        this.currentPublish = { name: decision.name, step: "Starting" };
        this.logPublishing(`Publishing ${decision.name}.`);
        try {
          const { source, source_id, category } = decision;
          await this.publish({ source, source_id, category }, path.join(this.selectedDir, decision.file), (step) => {
            this.currentPublish = { name: decision.name, step };
          });
        } catch (reason) {
          error = `${this.currentPublish.step} failed. ${message(reason)}`;
        }
        this.save((state) => {
          const selection = state.decisions[key] as Selection;
          selection.status = error ? "failed" : "published";
          if (error) selection.error = error;
        });
        this.logPublishing(error ? `${decision.name} · ${error}` : `Published ${decision.name}.`, Boolean(error));
        this.currentPublish = undefined;
      }
    } catch (error) {
      this.logPublishing(`Could not save publishing progress. ${message(error)}`, true);
    } finally {
      this.currentPublish = undefined;
      this.publishing = false;
    }
  }
}

async function normalizeImage(bytes: Buffer): Promise<Buffer> {
  if (bytes.length > IMAGE_LIMIT) throw new ReviewError(413, "Image exceeds the 12 MB limit.");
  // Sharp does not decode ICO containers. Extract the highest-resolution PNG entry when available.
  if (bytes.length > 22 && bytes.readUInt32LE(0) === 0x00010000) {
    const entries = Array.from({ length: Math.min(bytes.readUInt16LE(4), Math.floor((bytes.length - 6) / 16)) }, (_, index) => 6 + 16 * index);
    const pngs = entries.map((entry) => {
      const offset = bytes.readUInt32LE(entry + 12);
      return bytes.subarray(offset, offset + bytes.readUInt32LE(entry + 8));
    }).filter((image) => image.length >= 24 && image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
      .sort((left, right) => right.readUInt32BE(16) * right.readUInt32BE(20) - left.readUInt32BE(16) * left.readUInt32BE(20));
    if (pngs.length) bytes = pngs[0];
  }
  const options = { limitInputPixels: 50_000_000, animated: false };
  try {
    const metadata = await sharp(bytes, options).metadata();
    const density = metadata.format === "svg" ? Math.min(600, Math.max(72, 72 * 1200 / Math.max(metadata.width, metadata.height))) : 72;
    return await sharp(bytes, { ...options, density }).rotate().resize(1200, 1200, {
      fit: "inside", withoutEnlargement: true,
    }).webp().toBuffer();
  } catch {
    throw new ReviewError(422, "This image could not be decoded. Open the original and copy or save the image as PNG, JPEG, or WebP.");
  }
}

export class ReviewError extends Error {
  constructor(readonly status: number, text: string) { super(text); }
}
