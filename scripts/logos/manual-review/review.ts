import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { normalizeUrl, renderableSvg } from "../scrape-website-logos.js";
import { publishLogo, type School, type SchoolIdentity } from "./catalog.js";
import { Discovery, message, newInventory, PAGE_BUDGET, type Asset, type Inventory } from "./discovery.js";

export const IMAGE_LIMIT = 12 * 1024 * 1024;
const BATCH_SIZE = 20;
const PRIMED_PREVIEWS = 25;
const REVIEWABLE_PREVIEWS = 8;
const PREVIEW_CACHE_LIMIT = 80;
const PUBLISH_LOG_LIMIT = 24;
const STAGED_IMAGE_LIMIT = 16;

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
type ManualImage = { url: string; referer?: string } | { upload: Buffer };
type StagedImage = { school: string; batch: string; bytes: Buffer };
type Preview = {
  result: Promise<ImageFiles>;
  status: "pending" | "ready" | "failed";
  foreground: boolean;
  primeRank?: number;
};
type SchoolReview = {
  school: School;
  key: string;
  inventory: Inventory;
  previews: Map<string, Preview>;
  primed: Set<string>;
  scanning: boolean;
  reviewable: boolean;
  previewTarget?: number;
};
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
  private backgroundRunning = 0;
  private dispatchPending = false;
  private readonly waiting: Array<{ priority: () => number; background: () => boolean; start: (background: boolean) => void }> = [];

  constructor(private readonly limit: number, private readonly backgroundLimit: number) {}

  async run<T>(task: () => Promise<T>, priority: () => number, background: () => boolean): Promise<T> {
    const inBackground = await new Promise<boolean>((start) => {
      this.waiting.push({ priority, background, start });
      this.dispatch();
    });
    try {
      return await task();
    } finally {
      this.running--;
      if (inBackground) this.backgroundRunning--;
      this.dispatch();
    }
  }

  dispatch(): void {
    if (this.dispatchPending) return;
    this.dispatchPending = true;
    queueMicrotask(() => {
      this.dispatchPending = false;
      while (this.running < this.limit) {
        let best = -1;
        let priority = Infinity;
        for (const [index, work] of this.waiting.entries()) {
          if (work.background() && this.backgroundRunning >= this.backgroundLimit) continue;
          const candidate = work.priority();
          if (candidate < priority) {
            best = index;
            priority = candidate;
          }
        }
        if (best < 0) return;
        const [work] = this.waiting.splice(best, 1);
        const background = work.background();
        this.running++;
        if (background) this.backgroundRunning++;
        work.start(background);
      }
    });
  }
}

export class Review {
  private state: State;
  private readonly stateFile: string;
  private readonly selectedDir: string;
  private readonly schoolById: Map<string, School>;
  private readonly schoolByKey: Map<string, School>;
  private readonly reviews = new Map<string, SchoolReview>();
  private readonly stagedImages = new Map<string, StagedImage>();
  private readonly crawler = new WorkQueue(10, 6);
  private readonly previews = new WorkQueue(10, 7);
  private publishing = false;
  private readonly publishRun = new Map<string, "queued" | "published" | "failed">();
  private currentPublish?: { name: string; step: string };
  private readonly publishLog: PublishEvent[] = [];

