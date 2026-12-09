import { load } from "cheerio";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { Browser, Page, Response } from "playwright-core";
import { launchChromium } from "../rendered-branding.js";
import {
  elementAssetUrls, elementMetadata, HostLimiter, institutionMatchScore, isSignInPage, materializeInlineSvg,
  normalizeUrl, semanticAncestry, structuralScore, tokenScore,
} from "../scrape-website-logos.js";
import type { School } from "./catalog.js";

const SOCIAL_HOSTS = ["facebook.com", "fb.com", "fb.me", "instagram.com", "instagr.am", "linkedin.com", "lnkd.in"];
const IMAGE_EXTENSION = /\.(?:avif|bmp|gif|heic|ico|jpe?g|jxl|png|svgz?|tiff?|webp)(?:[?#]|$)/i;
const ASSET_EXTENSION = /\.(?:css|js|json|pdf|docx?|xlsx?|pptx?|zip|ics|rss|xml|mp[34]|m4[av]|mov|webm|woff2?)(?:[?#]|$)/i;
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi;
const PAGE_TIMEOUT = 6_000;
const BROWSER_IMAGE_LIMIT = 24;
const BROWSER_IMAGE_BYTES = 4 * 1024 * 1024;
const CONNECTION_ERROR = /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ERR_CONNECTION_(?:REFUSED|RESET|CLOSED|TIMED_OUT)|ERR_TIMED_OUT|ERR_SSL_(?:PROTOCOL_ERROR|VERSION_OR_CIPHER_MISMATCH|WRONG_VERSION_NUMBER))\b/;
export const PAGE_BUDGET = 24;
const blocked = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) blocked.addSubnet(address, bits, "ipv4");
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");

export type Asset = {
  id: string;
  url: string | null;
  svg?: string;
  image?: Buffer;
  page: string;
  source: string;
  metadata: string;
  rank: number;
};

export type Inventory = {
  status: "waiting" | "crawling" | "ready" | "manual";
  root: string | null;
  pages: number;
  notes: Set<string>;
  pending: Set<string>;
  visited: Set<string>;
  resources: Set<string>;
  assets: Map<string, Asset>;
  browserImages: Map<string, Buffer>;
};

type CrawledPage = { url: string; status: number; stylesheets: string[] };
type RenderedCrop = { index: number; metadata: string; ancestry: string };

export function newInventory(school: School): Inventory {
  const root = normalizeUrl(school.website ?? "");
  const social = root && isSocial(root);
  const notes = new Set<string>();
  if (!root) notes.add(school.website ? "The recorded website address could not be opened." : "This school has no website on record.");
  if (social) notes.add("This record links to a social profile. Open it in your browser or search for a logo.");
  return {
    status: root && !social ? "waiting" : "manual", root, pages: 0, notes,
    pending: new Set(root && !social ? [root] : []), visited: new Set(), resources: new Set(), assets: new Map(), browserImages: new Map(),
  };
}

function connectionFailed(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const detail = "code" in error && typeof error.code === "string" ? error.code : error.message.split("\n", 1)[0];
  return CONNECTION_ERROR.test(detail) || connectionFailed(error.cause);
}

function isSocial(url: string): boolean {
  const host = new URL(url).hostname;
  return SOCIAL_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function pageIdentity(value: string): string {
  const url = new URL(value);
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.+|fbclid|gclid|ref|sessionid|sid)$/i.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.href;
}

export function insideSchool(url: string, root: string): boolean {
  const target = new URL(url);
  const home = new URL(root);
  if (target.hostname.replace(/^www\./, "") !== home.hostname.replace(/^www\./, "") ||
      target.port !== home.port || isSignInPage(url) || isSocial(url)) return false;
  const folder = home.pathname.replace(/\/(?:[^/]+\.(?:html?|aspx?|php|jsp)|(?:home|welcome|index|default)\/?)$/i, "/").replace(/\/+$/, "");
  if (folder && target.pathname !== folder && !target.pathname.startsWith(`${folder}/`) && target.pathname !== home.pathname) {
    return false;
  }
  for (const [key, value] of home.searchParams) {
    if (/^(?:school(?:id|_id|code)?|campus(?:id|_id)?|site(?:id|_id)?|org(?:id|_id)?)$/i.test(key) &&
        target.searchParams.get(key) !== value) return false;
  }
  return true;
}

class PublicWeb {
  private hosts = new Map<string, { expires: number; allowed: Promise<boolean> }>();

  async allowed(value: string): Promise<boolean> {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const cached = this.hosts.get(host);
    if (cached && cached.expires > Date.now()) return cached.allowed;
    const result = (isIP(host) ? Promise.resolve([{ address: host, family: isIP(host) }]) : lookup(host, { all: true }))
      .then((addresses) => addresses.length > 0 && addresses.every(({ address, family }) =>
        family === 4 ? !blocked.check(address, "ipv4") : globalIPv6.check(address, "ipv6")))
      .catch(() => false);
    this.hosts.set(host, { expires: Date.now() + 60_000, allowed: result });
    return result;
  }

  async read(value: string, maximum: number, referer?: string, root?: string): Promise<{ url: string; status: number; type: string; bytes: Buffer }> {
    let url = value;
    const signal = AbortSignal.timeout(PAGE_TIMEOUT);
    for (let redirects = 0; redirects <= 5; redirects++) {
      if ((root && !insideSchool(url, root)) || !(await this.allowed(url))) throw new Error("Public website unavailable.");
      const response = await fetch(url, { redirect: "manual", signal, headers: referer ? { referer } : undefined });
      if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
        await response.body?.cancel();
        url = new URL(response.headers.get("location")!, url).href;
        continue;
      }
      const type = response.headers.get("content-type") ?? "";
      if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maximum) {
        await response.body?.cancel();
        throw new Error(response.ok ? `Resource at ${url} exceeds the download limit.` : `HTTP ${response.status} at ${url}`);
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { value: chunk, done } = await reader.read();
        if (done) return { url, status: response.status, type, bytes: Buffer.concat(chunks, size) };
        size += chunk.byteLength;
        if (size > maximum) {
          await reader.cancel();
          throw new Error("Resource exceeds the download limit.");
        }
        chunks.push(chunk);
      }
    }
    throw new Error("Too many redirects.");
  }
}

