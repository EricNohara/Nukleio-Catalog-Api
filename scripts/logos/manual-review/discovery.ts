import { load } from "cheerio";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { Browser, Page } from "playwright-core";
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
const RENDER_TIMEOUT = 3_000;
const CROP_LIMIT = 3;
const LOGO_SIGNAL = /logo|wordmark|crest|emblem|\bseal\b/i;
const BRAND_LINK = /\b(?:brand(?:ing)?|visual[ -]identity|logos?|trademarks?|brand[ -]guidelines)\b/i;
const ABOUT_LINK = /\b(?:about(?:[ -]us)?|our[ -]school)\b/i;
const CONNECTION_ERROR = /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ERR_CONNECTION_(?:REFUSED|RESET|CLOSED|TIMED_OUT)|ERR_TIMED_OUT|ERR_SSL_(?:PROTOCOL_ERROR|VERSION_OR_CIPHER_MISMATCH|WRONG_VERSION_NUMBER))\b/;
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
  group?: string;
  likelyLogo?: boolean;
};

export type Inventory = {
  status: "waiting" | "ready" | "manual";
  root: string | null;
  pages: number;
  notes: Set<string>;
  linkedPages: Map<string, number>;
  assets: Map<string, Asset>;
};

type RenderedCrop = { index: number; metadata: string; ancestry: string };