  constructor(schools: School[], storage: string, private readonly publish = publishLogo, private readonly discovery = new Discovery()) {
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
        const review = this.createReview(school);
        if (review.inventory.status === "waiting" && !this.decision(id)) void this.prepare(review);
      }
    }
  }

  private createReview(school: School): SchoolReview {
    const review = { school, key: decisionKey(school), inventory: newInventory(school), previews: new Map<string, Preview>(),
      primed: new Set<string>(), scanning: false, reviewable: false };
    this.reviews.set(school.id, review);
    return review;
  }

  private shouldScan(review: SchoolReview): boolean {
    const decision = this.state.decisions[review.key];
    return this.reviews.get(review.school.id) === review && (!decision || isFollowUp(decision));
  }

  private schoolPriority(review: SchoolReview): number {
    const current = this.state.batch?.schools ?? [];
    const index = current.indexOf(review.key);
    if (index >= 0) return current.slice(0, index).filter((key) => !this.state.decisions[key]).length * 2;
    const upcoming = this.state.next?.schools.indexOf(review.key) ?? -1;
    return upcoming >= 0 ? upcoming * 2 + 1 : 0;
  }

  private async prepare(review: SchoolReview, requested = false): Promise<void> {
    if (review.scanning || !review.inventory.pending.size) return;
    review.scanning = true;
    const reviewing = () => this.shouldScan(review);
    const warm = () => { if (reviewing()) this.warmPreviews(review); };
    try {
      for (let remaining = PAGE_BUDGET; remaining && review.inventory.pending.size && reviewing(); remaining--) {
        const isFirstPage = review.inventory.visited.size === 0;
        await this.crawler.run(async () => {
          if (!reviewing()) return;
          await this.discovery.crawl(review.school, review.inventory, 1, reviewing, warm);
          warm();
        }, () => isFirstPage ? this.schoolPriority(review) : requested ? 80 : 100,
        () => !isFirstPage);
      }
    } catch (error) {
      review.inventory.notes.add(`Asset collection stopped. ${message(error)}`);
      review.inventory.status = review.inventory.pages ? "ready" : "manual";
    } finally {
      review.scanning = false;
      this.updateReadiness(review);
    }
  }

  private warmPreviews(review: SchoolReview): void {
    if (review.primed.size >= PRIMED_PREVIEWS || !review.inventory.assets.size) return;
    const ranked = this.sortedAssets(review);
    review.previewTarget ??= Math.min(REVIEWABLE_PREVIEWS, ranked.length);
    for (const asset of ranked) {
      if (review.primed.size >= PRIMED_PREVIEWS) break;
      if (review.primed.has(asset.id)) continue;
      const primeRank = review.primed.size;
      review.primed.add(asset.id);
      void this.preview(review, asset, false, primeRank).catch(() => {});
    }
    this.updateReadiness(review);
  }

  private updateReadiness(review: SchoolReview): void {
    if (review.reviewable || !review.previewTarget) return;
    const previews = [...review.previews.values()];
    const ready = previews.filter((preview) => preview.status === "ready").length;
    review.reviewable = ready >= review.previewTarget ||
      (ready > 0 && !review.scanning && !previews.some((preview) => preview.primeRank !== undefined && preview.status === "pending"));
  }

  private needsResearch(review: SchoolReview): boolean {
    if (review.scanning || review.reviewable || review.inventory.status === "waiting") return false;
    return [...review.inventory.assets.keys()].every((id) => review.previews.get(id)?.status === "failed");
  }

  private decision(id: string): Decision | undefined {
    const school = this.schoolById.get(id);
    return school && this.state.decisions[decisionKey(school)];
  }

  summary() {
    const { batch, next, decisions } = this.state;
    const run = [...this.publishRun.values()];
    const publishProgress = run.length ? {
      total: run.length,
      processed: run.filter((status) => status !== "queued").length,
      failed: run.filter((status) => status === "failed").length,
    } : undefined;
    const entries = Object.entries(decisions);
    const rows = entries.map(([, decision]) => decision).filter((value): value is Selection => value.kind === "logo");
    const followUps = entries.flatMap(([key, decision]) => {
      const school = this.schoolByKey.get(key);
      if (!school || !isFollowUp(decision)) return [];
      return [{ id: school.id, name: school.name, city: school.city, state: school.state,
        decision: decision.kind, inBatch: batch?.schools.includes(key) ?? false }];
    });
    const upcoming = next?.schools.map((key) => this.reviews.get(this.schoolByKey.get(key)!.id)!);
    return {
      batch: batch && { id: batch.id, schools: batch.schools.map((key) => {
        const review = this.reviews.get(this.schoolByKey.get(key)!.id)!;
        const { school, inventory, scanning, reviewable } = review;
        const status = scanning ? "crawling" : inventory.status;
        return { id: school.id, name: school.name, city: school.city, state: school.state,
          status, available: inventory.assets.size > 0 || status === "ready" || status === "manual",
          reviewable, decision: decisions[key]?.kind };
      }) },
      next: upcoming && { total: upcoming.length, ready: upcoming.filter((review) => review.reviewable).length,
        scanning: upcoming.filter((review) => review.scanning).length, manual: upcoming.filter((review) => this.needsResearch(review)).length },
      followUps,
      publishing: rows.filter((row) => row.status === "queued").length,
      published: rows.filter((row) => row.status === "published").length,
      publishProgress,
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
    return this.reviews.get(id) ?? this.createReview(school);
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
      school, pages: inventory.pages, notes: [...inventory.notes], more: inventory.pending.size > 0 && !review.scanning && inventory.status === "ready",
      status: review.scanning ? "crawling" : inventory.status, reviewable: review.reviewable, needsResearch: this.needsResearch(review), website: inventory.root,
      decided: decision?.kind, readyFollowUp: isReadyFollowUp(decision),
      assets: this.sortedAssets(review).map(({ id: assetId, url, page, source, metadata }) =>
        ({ id: assetId, url: url?.startsWith("data:") ? null : url, page, source, metadata })),
    };
  }

  more(id: string, batchId: string): void {
    const review = this.schoolReview(id, batchId);
    if (review.inventory.status === "ready") void this.prepare(review, true);
  }

  private preview(review: SchoolReview, asset: Asset, foreground = false, primeRank?: number): Promise<ImageFiles> {
    const existing = review.previews.get(asset.id);
    if (existing) {
      if (primeRank !== undefined) existing.primeRank = primeRank;
      if (foreground) {
        existing.foreground = true;
        review.previews.delete(asset.id);
        review.previews.set(asset.id, existing);
        if (existing.status === "pending") this.previews.dispatch();
      }
      return existing.result;
    }
    const result = this.previews.run(async () => {
      if (!entry.foreground && !this.shouldScan(review)) {
        review.previews.delete(asset.id);
        throw new ReviewError(409, "This preview is no longer needed for prefetch.");
      }
      const browserImage = asset.url ? review.inventory.browserImages.get(asset.url) : undefined;
      const browserPreview = browserImage && !asset.image ? await normalizeImage(browserImage).catch(() => null) : null;
      const full = browserPreview ?? await normalizeImage(asset.image ?? (asset.svg
        ? await renderableSvg(asset.svg, asset.page, async (url) => (await this.discovery.web.read(url, IMAGE_LIMIT, asset.page)).bytes.toString())
        : await this.imageBytes(asset.url!, asset.page)));
      const thumbnail = await sharp(full).resize(280, 180, { fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
      return { full, thumbnail };
    }, () => entry.foreground ? -1 : this.schoolPriority(review) + ((entry.primeRank ?? PRIMED_PREVIEWS) < REVIEWABLE_PREVIEWS ? 0 : 100),
    () => !entry.foreground && (entry.primeRank ?? PRIMED_PREVIEWS) >= REVIEWABLE_PREVIEWS);
    const entry: Preview = { result, status: "pending", foreground, primeRank };
    review.previews.set(asset.id, entry);
    void result.then(() => { entry.status = "ready"; }, () => { entry.status = "failed"; }).then(() => {
      this.updateReadiness(review);
      if (review.previews.size <= PREVIEW_CACHE_LIMIT) return;
      for (const [id, preview] of review.previews) {
        if (preview.status === "pending" || preview.primeRank !== undefined) continue;
        review.previews.delete(id);
        if (review.previews.size <= PREVIEW_CACHE_LIMIT) break;
      }
    });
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

  async stageImage(id: string, batch: string, input: ManualImage): Promise<string> {
    this.schoolReview(id, batch);
    let bytes: Buffer;
    if ("upload" in input) bytes = input.upload;
    else {
      const referer = normalizeUrl(input.referer ?? "");
      bytes = await this.imageBytes(input.url, referer ?? undefined);
    }
    bytes = await normalizeImage(bytes);
    this.schoolReview(id, batch);
    const token = randomUUID();
    this.stagedImages.set(token, { school: id, batch, bytes });
    if (this.stagedImages.size > STAGED_IMAGE_LIMIT) this.stagedImages.delete(this.stagedImages.keys().next().value!);
    return token;
  }

  stagedImage(id: string, batch: string, token: string): Buffer {
    this.schoolReview(id, batch);
    const image = this.stagedImages.get(token);
    if (image?.school !== id || image.batch !== batch) {
      throw new ReviewError(409, "This preview is no longer available. Paste or upload the image again.");
    }
    return image.bytes;
  }

  discardStaged(id: string, batch: string, token: string): void {
    const image = this.stagedImages.get(token);
    if (image?.school === id && image.batch === batch) this.stagedImages.delete(token);
  }

  async select(id: string, batch: string, input: { asset: string } | { staged: string }): Promise<void> {
    const { school } = this.schoolReview(id, batch);
    const bytes = "asset" in input ? await this.image(id, input.asset, true) : this.stagedImage(id, batch, input.staged);
    const file = createHash("sha256").update(school.id).update(bytes).digest("hex") + ".webp";
    await writeFile(path.join(this.selectedDir, file), bytes, { flush: true });
    if ("staged" in input) this.stagedImage(id, batch, input.staged);
    else this.schoolReview(id, batch);
    const deferred = isFollowUp(this.decision(id));
    this.save((state) => {
      const { source, source_id, category, name } = school;
      state.decisions[decisionKey(school)] = { kind: "logo", file, name, source, source_id, category, status: "draft",
        ...(deferred ? { deferred: true } : {}) };
    });
    if ("staged" in input) this.discardStaged(id, batch, input.staged);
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
      void this.prepare(review, true);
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
    const queued = Object.entries(this.state.decisions).filter(([, decision]) => decision.kind === "logo" && decision.status === "queued");
    if (!queued.length) return;
    if (!this.publishing) this.publishRun.clear();
    for (const [key] of queued) this.publishRun.set(key, "queued");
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
        this.publishRun.set(key, error ? "failed" : "published");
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
