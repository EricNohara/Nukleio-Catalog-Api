import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { normalizeUrl, renderableSvg } from "../scrape-website-logos.js";
import { LOGO_KINDS, SCHOOL_LOGO_COLUMNS, publishLogo, publishSchoolLogos, readLogoSlots, readPublishedLogo,
  type LogoChoice, type LogoChoices, type LogoKind, type LogoReview, type School, type SchoolIdentity } from "./catalog.js";
import { autoPalette, PALETTE_PRIORITY, suggestPalette, type Colors, type SchoolPalette, type Suggestion } from "./palette.js";
import { Discovery, hasLikelyLogo, message, newInventory, type Asset, type Inventory } from "./discovery.js";

export const IMAGE_LIMIT = 12 * 1024 * 1024;
const BATCH_SIZE = 20;
const SHORTLIST_SIZE = 25;
const PREVIEW_ATTEMPTS = 40;
const REVIEWABLE_PREVIEWS = 8;
const PREVIEW_TIMEOUT = 3_500;
const PUBLISH_LOG_LIMIT = 64;
const STAGED_IMAGE_LIMIT = 16;

type LegacySelection = SchoolIdentity & {
  kind: "logo";
  file: string;
  name: string;
  status: "draft" | "queued" | "failed" | "published";
  deferred?: true;
  error?: string;
};
type LegacyState = { decisions: Record<string, LegacySelection | { kind: "no-logo" | "deferred" }> };
type Draft = {
  slots: LogoChoices;
  legacyFile?: string;
  retireLegacy?: boolean;
  palette?: SchoolPalette;
  approvedPalette?: SchoolPalette;
  finished?: boolean;
  deferred?: true;
  chatEdits?: Partial<Record<LogoKind, string>>;
  skipped?: true;
  status?: "queued" | "failed" | "published";
  error?: string;
};
type Batch = { id: string; schools: string[]; existing: boolean };
type State = { version: 3; drafts: Record<string, Draft>; legacy: Record<string, LegacySelection>; batch?: Batch; next?: Batch; queueByEnrollment?: true };
type PriorState = Omit<State, "version"> & { version: 2 };

type ImageFiles = { full: Buffer; thumbnail: Buffer };
type ManualImage = { url: string; referer?: string } | { upload: Buffer };
type StagedImage = { school: string; batch: string; bytes: Buffer; suggestion: Suggestion };
type PaletteEntry = { result: Promise<Suggestion>; value?: Suggestion };
type PaletteEdit = { mode: "source" } | ({ mode: "manual" } & Colors);
type Preview = {
  asset: Asset;
  result: Promise<ImageFiles>;
  status: "pending" | "ready" | "failed";
};
type SchoolReview = {
  school: School;
  key: string;
  inventory: Inventory;
  previews: Map<string, Preview>;
  preparing: boolean;
  prepared: boolean;
  discoveryComplete: boolean;
};
type PublishEvent = { time: string; text: string; failed: boolean };

function decisionKey(school: SchoolIdentity): string {
  return JSON.stringify([school.source, school.source_id]);
}

function enrollmentRank(school: School): number {
  return typeof school.enrollment_count === "number" ? school.enrollment_count : -1;
}

function legacyState(state: LegacyState): State {
  const migrated: State = { version: 3, drafts: {}, legacy: {} };
  for (const [key, decision] of Object.entries(state.decisions)) {
    if (decision.kind === "logo") {
      migrated.drafts[key] = { slots: {}, legacyFile: decision.file };
      if (decision.status === "queued" || decision.status === "failed") migrated.legacy[key] = decision;
    } else if (decision.kind === "no-logo") {
      migrated.drafts[key] = { slots: { lettermark: null, seal: null, symbol: null }, skipped: true };
    } else {
      migrated.drafts[key] = { slots: {}, deferred: true };
    }
  }
  return migrated;
}