export function newInventory(school: School): Inventory {
  const root = normalizeUrl(school.website ?? "");
  const social = root && isSocial(root);
  const notes = new Set<string>();
  if (!root) notes.add(school.website ? "The recorded website address could not be opened." : "This school has no website on record.");
  if (social) notes.add("This record links to a social profile. Open it in your browser or search for a logo.");
  return {
    status: root && !social ? "waiting" : "manual", root, pages: 0, notes,
    linkedPages: new Map(), assets: new Map(),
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

  async read(value: string, maximum: number, referer?: string, root?: string, timeout = PAGE_TIMEOUT): Promise<{ url: string; status: number; type: string; bytes: Buffer }> {
    let url = value;
    const signal = AbortSignal.timeout(timeout);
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

export function collectPage(inventory: Inventory, school: School, page: string, html: string): void {
  const $ = load(html);
  const base = normalizeUrl($("base[href]").first().attr("href") ?? page, page) ?? page;
  function add(value: string | undefined, source: string, metadata: string, ancestry = "", group?: string): void {
    addAsset(inventory, school, page, source, metadata, ancestry, { url: value, base, group });
  }
  $("img, picture source, input[type=image], video[poster], object[data], embed[src], image, [data-src], [data-image], [data-background-image]")
    .each((_, element) => {
      const { ancestry } = semanticAncestry(element, page, inventory.root!);
      const metadata = elementMetadata(element);
      const attributes = element.attribs;
      const directSet = [attributes.srcset, attributes["data-srcset"], attributes["data-lazy-srcset"]];
      // The DOM provides the selected source. Keep the other declared renditions too.
      const relative = directSet.flatMap((value) => value ? parseSourceSet(value) : []);
      const primary = normalizeUrl(attributes["data-src"] || attributes.src || "", base);
      const shared = relative.length ? primary ?? normalizeUrl(relative[0], base) : null;
      const group = shared ? sizeVariantGroup(shared) : undefined;
      for (const url of [...relative, ...elementAssetUrls(element), attributes.poster, attributes.data,
        attributes["xlink:href"], attributes["data-background-image"]]) add(url, element.tagName, metadata, ancestry, group);
    });
  $("link[href]").each((_, element) => {
    const { rel = "", href, as, imagesrcset } = element.attribs;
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
  $("a[href]").each((_, element) => {
    const href = element.attribs.href;
    if (!href || /^[#]/.test(href) || "download" in element.attribs) {
      if (href && IMAGE_EXTENSION.test(href)) add(href, "linked image", $(element).text());
      return;
    }
    const url = normalizeUrl(href, base);
    if (!url) return;
    if (IMAGE_EXTENSION.test(url)) {
      add(url, "linked image", $(element).text());
    } else if (insideSchool(url, inventory.root!) && !ASSET_EXTENSION.test(url) &&
        !/[?&](?:action|logout|search|share|print|replytocom)=|\/logout\b/i.test(url) && pageIdentity(url) !== pageIdentity(page)) {
      const label = `${new URL(url).pathname} ${$(element).text()}`.replace(/_/g, " ");
      const rank = BRAND_LINK.test(label) ? 2 : ABOUT_LINK.test(label) ? 1 : 0;
      if (rank > (inventory.linkedPages.get(url) ?? 0)) inventory.linkedPages.set(url, rank);
    }
  });
}

// HTML srcset URLs can contain commas. A trailing comma or a descriptor separates entries.
function parseSourceSet(value: string): string[] {
  return [...value.matchAll(/([^\s]+?)(?:\s+([\d.]+)[wx](?=\s*,|\s*$)|,(?=\s|$)|$)/g)]
    .sort((left, right) => Number(right[2] ?? 0) - Number(left[2] ?? 0))
    .map((match) => match[1]).filter(Boolean);
}

function sizeVariantGroup(url: string): string {
  const address = new URL(url);
  address.pathname = address.pathname.replace(/-\d{2,5}x\d{2,5}(?=\.[a-z]+$)/i, "");
  for (const [key, value] of [...address.searchParams]) {
    if (/^(?:w|h|width|height|dpr)$/i.test(key) && /^\d+(?:\.\d+)?$/.test(value)) address.searchParams.delete(key);
  }
  return address.href;
}

export function hasLikelyLogo(inventory: Inventory): boolean {
  return [...inventory.assets.values()].some((asset) => asset.likelyLogo);
}

function assetRank(school: School, root: string, signal: string, ancestry: string): number {
  return tokenScore(signal).score + structuralScore(ancestry).score +
    institutionMatchScore({ ...school, website: root }, signal).score + (ancestry.includes("home-link") ? 15 : 0);
}

function addAsset(inventory: Inventory, school: School, page: string, source: string, metadata: string,
  ancestry: string, input: { url?: string; base?: string; svg?: string; image?: Buffer; group?: string }): void {
  const url = input.url && (/^data:image\//i.test(input.url) ? input.url : normalizeUrl(input.url, input.base ?? page));
  if ((!url && !input.svg && !input.image) || (url && /\.(?:woff2?|ttf|otf|mp[34]|webm|pdf)(?:[?#]|$)/i.test(url))) return;
  const id = createHash("sha256").update(school.id).update("\0").update(url || input.svg || input.image!).digest("hex");
  const externalUrl = url && !url.startsWith("data:") ? url : null;
  const signal = [externalUrl ? new URL(externalUrl).pathname : "", metadata, ancestry].join(" ");
  const rank = assetRank(school, inventory.root!, signal, ancestry);
  const likelyLogo = rank >= 15 && (LOGO_SIGNAL.test(signal) || ancestry.includes("home-link"));
  const existing = inventory.assets.get(id);
  if (!existing || rank > existing.rank) inventory.assets.set(id, {
    id, url: url || null, svg: input.svg, image: input.image, page, source,
    metadata: [metadata, ancestry].filter(Boolean).join(" · ").slice(0, 420), rank, likelyLogo,
    group: input.group ?? existing?.group ?? (externalUrl ? sizeVariantGroup(externalUrl) : undefined),
  });
}

export class Discovery {
  readonly web = new PublicWeb();
  private browser?: Promise<Browser | null>;
  private readonly hosts = new HostLimiter(500);

  async close(): Promise<void> {
    await (await this.browser?.catch(() => null))?.close();
  }

  async homepage(school: School, inventory: Inventory): Promise<void> {
    const url = inventory.root!;
    let attempted = url;
    try {
      await this.hosts.run(url, async () => {
        try {
          await this.readPage(url, inventory, school, true);
        } catch (error) {
          if (!url.startsWith("https:") || /^[a-z][a-z\d+.-]*:\/\//i.test(school.website?.trim() ?? "") || !connectionFailed(error)) throw error;
          const alternative = new URL(url);
          alternative.protocol = "http:";
          attempted = alternative.href;
          inventory.notes.add(`HTTPS connection failed at ${url}. Tried ${attempted}.`);
          await this.readPage(attempted, inventory, school, true);
        }
      });
    } catch (error) {
      inventory.notes.add(`Website unavailable for collection. Tried ${attempted}. ${message(error)}`);
    } finally {
      inventory.status = inventory.pages ? "ready" : "manual";
    }
  }

  async fallback(school: School, inventory: Inventory, reviewing: () => boolean): Promise<void> {
    const linked = [...inventory.linkedPages].sort((left, right) => right[1] - left[1])[0]?.[0];
    if (linked && reviewing()) {
      await this.hosts.run(linked, async () => {
        if (!reviewing()) return;
        await this.readPage(linked, inventory, school, false).catch(() => {
          inventory.notes.add("The linked branding or about page could not be opened.");
        });
      });
    }
    if (!reviewing() || hasLikelyLogo(inventory)) return;
    const url = inventory.root!;
    await this.hosts.run(url, async () => {
      if (!reviewing()) return;
      await this.render(url, inventory, school).catch(() => {
        inventory.notes.add("Some rendered graphics could not be collected.");
      });
    });
  }

  private async readPage(url: string, inventory: Inventory, school: School, entry: boolean): Promise<void> {
    const response = await this.web.read(url, 4 * 1024 * 1024, undefined, entry ? undefined : inventory.root!, entry ? PAGE_TIMEOUT : RENDER_TIMEOUT);
    if (!/html/i.test(response.type)) throw new Error("The address did not return an HTML page.");
    if (isSocial(response.url)) throw new Error("This website redirects to a social profile.");
    if (isSignInPage(response.url)) throw new Error("This address requires a sign-in.");
    if (entry) inventory.root = response.url;
    else if (pageIdentity(response.url) === pageIdentity(inventory.root!)) return;
    collectPage(inventory, school, response.url, response.bytes.toString("utf8"));
    inventory.pages++;
  }

  private async render(url: string, inventory: Inventory, school: School): Promise<void> {
    const browser = await (this.browser ??= launchChromium().catch(() => null));
    if (!browser) {
      inventory.notes.add("Rendered graphics require Chromium, Edge, or Chrome. HTML images are still available.");
      return;
    }
    if (!(await this.web.allowed(url))) throw new Error("The website could not be reached.");
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: "block", acceptDownloads: false });
    try {
      const page = await context.newPage();
      await context.route("**/*", async (route) => {
        const request = route.request();
        if (request.method() !== "GET" || ["image", "media", "font"].includes(request.resourceType()) ||
          (request.isNavigationRequest() && !insideSchool(request.url(), url)) ||
          !(await this.web.allowed(request.url()))) await route.abort();
        else await route.continue();
      });
      await context.routeWebSocket("**/*", (socket) => socket.close());
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: RENDER_TIMEOUT });
      const resolved = page.url();
      if (!response?.ok()) throw new Error(`HTTP ${response?.status() ?? "error"} at ${resolved}`);
      if (!insideSchool(resolved, url)) throw new Error("This address leads outside the school site or requires a sign-in.");
      await page.waitForLoadState("load", { timeout: 500 }).catch(() => {});
      collectPage(inventory, school, resolved, await page.content());
      const crops = await this.renderedAssets(page, inventory, school, resolved);
      if (!hasLikelyLogo(inventory)) await this.captureElements(page, inventory, school, resolved, crops);
    } finally {
      await context.close();
    }
  }

  private async renderedAssets(page: Page, inventory: Inventory, school: School, url: string): Promise<RenderedCrop[]> {
    const entries = await page.evaluate(() => {
      const results: Array<{ urls: string[]; metadata: string; ancestry: string; crop: boolean; index: number }> = [];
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
        const composed = element instanceof HTMLCanvasElement || style.maskImage !== "none" || style.clipPath !== "none" ||
          [style, ...pseudo].some((css) => css.backgroundImage.includes("gradient(") ||
            (css !== style && !["normal", "none", '""'].includes(css.content) && !css.content.startsWith("url("))) ||
          (element instanceof HTMLElement && !urls.length && !element.matches("img, picture, input[type=image]") &&
            !element.querySelector("img, svg") && /\b(?:logo|wordmark|logotype|brand-mark)\b/i.test(meta));
        const crop = visible && composed && !urls.length && box.width <= 1600 && box.height <= 1000;
        if (crop) element.setAttribute("data-nukleio-capture", String(index));
        if (urls.length || crop) results.push({ urls, metadata: meta, ancestry: `${home ? "home-link " : ""}${landmark?.tagName.toLowerCase() ?? ""}`, crop, index });
      }
      return results;
    });
    for (const item of entries) {
      for (const asset of item.urls) {
        if (asset) addAsset(inventory, school, url, "rendered image", item.metadata, item.ancestry, { url: asset });
      }
    }
    return entries.filter((item) => item.crop);
  }

  private async captureElements(page: Page, inventory: Inventory, school: School, url: string, crops: RenderedCrop[]): Promise<void> {
    const shortlist = crops.map((crop) => ({ crop, rank: assetRank(school, inventory.root!, `${crop.metadata} ${crop.ancestry}`, crop.ancestry) }))
      .sort((left, right) => right.rank - left.rank).slice(0, CROP_LIMIT);
    for (const { crop: item } of shortlist) {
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