function cssUrls(css: string): string[] {
  return [...css.matchAll(CSS_URL)].map((match) => match[1] ?? match[2] ?? match[3]);
}

export function collectPage(inventory: Inventory, school: School, page: string, html: string): string[] {
  const $ = load(html);
  const base = normalizeUrl($("base[href]").first().attr("href") ?? page, page) ?? page;
  const stylesheetUrls: string[] = [];
  function add(value: string | undefined, source: string, metadata: string, ancestry = ""): void {
    addAsset(inventory, school, page, source, metadata, ancestry, { url: value, base });
  }
  $("img, picture source, input[type=image], video[poster], object[data], embed[src], image, [data-src], [data-image], [data-background-image]")
    .each((_, element) => {
      const { ancestry } = semanticAncestry(element, page, inventory.root!);
      const metadata = elementMetadata(element);
      const attributes = element.attribs;
      const directSet = [attributes.srcset, attributes["data-srcset"], attributes["data-lazy-srcset"]];
      // The DOM provides the selected source. Keep the other declared renditions too.
      const relative = directSet.flatMap((value) => value ? parseSourceSet(value) : []);
      for (const url of [...elementAssetUrls(element), ...relative, attributes.poster, attributes.data,
        attributes["xlink:href"], attributes["data-background-image"]]) add(url, element.tagName, metadata, ancestry);
    });
  $("link[href]").each((_, element) => {
    const { rel = "", href, as, imagesrcset } = element.attribs;
    if (/\b(?:stylesheet|manifest)\b/i.test(rel)) {
      const url = normalizeUrl(href, base);
      if (url) stylesheetUrls.push(url);
    }
    if (/\b(?:icon|apple-touch-icon|mask-icon|image_src)\b/i.test(rel) || as === "image") {
      add(href, "document image", `${rel} ${elementMetadata(element)}`);
      for (const url of parseSourceSet(imagesrcset ?? "")) add(url, "image preload", rel);
    }
  });
  $("meta[content]").each((_, element) => {
    const { property, name, itemprop, content } = element.attribs;
    const field = property ?? name ?? itemprop ?? "";
    if (/^(?:og:image(?::(?:url|secure_url))?|twitter:image(?::src)?|image|logo|msapplication-TileImage)$/i.test(field)) {
      add(content, "page metadata", field);
    }
  });
  $("svg, svg symbol").each((_, element) => {
    const { ancestry } = semanticAncestry(element, page, inventory.root!);
    const metadata = `${elementMetadata(element)} ${$(element).children("title, desc").text()}`;
    const id = element.attribs.id;
    const svg = element.tagName === "symbol" && id
      ? `<svg><defs>${$.xml(element)}</defs><use href="#${id.replaceAll('"', '&quot;')}"/></svg>`
      : materializeInlineSvg($, element);
    addAsset(inventory, school, page, "inline SVG", metadata, ancestry, { svg });
  });
  $("[style], style").each((_, element) => {
    const { ancestry } = semanticAncestry(element, page, inventory.root!);
    for (const url of cssUrls(element.attribs.style ?? $(element).text())) {
      add(url, "CSS image", elementMetadata(element), ancestry);
    }
  });
  $("script[type='application/ld+json']").each((_, element) => {
    try {
      const visit = (value: unknown, field = ""): void => {
        if (typeof value === "string" && /^(?:image|logo|thumbnailUrl|contentUrl)$/i.test(field)) add(value, "structured metadata", field);
        else if (Array.isArray(value)) value.forEach((item) => visit(item, field));
        else if (value && typeof value === "object") {
          for (const [key, item] of Object.entries(value)) visit(item, key === "url" && /^(image|logo)$/i.test(field) ? field : key);
        }
      };
      visit(JSON.parse($(element).text()));
    } catch { /* Invalid optional metadata. */ }
  });
  $("a[href], iframe[src]").each((_, element) => {
    const href = element.attribs.href ?? element.attribs.src;
    if (!href || /^[#]/.test(href) || "download" in element.attribs) {
      if (href && IMAGE_EXTENSION.test(href)) add(href, "linked image", $(element).text());
      return;
    }
    const url = normalizeUrl(href, base);
    if (!url) return;
    if (IMAGE_EXTENSION.test(url)) {
      add(url, "linked image", $(element).text());
    } else if (insideSchool(url, inventory.root!) && !ASSET_EXTENSION.test(url) &&
        !/(?:\bcalendar\b.*[?]|[?&](?:action|logout|search|share|print|replytocom)=|\/logout\b)/i.test(url)) {
      const key = pageIdentity(url);
      if (!inventory.visited.has(key)) inventory.pending.add(url);
    }
  });
  return stylesheetUrls;
}

// HTML srcset URLs can contain commas. A trailing comma or a descriptor separates entries.
function parseSourceSet(value: string): string[] {
  return [...value.matchAll(/([^\s]+?)(?:\s+[\d.]+[wx](?=\s*,|\s*$)|,(?=\s|$)|$)/g)]
    .map((match) => match[1]).filter(Boolean);
}

function addAsset(inventory: Inventory, school: School, page: string, source: string, metadata: string,
  ancestry: string, input: { url?: string; base?: string; svg?: string; image?: Buffer }): void {
  const url = input.url && (/^data:image\//i.test(input.url) ? input.url : normalizeUrl(input.url, input.base ?? page));
  if ((!url && !input.svg && !input.image) || (url && /\.(?:woff2?|ttf|otf|mp[34]|webm|pdf)(?:[?#]|$)/i.test(url))) return;
  const id = createHash("sha256").update(school.id).update("\0").update(url || input.svg || input.image!).digest("hex");
  const signal = [url && !url.startsWith("data:") ? url : "", metadata, ancestry].join(" ");
  const rank = tokenScore(signal).score + structuralScore(ancestry).score +
    institutionMatchScore({ ...school, website: inventory.root! }, signal).score;
  const existing = inventory.assets.get(id);
  if (!existing || rank > existing.rank) inventory.assets.set(id, {
    id, url: url || null, svg: input.svg, image: input.image, page, source,
    metadata: [metadata, ancestry].filter(Boolean).join(" · ").slice(0, 420), rank,
  });
}

export class Discovery {
  readonly web = new PublicWeb();
  private browser?: Promise<Browser | null>;
  private readonly hosts = new HostLimiter(500);

  async close(): Promise<void> {
    await (await this.browser?.catch(() => null))?.close();
  }

  async crawl(school: School, inventory: Inventory, budget: number, reviewing: () => boolean, onAssets?: () => void): Promise<void> {
    inventory.status = "crawling";
    let attempts = 0;
    try {
      while (inventory.pending.size && attempts < budget && reviewing()) {
        const url = inventory.pending.values().next().value!;
        inventory.pending.delete(url);
        const key = pageIdentity(url);
        if (inventory.visited.has(key)) continue;
        const entry = inventory.visited.size === 0;
        inventory.visited.add(key);
        attempts++;
        let attempted = url;
        try {
          const page = await this.hosts.run(url, async () => {
            try {
              return await this.render(url, inventory, school, entry, onAssets);
            } catch (error) {
              if (!entry || !url.startsWith("https:") || /^[a-z][a-z\d+.-]*:\/\//i.test(school.website?.trim() ?? "") || !connectionFailed(error)) throw error;
              const alternative = new URL(url);
              alternative.protocol = "http:";
              attempted = alternative.href;
              inventory.notes.add(`HTTPS connection failed at ${url}. Tried ${attempted}.`);
              return this.render(attempted, inventory, school, entry, onAssets);
            }
          });
          inventory.pages++;
          if (url !== attempted) inventory.notes.add(`Loaded ${page.url} (HTTP ${page.status}).`);
          onAssets?.();
          await this.styles(page.stylesheets, inventory, school, page.url);
          onAssets?.();
        } catch (error) {
          inventory.notes.add(entry ? `Website unavailable for collection. Tried ${attempted}. ${message(error)}` : "Some linked pages could not be opened.");
        }
      }
    } finally {
      inventory.status = inventory.pages ? "ready" : inventory.pending.size ? "waiting" : "manual";
    }
  }

  private async render(url: string, inventory: Inventory, school: School, entry: boolean, onAssets?: () => void): Promise<CrawledPage> {
    const browser = await (this.browser ??= launchChromium().catch(() => null));
    if (!browser) {
      inventory.notes.add("Rendered graphics require Chromium, Edge, or Chrome. HTML images are still available.");
      const response = await this.web.read(url, 4 * 1024 * 1024, undefined, entry ? undefined : inventory.root!);
      this.usePage(response.url, inventory, entry);
      if (!/html/i.test(response.type)) throw new Error("The address did not return an HTML page.");
      return { url: response.url, status: response.status, stylesheets: collectPage(inventory, school, response.url, response.bytes.toString("utf8")) };
    }
    if (!(await this.web.allowed(url))) throw new Error("The website could not be reached.");
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: "block", acceptDownloads: false });
    try {
      const page = await context.newPage();
      await context.route("**/*", async (route) => {
        const request = route.request();
        if (request.method() !== "GET" || request.resourceType() === "media" ||
          (request.isNavigationRequest() && request.url() !== url && !insideSchool(request.url(), inventory.root!)) ||
          !(await this.web.allowed(request.url()))) await route.abort();
        else await route.continue();
      });
      await context.routeWebSocket("**/*", (socket) => socket.close());
      const resources = new Map<string, Response>();
      page.on("requestfinished", (request) => {
        const response = request.existingResponse();
        if (!response?.ok() || request.resourceType() !== "image") return;
        for (let source = request as typeof request | null; source; source = source.redirectedFrom()) {
          const url = normalizeUrl(source.url());
          if (url) resources.set(url, response);
        }
      });
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT });
      const resolved = page.url();
      if (!response?.ok()) throw new Error(`HTTP ${response?.status() ?? "error"} at ${resolved}`);
      this.usePage(resolved, inventory, entry);
      const original = await response.text().catch(() => "");
      await page.waitForLoadState("load", { timeout: 850 }).catch(() => {});
      const stylesheets = [original, await page.content()].flatMap((html) => collectPage(inventory, school, resolved, html));
      const desktop = await this.renderedAssets(page, inventory, school, resolved).catch(() => {
        inventory.notes.add("Some rendered graphics could not be captured.");
        return [];
      });
      const publishLoadedImages = async () => {
        for (const url of resources.keys()) addAsset(inventory, school, resolved, "loaded image", "", "", { url });
        await this.rememberBrowserImages(inventory, resources);
        onAssets?.();
      };
      await publishLoadedImages();
      await this.captureElements(page, inventory, school, resolved, desktop);
      if (entry) {
        await page.setViewportSize({ width: 390, height: 844 });
        const mobile = await this.renderedAssets(page, inventory, school, resolved).catch(() => []);
        await publishLoadedImages();
        await this.captureElements(page, inventory, school, resolved, mobile);
      }
      return { url: resolved, status: response.status(), stylesheets };
    } finally {
      await context.close();
    }
  }

  private async rememberBrowserImages(inventory: Inventory, responses: Map<string, Response>): Promise<void> {
    const ranked = [...inventory.assets.values()].filter(({ url }) => url && (responses.has(url) || inventory.browserImages.has(url)))
      .sort((left, right) => right.rank - left.rank);
    const kept = new Map<string, Buffer>();
    let remaining = BROWSER_IMAGE_BYTES;
    for (const { url } of ranked) {
      if (kept.size >= BROWSER_IMAGE_LIMIT || !remaining) break;
      if (!url) continue;
      let bytes = inventory.browserImages.get(url);
      if (!bytes) {
        const response = responses.get(url)!;
        try {
          const size = (await response.request().sizes()).responseBodySize;
          if (size <= 0 || size > remaining) continue;
          bytes = await response.body();
        } catch {
          continue;
        }
      }
      if (bytes.length > remaining || !bytes.length) continue;
      kept.set(url, bytes);
      remaining -= bytes.length;
    }
    inventory.browserImages = kept;
  }

  private usePage(url: string, inventory: Inventory, entry: boolean): void {
    if (isSocial(url)) throw new Error("This website redirects to a social profile.");
    if (isSignInPage(url) || (!entry && !insideSchool(url, inventory.root!))) throw new Error("This address leads outside the school site or requires a sign-in.");
    if (entry) inventory.root = url;
    inventory.visited.add(pageIdentity(url));
  }

  private async styles(urls: string[], inventory: Inventory, school: School, page: string): Promise<void> {
    // Read each linked CSS file or manifest once across the school's pages.
    await Promise.all(urls.map(async (url) => {
      if (inventory.resources.has(url)) return;
      inventory.resources.add(url);
      try {
        const response = await this.web.read(url, 2 * 1024 * 1024, page);
        const content = response.bytes.toString("utf8");
        const links = /json|manifest/.test(response.type)
          ? (JSON.parse(content).icons ?? []).map((icon: { src?: string }) => icon.src).filter(Boolean) as string[]
          : cssUrls(content.replace(/@import[^;]+;/gi, ""));
        for (const link of links) addAsset(inventory, school, page, "stylesheet or manifest", "", "", { url: link, base: response.url });
        if (/css/i.test(response.type)) {
          const imports = [...content.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']/gi)];
          await this.styles(imports.map((match) => normalizeUrl(match[1], response.url)).filter((value): value is string => !!value), inventory, school, page);
        }
      } catch { /* An unavailable optional resource does not block review. */ }
    }));
  }

  private async renderedAssets(page: Page, inventory: Inventory, school: School, url: string): Promise<RenderedCrop[]> {
    const entries = await page.evaluate(() => {
      const results: Array<{ urls: string[]; png: string | null; metadata: string; ancestry: string; crop: boolean; index: number }> = [];
      const elements = [...document.querySelectorAll("*")];
      for (const [index, element] of elements.entries()) {
        const style = getComputedStyle(element);
        const pseudo = [getComputedStyle(element, "::before"), getComputedStyle(element, "::after")];
        const urls = [style, ...pseudo].flatMap((css) => [css.backgroundImage, css.maskImage, css.borderImageSource, css.content, css.listStyleImage])
          .flatMap((value) => [...value.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi)].map((match) => match[1] ?? match[2] ?? match[3]));
        if (element instanceof HTMLImageElement && element.currentSrc) urls.push(element.currentSrc);
        const box = element.getBoundingClientRect();
        const visible = box.width > 0 && box.height > 0 && style.visibility === "visible" && style.display !== "none";
        const meta = [element.tagName.toLowerCase(), ...["id", "class", "alt", "title", "aria-label", "role"].map((key) => element.getAttribute(key))].filter(Boolean).join(" ");
        const landmark = element.closest("header, footer, nav, main, [role=banner]");
        const link = element.closest("a[href]");
        const home = link instanceof HTMLAnchorElement && link.origin === location.origin && link.pathname.replace(/\/$/, "") === "/";
        let png: string | null = null;
        if (element instanceof HTMLCanvasElement && element.width && element.height) {
          try { png = element.toDataURL(); } catch { /* Capture a tainted canvas as rendered. */ }
        }
        const composed = element instanceof HTMLCanvasElement || style.maskImage !== "none" || style.clipPath !== "none" ||
          [style, ...pseudo].some((css) => css.backgroundImage.includes("gradient(") ||
            (css !== style && !["normal", "none", '""'].includes(css.content) && !css.content.startsWith("url("))) ||
          (element instanceof HTMLElement && !urls.length && !element.matches("img, picture, input[type=image]") &&
            !element.querySelector("img, svg") && /\b(?:logo|wordmark|logotype|brand-mark)\b/i.test(meta));
        const crop = visible && !png && composed && box.width <= 1600 && box.height <= 1000;
        if (crop) element.setAttribute("data-nukleio-capture", String(index));
        if (urls.length || png || crop) results.push({ urls, png, metadata: meta, ancestry: `${home ? "home-link " : ""}${landmark?.tagName.toLowerCase() ?? ""}`, crop, index });
      }
      return results;
    });
    for (const item of entries) {
      for (const asset of [...item.urls, item.png]) {
        if (asset) addAsset(inventory, school, url, "rendered image", item.metadata, item.ancestry, { url: asset });
      }
    }
    return entries.filter((item) => item.crop);
  }

  private async captureElements(page: Page, inventory: Inventory, school: School, url: string, crops: RenderedCrop[]): Promise<void> {
    for (const item of crops) {
      const image = await page.locator(`[data-nukleio-capture="${item.index}"]`).screenshot({ timeout: 700, animations: "disabled" }).catch(() => null);
      if (image) addAsset(inventory, school, url, "rendered element", item.metadata, item.ancestry, { image });
    }
  }
}

export function message(error: unknown): string {
  if (!(error instanceof Error)) return "Unknown error.";
  const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
  const text = (stderr.replace(/\x1b\[[0-9;]*m/g, "").trim() || error.message).replaceAll(/\s+/g, " ");
  return text.length > 400 ? `${text.slice(0, 397)}…` : text;
}