function sameLogo(left: LogoChoice | null | undefined, right: LogoChoice | undefined): boolean {
  return Boolean(left && right && ("key" in left && "key" in right ? left.key === right.key :
    "file" in left && "file" in right && left.file === right.file));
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

  private dispatch(): void {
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
  private readonly publishedImages = new WorkQueue(4, 2);
  private readonly publishedCache = new Map<string, Promise<Buffer>>();
  private readonly paletteCache = new Map<string, PaletteEntry>();
  private publishing = false;
  private readonly publishRun = new Map<string, "queued" | "published" | "failed">();
  private currentPublish?: { name: string; step: string };
  private readonly publishLog: PublishEvent[] = [];

  constructor(schools: School[], storage: string, private readonly publish = publishSchoolLogos, private readonly discovery = new Discovery(),
    private readonly readPublished = readPublishedLogo, private readonly publishLegacy = publishLogo) {
    this.stateFile = path.join(storage, "review.json");
    this.selectedDir = path.join(storage, "selected");
    mkdirSync(this.selectedDir, { recursive: true });
    this.schoolById = new Map(schools.map((school) => [school.id, school]));
    const ranked = [...schools].sort((left, right) => enrollmentRank(right) - enrollmentRank(left));
    this.schoolByKey = new Map(ranked.map((school) => [decisionKey(school), school]));
    const saved = existsSync(this.stateFile) ? JSON.parse(readFileSync(this.stateFile, "utf8")) as State | PriorState | LegacyState : undefined;
    if (saved && "version" in saved) {
      this.state = saved.version === 3 ? saved : { version: 3, legacy: saved.legacy, drafts: Object.fromEntries(
        Object.entries(saved.drafts).map(([key, draft]) => {
          const school = this.schoolByKey.get(key);
          const copied = draft.status === "published" && school?.logo_reviewed_at;
          return [key, { slots: copied ? {} : draft.slots, legacyFile: draft.legacyFile,
            deferred: draft.status ? undefined : draft.deferred, skipped: draft.skipped }];
        }),
      ) };
    } else this.state = legacyState(saved ?? { decisions: {} });
    for (const batch of [this.state.batch, this.state.next]) {
      if (batch) batch.schools = batch.schools.filter((key) => {
        const school = this.schoolByKey.get(key);
        return school && !this.completedInCatalog(school);
      });
    }
  }

  start(): void {
    if (!this.state.queueByEnrollment) {
      this.save((state) => {
        if (state.batch && !state.batch.existing) {
          state.batch.schools = state.batch.schools.filter((key) => state.drafts[key]);
        }
        if (!state.next?.existing) delete state.next;
        state.queueByEnrollment = true;
      });
    }
    this.fillBatches();
    const queued = this.publishJobs("queued").length;
    if (queued) this.logPublishing(`Resuming ${queued} queued ${queued === 1 ? "school" : "schools"}.`);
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
    if (!this.state.batch?.schools.length || !this.state.next?.schools.length) {
      const assigned = new Set([...(this.state.batch?.schools ?? []), ...(this.state.next?.schools ?? [])]);
      const existing: string[] = [];
      const fresh: string[] = [];
      for (const [key, school] of this.schoolByKey) {
        const draft = this.state.drafts[key];
        if (assigned.has(key) || draft?.status || this.isFollowUp(draft) || draft?.skipped || this.completedInCatalog(school)) continue;
        const list = this.existingLogo(school, draft) || school.logo_reviewed_at || Object.values(this.logoSlots(school, draft)).some(Boolean) ? existing : fresh;
        if (list.length < BATCH_SIZE * 2) list.push(key);
        if (existing.length >= BATCH_SIZE * 2 && fresh.length >= BATCH_SIZE * 2) break;
      }
      const nextBatch = (): Batch | undefined => {
        const list = existing.length ? existing : fresh;
        return list.length ? { id: randomUUID(), schools: list.splice(0, BATCH_SIZE), existing: list === existing } : undefined;
      };
      this.save((state) => {
        if (!state.batch?.schools.length) state.batch = state.next?.schools.length ? state.next : undefined;
        if (state.batch === state.next) state.next = undefined;
        state.batch ??= nextBatch();
        if (state.batch && !state.batch.existing && !state.next?.existing && !existing.length) {
          state.batch.schools.push(...fresh.splice(0, BATCH_SIZE - state.batch.schools.length));
        }
        if (!state.next?.schools.length) state.next = nextBatch();
      });
    }
    for (const batch of [this.state.batch, this.state.next]) {
      for (const key of batch?.schools ?? []) {
        const school = this.schoolByKey.get(key)!;
        const id = school.id;
        if (this.reviews.has(id)) continue;
        const review = this.createReview(school);
        if (review.inventory.status === "waiting") void this.prepare(review);
      }
    }
    // Prefetch the old defaults alongside the gallery, including the upcoming batch.
    const activeKeys = new Set<string>();
    const activePalettes = new Set<string>();
    for (const batch of [this.state.batch, this.state.next]) {
      for (const key of batch?.schools ?? []) {
        const school = this.schoolByKey.get(key)!;
        const draft = this.state.drafts[key];
        const logos = [...Object.values(this.logoSlots(school, draft)), this.pendingLegacy(school, draft)];
        for (const logo of logos) {
          if (!logo) continue;
          if ("key" in logo) activeKeys.add(logo.key);
          activePalettes.add(this.paletteKey(logo));
          this.logoSuggestion(school, logo);
        }
      }
    }
    for (const key of this.publishedCache.keys()) if (!activeKeys.has(key)) this.publishedCache.delete(key);
    for (const key of this.paletteCache.keys()) if (!activePalettes.has(key)) this.paletteCache.delete(key);
  }

  private createReview(school: School): SchoolReview {
    const review = { school, key: decisionKey(school), inventory: newInventory(school), previews: new Map<string, Preview>(),
      preparing: false, prepared: false, discoveryComplete: false };
    this.reviews.set(school.id, review);
    return review;
  }

  private shouldScan(review: SchoolReview): boolean {
    const draft = this.state.drafts[review.key];
    return this.reviews.get(review.school.id) === review && !draft?.status && !this.assignmentsComplete(review.school, draft);
  }

  private schoolPriority(key: string): number {
    const current = this.state.batch?.schools ?? [];
    const index = current.indexOf(key);
    if (index >= 0) return current.slice(0, index).filter((key) => !this.decision(this.schoolByKey.get(key)!)).length * 2;
    const upcoming = this.state.next?.schools.indexOf(key) ?? -1;
    return upcoming >= 0 ? upcoming * 2 + 1 : 0;
  }

  private async prepare(review: SchoolReview): Promise<void> {
    const { inventory, school } = review;
    if (review.preparing || review.prepared || inventory.status === "manual" || !this.shouldScan(review)) return;
    review.preparing = true;
    const reviewing = () => this.shouldScan(review);
    try {
      if (inventory.status === "waiting") {
        await this.crawler.run(async () => {
          if (reviewing()) await this.discovery.homepage(school, inventory);
        }, () => this.schoolPriority(review.key), () => false);
      }
      if (!reviewing()) return;
      if (!review.discoveryComplete) {
        if (inventory.pages && !hasLikelyLogo(inventory)) {
          await this.crawler.run(async () => {
            if (reviewing()) await this.discovery.fallback(school, inventory, reviewing);
          }, () => 100 + this.schoolPriority(review.key), () => true);
        }
        if (!reviewing()) return;
        review.discoveryComplete = true;
      }
      await this.preparePreviews(review, reviewing);
      review.prepared = reviewing();
    } catch (error) {
      inventory.notes.add(`Asset collection stopped. ${message(error)}`);
      inventory.status = inventory.pages ? "ready" : "manual";
      review.prepared = true;
    } finally {
      review.preparing = false;
    }
  }

  private async preparePreviews(review: SchoolReview, reviewing: () => boolean): Promise<void> {
    const ranked = [...review.inventory.assets.values()].sort((a, b) => b.rank - a.rank);
    while (reviewing()) {
      const groups = new Set([...review.previews.values()].filter(({ status }) => status !== "failed")
        .map(({ asset }) => asset.group ?? asset.id));
      const round: Promise<ImageFiles>[] = [];
      for (const asset of ranked) {
        if (groups.size >= SHORTLIST_SIZE || review.previews.size >= PREVIEW_ATTEMPTS) break;
        const group = asset.group ?? asset.id;
        if (groups.has(group) || review.previews.has(asset.id)) continue;
        groups.add(group);
        round.push(this.preview(review, asset, groups.size <= REVIEWABLE_PREVIEWS));
      }
      if (!round.length) return;
      await Promise.allSettled(round);
    }
  }

  private gallery(review: SchoolReview): Asset[] {
    const assets: Asset[] = [];
    // Show the completed prefix so a later result never moves a visible tile.
    for (const { asset, status } of review.previews.values()) {
      if (status === "pending") break;
      if (status === "ready") assets.push(asset);
    }
    return assets;
  }

  private preparationStatus(review: SchoolReview) {
    const assets = this.gallery(review);
    const status = review.preparing ? "crawling" : review.inventory.status;
    return { assets, status, reviewable: assets.length >= REVIEWABLE_PREVIEWS || (assets.length > 0 && !review.preparing),
      needsResearch: status !== "crawling" && status !== "waiting" && assets.length === 0 };
  }

  private existingLogo(school: School, draft?: Draft): LogoChoice | undefined {
    if (typeof school.logo_key === "string" && school.logo_key.trim()) return { key: school.logo_key };
    return draft?.legacyFile ? { file: draft.legacyFile } : undefined;
  }

  private completedInCatalog(school: School): boolean {
    return Boolean(school.logo_reviewed_at && school.palette_reviewed_at);
  }

  private logoSlots(school: School, draft?: Draft): LogoChoices {
    const slots: LogoChoices = {};
    for (const [kind, key] of Object.entries(readLogoSlots(school))) slots[kind as LogoKind] = key === null ? null : { key };
    return Object.assign(slots, draft?.slots);
  }

  private pendingLegacy(school: School, draft?: Draft): LogoChoice | undefined {
    if (school.legacy_logo_retired_at || draft?.retireLegacy) return;
    const legacy = this.existingLogo(school, draft);
    return Object.values(this.logoSlots(school, draft)).some((choice) => sameLogo(choice, legacy)) ? undefined : legacy;
  }

  private assignmentsComplete(school: School, draft?: Draft): boolean {
    const slots = this.logoSlots(school, draft);
    return LOGO_KINDS.every((kind) => slots[kind] !== undefined) && !this.pendingLegacy(school, draft);
  }

  private readyToPublish(school: School, draft?: Draft): boolean {
    if (draft?.chatEdits || this.pendingLegacy(school, draft)) return false;
    const slots = this.logoSlots(school, draft);
    const finished = draft?.finished ?? LOGO_KINDS.every((kind) => slots[kind] !== undefined);
    if (!Object.values(slots).some(Boolean)) return finished;
    return Boolean(draft?.approvedPalette && (!draft.deferred || finished));
  }

  private decision(school: School): "logo" | "no-logo" | "deferred" | undefined {
    const draft = this.state.drafts[decisionKey(school)];
    if (this.readyToPublish(school, draft)) return Object.values(this.logoSlots(school, draft)).some(Boolean) ? "logo" : "no-logo";
    return this.isFollowUp(draft) ? "deferred" : undefined;
  }

  private isFollowUp(draft: Draft | undefined): boolean {
    return Boolean((draft?.deferred || draft?.chatEdits) && !draft.status);
  }

  private publishJobs(status: Draft["status"]) {
    const current = Object.entries(this.state.drafts).flatMap(([key, draft]) => {
      const school = this.schoolByKey.get(key);
      return school && draft.status === status ? [{ id: key, key, name: school.name, school, draft, legacy: undefined, error: draft.error }] : [];
    });
    const legacy = Object.entries(this.state.legacy).flatMap(([key, row]) => row.status === status ?
      [{ id: `old:${key}`, key, name: row.name, school: this.schoolByKey.get(key), draft: undefined, legacy: row, error: row.error }] : []);
    return [...legacy, ...current];
  }

  summary() {
    const { batch, next, drafts } = this.state;
    const run = [...this.publishRun.values()];
    const publishProgress = run.length ? {
      total: run.length,
      processed: run.filter((status) => status !== "queued").length,
      failed: run.filter((status) => status === "failed").length,
    } : undefined;
    const pendingEdits: Array<{ id: string; school: string; name: string; kind: LogoKind }> = [];
    const followUps = Object.entries(drafts).flatMap(([key, draft]) => {
      const school = this.schoolByKey.get(key);
      if (!school || !this.isFollowUp(draft)) return [];
      for (const kind of LOGO_KINDS) {
        const id = draft.chatEdits?.[kind];
        if (id) pendingEdits.push({ id, school: school.id, name: school.name, kind });
      }
      return [{ id: school.id, name: school.name, city: school.city, state: school.state,
        decision: this.decision(school), inBatch: batch?.schools.includes(key) ?? false, editing: Boolean(draft.chatEdits) }];
    });
    const upcoming = next?.schools.map((key) => this.preparationStatus(this.reviews.get(this.schoolByKey.get(key)!.id)!));
    return {
      batch: batch && { id: batch.id, existing: batch.existing, schools: batch.schools.map((key) => {
        const review = this.reviews.get(this.schoolByKey.get(key)!.id)!;
        const { school } = review;
        const { assets, status, reviewable } = this.preparationStatus(review);
        return { id: school.id, name: school.name, city: school.city, state: school.state,
          status, available: assets.length > 0 || status === "ready" || status === "manual",
          reviewable, decision: this.decision(school) };
      }) },
      next: upcoming && { total: upcoming.length, ready: upcoming.filter((review) => review.reviewable).length,
        scanning: upcoming.filter((review) => review.status === "crawling").length, manual: upcoming.filter((review) => review.needsResearch).length },
      followUps,
      pendingEdits,
      publishing: this.publishJobs("queued").length,
      published: this.publishJobs("published").length,
      publishProgress,
      currentPublish: this.currentPublish,
      publishLog: this.publishLog.slice(),
      failures: this.publishJobs("failed").map(({ name, error }) => ({ name, error })),
    };
  }

  private schoolReview(id: string, batchId?: string): SchoolReview {
    const batch = this.state.batch;
    const school = this.schoolById.get(id);
    if (batchId !== undefined && batchId !== (batch?.id ?? "")) {
      throw new ReviewError(409, "The active batch changed. Refresh the review and try again.");
    }
    if (!school || (!batch?.schools.includes(decisionKey(school)) && !this.isFollowUp(this.state.drafts[decisionKey(school)]))) {
      throw new ReviewError(409, "This school is no longer in the review queue.");
    }
    return this.reviews.get(id) ?? this.createReview(school);
  }

  detail(id: string) {
    const review = this.schoolReview(id);
    const { inventory, school } = review;
    const draft = this.state.drafts[review.key];
    const logos = this.logoSlots(school, draft);
    const legacy = this.pendingLegacy(school, draft);
    const logoUrl = (kind: LogoKind | "existing", logo: LogoChoice | undefined) => {
      if (!logo) return null;
      const version = "key" in logo ? logo.key : logo.file;
      return `/api/logo?${new URLSearchParams({ school: id, kind, v: version })}`;
    };
    const slots = LOGO_KINDS.map((kind) => {
      const logo = logos[kind];
      return { kind, status: logo ? "saved" : "open", url: logoUrl(kind, logo ?? undefined),
        suggestion: logo && this.logoSuggestion(school, logo).value, editable: Boolean(draft?.slots[kind]) };
    });
    const existing = legacy ? { url: logoUrl("existing", legacy), suggestion: this.logoSuggestion(school, legacy).value } : undefined;
    const palette = this.schoolPalette(school, draft);
    void this.prepare(review);
    const { assets, status, reviewable, needsResearch } = this.preparationStatus(review);
    return {
      school: { ...school, lettermark_logo_url: slots[0].url,
        seal_logo_url: slots[1].url, symbol_logo_url: slots[2].url },
      pages: inventory.pages, notes: [...inventory.notes], status, reviewable, needsResearch, website: inventory.root,
      decided: this.decision(school), deferred: this.isFollowUp(draft), editing: Boolean(draft?.chatEdits),
      readyFollowUp: this.isFollowUp(draft) && this.readyToPublish(school, draft),
      slots, existing, retiredLegacy: Boolean(draft?.retireLegacy),
      palette, palettePriority: PALETTE_PRIORITY,
      assets: assets.map(({ id: assetId, url, page, source, metadata }) =>
        ({ id: assetId, url: url?.startsWith("data:") ? null : url, page, source, metadata })),
    };
  }

  private preview(review: SchoolReview, asset: Asset, priority: boolean): Promise<ImageFiles> {
    const result = this.previews.run(async () => {
      if (!this.shouldScan(review)) {
        review.previews.delete(asset.id);
        throw new ReviewError(409, "This preview is no longer needed for prefetch.");
      }
      const full = await normalizeImage(asset.image ?? (asset.svg
        ? await renderableSvg(asset.svg, asset.page, async (url) =>
          (await this.discovery.web.read(url, IMAGE_LIMIT, asset.page, undefined, PREVIEW_TIMEOUT)).bytes.toString())
        : await this.imageBytes(asset.url!, asset.page, PREVIEW_TIMEOUT)));
      const thumbnail = await sharp(full).resize(280, 180, { fit: "inside", withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
      return { full, thumbnail };
    }, () => this.schoolPriority(review.key) + (priority ? 0 : 100), () => !priority);
    const entry: Preview = { asset, result, status: "pending" };
    review.previews.set(asset.id, entry);
    void result.then(() => { entry.status = "ready"; }, () => { entry.status = "failed"; });
    return result;
  }

  private async imageBytes(url: string, referer?: string, timeout?: number): Promise<Buffer> {
    const data = url.match(/^data:image\/[\w.+-]+(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/i);
    if (data) {
      if (url.length > IMAGE_LIMIT * 2) throw new ReviewError(413, "Image exceeds the 12 MB limit.");
      return Buffer.from(data[1] ? data[2] : decodeURIComponent(data[2]), data[1] ? "base64" : "utf8");
    }
    if (url.length > 16_384 || !/^https?:\/\//i.test(url)) throw new ReviewError(422, "Paste an image or a direct image address.");
    const { bytes } = await this.discovery.web.read(url, IMAGE_LIMIT, referer, undefined, timeout);
    return bytes;
  }

  async image(id: string, assetId: string, full: boolean): Promise<Buffer> {
    const review = this.schoolReview(id);
    const preview = review.previews.get(assetId);
    if (preview?.status !== "ready") throw new ReviewError(404, "Asset unavailable.");
    const image = await preview.result;
    return full ? image.full : image.thumbnail;
  }

async stageImage(id: string, batch: string, input: ManualImage): Promise<string> {
    this.schoolReview(id, batch);
    const bytes = await normalizeImage("upload" in input ? input.upload :
      await this.imageBytes(input.url, normalizeUrl(input.referer ?? "") ?? undefined));
    const suggestion = await suggestPalette(bytes);
    this.schoolReview(id, batch);
    const token = randomUUID();
    this.stagedImages.set(token, { school: id, batch, bytes, suggestion });
    if (this.stagedImages.size > STAGED_IMAGE_LIMIT) this.stagedImages.delete(this.stagedImages.keys().next().value!);
    return token;
  }

  private getStaged(id: string, batch: string, token: string): StagedImage {
    this.schoolReview(id, batch);
    const image = this.stagedImages.get(token);
    if (image?.school !== id || image.batch !== batch) {
      throw new ReviewError(409, "This preview is no longer available. Paste or upload the image again.");
    }
    return image;
  }

  stagedImage(id: string, batch: string, token: string): Buffer {
    return this.getStaged(id, batch, token).bytes;
  }

  stagedPalette(id: string, batch: string, token: string): Suggestion {
    return this.getStaged(id, batch, token).suggestion;
  }

  discardStaged(id: string, batch: string, token: string): void {
    const image = this.stagedImages.get(token);
    if (image?.school === id && image.batch === batch) this.stagedImages.delete(token);
  }

  private paletteKey(logo: LogoChoice): string {
    return "file" in logo ? `file:${logo.file}` : `r2:${logo.key}`;
  }

  private logoSuggestion(school: School, logo: LogoChoice): PaletteEntry {
    const key = this.paletteKey(logo);
    const cached = this.paletteCache.get(key);
    if (cached) return cached;
    const bytes = this.logoBytes(school, logo, false);
    const result = bytes.then(suggestPalette).catch((): Suggestion => ({ primary: null, secondary: null, quality: 0 }));
    const entry: PaletteEntry = { result };
    this.paletteCache.set(key, entry);
    void result.then((palette) => { entry.value = palette; });
    return entry;
  }

  private schoolPalette(school: School, draft?: Draft) {
    if (draft?.approvedPalette || draft?.palette) return { ready: true, value: draft.approvedPalette ?? draft.palette! };
    const slots = this.logoSlots(school, draft);
    const suggestions: Partial<Record<LogoKind, Suggestion>> = {};
    let ready = true;
    for (const kind of LOGO_KINDS) {
      const logo = slots[kind];
      if (!logo) continue;
      const { value } = this.logoSuggestion(school, logo);
      if (value) suggestions[kind] = value;
      else ready = false;
    }
    return { ready, value: autoPalette(suggestions) };
  }

  private editDraft(school: School, edit: (draft: Draft) => void, saveColors = false): void {
    this.save((state) => {
      const draft = state.drafts[decisionKey(school)] ??= { slots: {} };
      edit(draft);
      if (saveColors && !this.pendingLegacy(school, draft) && Object.values(this.logoSlots(school, draft)).some(Boolean)) {
        const palette = this.schoolPalette(school, draft);
        if (palette.ready) draft.approvedPalette = palette.value;
      }
    });
  }

  private paletteAfterEdit(draft: Draft, kind: LogoKind, edit?: PaletteEdit, suggestion?: Suggestion): void {
    delete draft.approvedPalette;
    if (edit?.mode === "manual") {
      draft.palette = { ...edit, source: kind };
    } else if (edit?.mode === "source" && suggestion) {
      draft.palette = { primary: suggestion.primary, secondary: suggestion.secondary, mode: "source", source: kind };
    } else if (draft.palette?.source === kind) {
      // Keep an intentional color choice when its source image is replaced.
      draft.palette = { ...draft.palette, mode: "manual", source: null };
    }
  }

  async select(id: string, batch: string, kind: LogoKind, input: { asset: string } | { staged: string }, edit?: PaletteEdit, chatEdit?: string): Promise<void> {
    const { school, key } = this.schoolReview(id, batch);
    if (chatEdit && (!("staged" in input) || this.state.drafts[key]?.chatEdits?.[kind] !== chatEdit)) {
      throw new ReviewError(409, "That ChatGPT edit is no longer pending for this slot.");
    }
    const staged = "staged" in input ? this.getStaged(id, batch, input.staged) : undefined;
    const bytes = "asset" in input ? await this.image(id, input.asset, true) : staged!.bytes;
    const suggestion = staged?.suggestion ?? await suggestPalette(bytes);
    if (chatEdit) {
      // Follow-ups reopened after a restart may need to load their previously saved marks.
      const choices = Object.values(this.logoSlots(school, this.state.drafts[key]));
      await Promise.all(choices.flatMap((choice) => choice ? [this.logoSuggestion(school, choice).result] : []));
    }
    const file = createHash("sha256").update(school.id).update(bytes).digest("hex") + ".webp";
    const logo = { file };
    await writeFile(path.join(this.selectedDir, file), bytes, { flush: true });
    if ("staged" in input) this.getStaged(id, batch, input.staged);
    else this.schoolReview(id, batch);
    this.paletteCache.set(this.paletteKey(logo), { value: suggestion, result: Promise.resolve(suggestion) });
    this.editDraft(school, (draft) => {
      const other = LOGO_KINDS.find((slot) => slot !== kind && sameLogo(this.logoSlots(school, draft)[slot], logo));
      if (other) throw new ReviewError(409, `This image is already saved as the ${other}.`);
      this.paletteAfterEdit(draft, kind, edit, suggestion);
      draft.slots[kind] = logo;
      if (chatEdit) this.removeChatEdit(draft, key, kind, chatEdit, true);
    }, true);
    if ("staged" in input) this.discardStaged(id, batch, input.staged);
  }

  startChatEdit(id: string, batch: string, kind: LogoKind): void {
    const { school } = this.schoolReview(id, batch);
    this.editDraft(school, (draft) => {
      (draft.chatEdits ??= {})[kind] = randomUUID();
    });
  }

  cancelChatEdit(id: string, batch: string, kind: LogoKind, edit: string): void {
    const { school, key } = this.schoolReview(id, batch);
    this.editDraft(school, (draft) => this.removeChatEdit(draft, key, kind, edit, false));
  }

  private removeChatEdit(draft: Draft, key: string, kind: LogoKind, edit: string, accepted: boolean): void {
    if (!draft.chatEdits || draft.chatEdits[kind] !== edit) {
      throw new ReviewError(409, "That ChatGPT edit is no longer pending for this slot.");
    }
    delete draft.chatEdits[kind];
    if (Object.keys(draft.chatEdits).length) return;
    delete draft.chatEdits;
    if (!this.state.batch?.schools.includes(key)) draft.deferred = true;
    if (accepted && draft.deferred) draft.finished = true;
  }

  async useExisting(id: string, batch: string, kind: LogoKind, edit?: PaletteEdit): Promise<void> {
    const { school, key } = this.schoolReview(id, batch);
    const legacy = this.existingLogo(school, this.state.drafts[key]);
    if (!legacy) throw new ReviewError(409, "This school has no existing logo.");
    const suggestion = await this.logoSuggestion(school, legacy).result;
    this.schoolReview(id, batch);
    this.editDraft(school, (draft) => {
      const previous = LOGO_KINDS.find((slot) => slot !== kind && sameLogo(this.logoSlots(school, draft)[slot], legacy));
      if (previous) {
        // A copied catalog slot remains an explicit absence when its logo is moved.
        draft.slots[previous] = null;
        this.paletteAfterEdit(draft, previous);
      }
      this.paletteAfterEdit(draft, kind, edit, suggestion);
      draft.slots[kind] = legacy;
      delete draft.retireLegacy;
    }, true);
  }

  setRetiredLegacy(id: string, batch: string, retired: boolean): void {
    const { school } = this.schoolReview(id, batch);
    this.editDraft(school, (draft) => {
      if (retired) draft.retireLegacy = true;
      else delete draft.retireLegacy;
      delete draft.approvedPalette;
    }, true);
  }

  async editPalette(id: string, batch: string, kind: LogoKind | undefined, edit: PaletteEdit | undefined): Promise<void> {
    const { school, key } = this.schoolReview(id, batch);
    const logo = kind && this.logoSlots(school, this.state.drafts[key])[kind];
    if (edit?.mode === "source" && (!kind || !logo)) throw new ReviewError(409, "Save the logo before using its palette.");
    const suggestion = logo && edit?.mode === "source" ? await this.logoSuggestion(school, logo).result : undefined;
    this.schoolReview(id, batch);
    this.editDraft(school, (draft) => {
      delete draft.approvedPalette;
      if (!edit) delete draft.palette;
      else if (edit.mode === "manual") draft.palette = { ...edit, source: logo && kind ? kind : null };
      else if (suggestion) draft.palette = { primary: suggestion.primary, secondary: suggestion.secondary, mode: "source", source: kind ?? null };
    }, Boolean(edit));
  }

  finishSchool(id: string, batch: string): void {
    const { school, key } = this.schoolReview(id, batch);
    const draft = this.state.drafts[key];
    if (this.pendingLegacy(school, draft)) throw new ReviewError(409, "Assign or retire the previously saved logo first.");
    const palette = this.schoolPalette(school, draft);
    if (!palette.ready) throw new ReviewError(409, "The palette is still being prepared.");
    this.editDraft(school, (draft) => {
      draft.finished = true;
      draft.approvedPalette = palette.value;
    });
  }

  async imagePalette(id: string, image: { asset: string } | { kind: LogoKind | "existing" }): Promise<Suggestion> {
    if ("asset" in image) return suggestPalette(await this.image(id, image.asset, true));
    const { school, key } = this.schoolReview(id);
    const draft = this.state.drafts[key];
    const logo = image.kind === "existing" ? this.existingLogo(school, draft) : this.logoSlots(school, draft)[image.kind];
    if (!logo) throw new ReviewError(404, "No image selected.");
    return this.logoSuggestion(school, logo).result;
  }

  private publishedImage(school: School, key: string, foreground: boolean): Promise<Buffer> {
    const cached = this.publishedCache.get(key);
    if (cached) return cached;
    const result = this.publishedImages.run(async () => {
      if (!foreground && !this.reviews.has(school.id)) throw new ReviewError(409, "This preview is no longer needed for prefetch.");
      const legacyFile = this.state.drafts[decisionKey(school)]?.legacyFile;
      const digest = key.match(/-([a-f0-9]{20})\.webp$/)?.[1];
      if (legacyFile && digest) {
        const bytes = await readFile(path.join(this.selectedDir, legacyFile)).catch(() => null);
        if (bytes && createHash("sha256").update(bytes).digest("hex").startsWith(digest)) return bytes;
      }
      return this.readPublished(key);
    }, () => foreground ? -1 : this.schoolPriority(decisionKey(school)), () => !foreground);
    this.publishedCache.set(key, result);
    void result.catch(() => {
      if (this.publishedCache.get(key) === result) this.publishedCache.delete(key);
    });
    return result;
  }

  private logoBytes(school: School, logo: LogoChoice, foreground: boolean): Promise<Buffer> {
    return "file" in logo ? readFile(path.join(this.selectedDir, logo.file)) : this.publishedImage(school, logo.key, foreground);
  }

  async savedLogo(id: string, kind: LogoKind | "existing"): Promise<Buffer> {
    const { school, key } = this.schoolReview(id);
    const draft = this.state.drafts[key];
    const logo = kind === "existing" ? this.existingLogo(school, draft) : this.logoSlots(school, draft)[kind];
    if (!logo) throw new ReviewError(404, "No image selected.");
    return this.logoBytes(school, logo, true);
  }

  finishLater(id: string, batch: string): void {
    const { school } = this.schoolReview(id, batch);
    this.editDraft(school, (draft) => {
      draft.deferred = true;
      draft.finished = false;
      delete draft.approvedPalette;
    });
  }

  clear(id: string, batch: string, kind: LogoKind): void {
    const review = this.schoolReview(id, batch);
    this.editDraft(review.school, (draft) => {
      delete draft.slots[kind];
      delete draft.finished;
      this.paletteAfterEdit(draft, kind);
    }, true);
    void this.prepare(review);
  }

  submit(batchId: string): void {
    const batch = this.state.batch;
    if (!batch || batch.id !== batchId) throw new ReviewError(409, "This batch has already moved on.");
    if (batch.schools.some((key) => !this.decision(this.schoolByKey.get(key)!))) {
      throw new ReviewError(409, "Review the remaining schools first.");
    }
    const ready = this.readyFollowUpKeys();
    const queued = [...batch.schools.filter((key) => this.readyToPublish(this.schoolByKey.get(key)!, this.state.drafts[key])), ...ready];
    this.save((state) => {
      for (const key of queued) (state.drafts[key] ??= { slots: {} }).status = "queued";
      state.batch = state.next;
      state.next = undefined;
    });
    for (const key of [...batch.schools, ...ready]) {
      if (!this.isFollowUp(this.state.drafts[key])) this.reviews.delete(this.schoolByKey.get(key)!.id);
    }
    this.fillBatches();
    this.logPublishing(queued.length ? `Queued ${queued.length} ${queued.length === 1 ? "school" : "schools"} from the batch.` :
      "Batch completed with no reviews to publish.");
    void this.publishQueued();
  }

  private readyFollowUpKeys(): string[] {
    const current = new Set(this.state.batch?.schools);
    return Object.entries(this.state.drafts).flatMap(([key, draft]) => {
      const school = this.schoolByKey.get(key);
      return school && this.isFollowUp(draft) && !current.has(key) && this.readyToPublish(school, draft) ? [key] : [];
    });
  }

  submitReady(): void {
    const ready = this.readyFollowUpKeys();
    if (!ready.length) throw new ReviewError(409, "There are no finished follow-up schools ready to publish.");
    this.save((state) => {
      for (const key of ready) state.drafts[key].status = "queued";
    });
    for (const key of ready) this.reviews.delete(this.schoolByKey.get(key)!.id);
    this.logPublishing(`Queued ${ready.length} ${ready.length === 1 ? "school" : "schools"} finished later.`);
    void this.publishQueued();
  }

  retry(): void {
    const failed = this.publishJobs("failed");
    this.save((state) => {
      for (const row of failed) {
        const job = row.legacy ? state.legacy[row.key] : state.drafts[row.key];
        job.status = "queued";
        delete job.error;
      }
    });
    if (failed.length) this.logPublishing(`Queued ${failed.length} ${failed.length === 1 ? "school" : "schools"} for retry.`);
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
    const queued = this.publishJobs("queued");
    if (!queued.length) return;
    if (!this.publishing) this.publishRun.clear();
    for (const row of queued) this.publishRun.set(row.id, "queued");
    if (this.publishing) return;
    this.publishing = true;
    try {
      for (;;) {
        const row = this.publishJobs("queued")[0];
        if (!row) return;
        const { key, name, school, draft, legacy } = row;
        let error: string | undefined;
        let linkedLegacy: string | undefined;
        this.currentPublish = { name, step: "Starting" };
        this.logPublishing(`Publishing ${name}.`);
        const progress = (step: string) => { this.currentPublish = { name, step }; };
        try {
          if (legacy) {
            const file = path.join(this.selectedDir, legacy.file);
            const logo = await this.publishLegacy(legacy, file, progress);
            if (school) school.logo_key = logo;
            const digest = createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 20);
            if (logo.endsWith(`-${digest}.webp`)) linkedLegacy = logo;
          } else if (school && draft) {
            const absolute = (logo: LogoChoice | null) => logo && "file" in logo ? { file: path.join(this.selectedDir, logo.file) } : logo;
            const saved = this.logoSlots(school, draft);
            const slots = Object.fromEntries(LOGO_KINDS.map((kind) => [kind, absolute(saved[kind] ?? null)]));
            const review: LogoReview = { slots, palette: draft.approvedPalette ?? autoPalette({}), retireLegacy: draft.retireLegacy };
            const published = await this.publish(school, review, progress);
            for (const column of SCHOOL_LOGO_COLUMNS) {
              if (column !== "logo_key" || published.logo_key) school[column] = published[column] ?? null;
            }
          }
        } catch (reason) {
          error = `${this.currentPublish.step} failed. ${message(reason)}`;
        }
        this.save((state) => {
          const job = legacy ? state.legacy[key] : state.drafts[key];
          job.status = error ? "failed" : "published";
          if (error) job.error = error;
          if (legacy && linkedLegacy) {
            const slots = state.drafts[key]?.slots;
            for (const kind of LOGO_KINDS) {
              if (slots && sameLogo(slots[kind], { file: legacy.file })) slots[kind] = { key: linkedLegacy };
            }
          }
        });
        this.publishRun.set(row.id, error ? "failed" : "published");
        this.logPublishing(error ? `${name} · ${error}` : `Published ${name}.`, Boolean(error));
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
