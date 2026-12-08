import { chromium, type Browser } from "playwright-core";

const MAX_ELEMENTS = 40;
const MAX_ASSETS = 24;
const MAX_CROPS = 2;

export type RenderedBrandAsset = {
  url: string | null;
  svg: string | null;
  image: Buffer | null;
  source: "rendered-image" | "rendered-css" | "rendered-svg" | "rendered-crop";
  region: "home" | "header" | "footer";
  width: number;
  height: number;
};

export async function launchChromium(): Promise<Browser> {
  for (const channel of [undefined, "msedge", "chrome"]) {
    try {
      return await chromium.launch({ channel, headless: true, chromiumSandbox: true, timeout: 10_000 });
    } catch {
      // Try another installed browser when the bundled one is unavailable.
    }
  }
  throw new Error("Rendered discovery needs Chromium, Microsoft Edge, or Google Chrome. Run npx playwright-core install chromium if necessary.");
}

export class RenderedBranding {
  private browser: Promise<Browser> | null = null;

  private launch(): Promise<Browser> {
    return this.browser ??= launchChromium();
  }

  async discover(website: string, timeout: number): Promise<{ url: string; assets: RenderedBrandAsset[] }> {
    const browser = await this.launch();
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
      deviceScaleFactor: 2,
      acceptDownloads: false,
      serviceWorkers: "block",
    });
    try {
      const response = await page.goto(website, { waitUntil: "load", timeout }).catch((error: unknown) => {
        // A slow unrelated resource can hold the load event open after the DOM is ready.
        if (error instanceof Error && error.name === "TimeoutError" && page.url() !== "about:blank") return null;
        throw error;
      });
      if (response && response.status() >= 400) throw new Error(`Rendered page returned HTTP ${response.status()}.`);
      const finalUrl = page.url();
      const assets: RenderedBrandAsset[] = [];
      const seen = new Set<string>();
      for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        const viewportLimit = assets.length + MAX_ASSETS / 2;
        const entries = await page.evaluate(({ maximum, original }) => {
          const site = new URL(location.href);
          const originalPath = new URL(original).pathname.replace(/\/$/, "");
          const homeLinks = new Set<Element>();
          for (const link of document.querySelectorAll<HTMLAnchorElement>("a[href]")) {
            if (/^[#?]/.test(link.getAttribute("href") ?? "")) continue;
            const target = new URL(link.href);
            if (target.origin !== site.origin ||
                (target.pathname !== "/" && target.pathname.replace(/\/$/, "") !== originalPath)) continue;
            homeLinks.add(link);
            if (homeLinks.size === 24) break;
          }
          const selectors = "header, nav, [role=banner], footer, [role=contentinfo]";
          const structural = [...document.querySelectorAll(selectors)].slice(0, 24);
          const elements = new Set([...homeLinks, ...structural]);
          for (const root of [...elements]) {
            // Cap inspection before website navigation or news galleries swamp the header.
            for (const child of [...root.querySelectorAll("*")].slice(0, 100)) elements.add(child);
            if (elements.size >= 1000) break;
          }
          // Some sites paint their branding on a plain div outside a header landmark.
          if (structural.length === 0) {
            for (const fraction of [0.04, 0.12, 0.24, 0.5, 0.76, 0.88, 0.96]) {
              for (const y of [16, 40, 80, 120, 160]) {
                for (const element of document.elementsFromPoint(innerWidth * fraction, y).slice(0, 3)) {
                  if (element !== document.body && element !== document.documentElement) elements.add(element);
                }
              }
            }
          }
          const results = [];
          for (const element of elements) {
            if (element.closest("button, [role=button], [role=menuitem], [hidden], svg defs, svg symbol")) continue;
            const box = element.getBoundingClientRect();
            const style = getComputedStyle(element);
            if (box.width < 12 || box.height < 12 || box.width > innerWidth || box.height > 350 ||
                style.display === "none" || style.visibility !== "visible" || Number(style.opacity) === 0) continue;
            const link = element.closest("a[href]");
            const region = link && homeLinks.has(link) ? "home" as const :
              element.closest("footer, [role=contentinfo]") ? "footer" as const : "header" as const;
            const found: Array<{ url: string | null; svg: string | null; source: "rendered-image" | "rendered-css" | "rendered-svg" | "rendered-crop" }> = [];
            if (element instanceof HTMLImageElement && (element.currentSrc || element.src)) {
              found.push({ url: element.currentSrc || element.src, svg: null, source: "rendered-image" });
            } else if (element instanceof SVGSVGElement && !element.ownerSVGElement) {
              found.push({ url: null, svg: element.outerHTML, source: "rendered-svg" });
            }
            for (const computed of [style, getComputedStyle(element, "::before"), getComputedStyle(element, "::after")]) {
              if (computed !== style && ["none", "normal"].includes(computed.content)) continue;
              const values = [computed.backgroundImage, computed.maskImage, computed.content];
              for (const value of values) {
                for (const match of value.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/g)) {
                  const url = (match[1] ?? match[2] ?? match[3]).trim();
                  if (/^https?:\/\//i.test(url)) found.push({ url, svg: null, source: "rendered-css" });
                }
              }
            }
            const crop = found.length === 0 &&
              ((element.matches("a[href]") && region === "home" && Boolean(element.textContent?.trim())) ||
              element instanceof HTMLCanvasElement) && box.width <= 640 && box.height <= 200;
            if (crop) found.push({ url: null, svg: null, source: "rendered-crop" });
            for (const asset of found) results.push({
              ...asset, region, width: box.width, height: box.height,
              x: box.x + scrollX, y: box.y + scrollY,
            });
          }
          const priority = { home: 0, header: 1, footer: 2 };
          return results.sort((left, right) => priority[left.region] - priority[right.region] ||
            Math.min(right.width * right.height, 40_000) - Math.min(left.width * left.height, 40_000) ||
            left.y - right.y || left.x - right.x).slice(0, maximum);
        }, { maximum: MAX_ELEMENTS, original: website });

        let crops = assets.filter((asset) => asset.source === "rendered-crop").length;
        for (const { x, y, ...asset } of entries) {
          if (assets.length >= viewportLimit) break;
          const key = asset.url ?? asset.svg ?? `${asset.region}:${x}:${y}:${asset.width}:${asset.height}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (asset.source === "rendered-crop") {
            if (crops >= MAX_CROPS || x < 0 || y < 0) continue;
            const image = await page.screenshot({
              clip: { x, y, width: asset.width, height: asset.height },
              timeout: Math.min(timeout, 2_000),
              animations: "disabled",
            }).catch(() => null);
            if (image) {
              assets.push({ ...asset, image });
              crops++;
            }
          } else {
            assets.push({ ...asset, image: null });
          }
        }
      }
      return { url: finalUrl, assets };
    } finally {
      await page.context().close();
    }
  }

  async close(): Promise<void> {
    const browser = await this.browser?.catch(() => null);
    await browser?.close();
  }
}
