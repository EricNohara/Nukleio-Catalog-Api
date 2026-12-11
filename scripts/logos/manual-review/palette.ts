import sharp from "sharp";
import type { LogoKind } from "./catalog.js";

export type Colors = { primary: string | null; secondary: string | null };
export type Suggestion = Colors & { quality: 0 | 1 | 2 | 3 };
export type SchoolPalette = Colors & { mode: "auto" | "source" | "manual"; source: LogoKind | null };

export const PALETTE_PRIORITY: readonly LogoKind[] = ["lettermark", "symbol", "seal"];
const EMPTY: Colors = { primary: null, secondary: null };
const HEX = /^#[a-f\d]{6}$/i;

export function isColor(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && HEX.test(value));
}

export function autoPalette(suggestions: Partial<Record<LogoKind, Suggestion>>): SchoolPalette {
  const source = PALETTE_PRIORITY.reduce<LogoKind | null>((best, kind) =>
    (suggestions[kind]?.quality ?? 0) > (best ? suggestions[best]!.quality : 0) ? kind : best, null);
  const colors = source ? suggestions[source]! : EMPTY;
  return { primary: colors.primary, secondary: colors.secondary, mode: "auto", source };
}

type RGB = [number, number, number];
type Bin = { total: number; rgb: RGB };
const chroma = (rgb: RGB) => Math.max(...rgb) - Math.min(...rgb);
const distance = (a: RGB, b: RGB) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const hex = (rgb: RGB) => `#${rgb.map((value) => Math.round(value).toString(16).padStart(2, "0")).join("")}`;

export async function suggestPalette(bytes: Buffer): Promise<Suggestion> {
  const { data, info: { width, height } } = await sharp(bytes, { limitInputPixels: 50_000_000 })
    .resize(96, 96, { fit: "inside", withoutEnlargement: true }).toColourspace("srgb").ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  const pixels: RGB[] = [];
  const perimeter: RGB[] = [];
  for (let i = 0; i < width * height; i++) {
    if (data[i * 4 + 3] < 144) continue;
    const rgb: RGB = [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]];
    pixels.push(rgb);
    const x = i % width;
    if (!x || x === width - 1 || i < width || i >= width * (height - 1)) perimeter.push(rgb);
  }
  if (!pixels.length) return { ...EMPTY, quality: 0 };

  // A nearly uniform neutral border is often an opaque backdrop. Keep it when there is no separate foreground.
  const border = perimeter.length ? perimeter.reduce<RGB>((sum, pixel) =>
    [sum[0] + pixel[0], sum[1] + pixel[1], sum[2] + pixel[2]], [0, 0, 0]).map((channel) => channel / perimeter.length) as RGB : null;
  const foreground = border && chroma(border) < 22 && perimeter.filter((pixel) => distance(pixel, border) < 36).length >= perimeter.length * 0.88
    ? pixels.filter((pixel) => distance(pixel, border) >= 36) : pixels;
  const sample = foreground.length >= Math.max(2, pixels.length * 0.025) ? foreground : pixels;
  const bins = new Map<number, Bin>();
  for (const rgb of sample) {
    const index = ((rgb[0] >> 5) * 8 + (rgb[1] >> 5)) * 8 + (rgb[2] >> 5);
    const bin = bins.get(index);
    if (bin) {
      bin.total++;
      for (let channel = 0; channel < 3; channel++) bin.rgb[channel] += rgb[channel];
    } else bins.set(index, { total: 1, rgb: [...rgb] });
  }
  const ranked = [...bins.values()].sort((left, right) => right.total - left.total)
    .map(({ total, rgb }) => ({ total, rgb: rgb.map((value) => value / total) as RGB }));
  const clusters: Bin[] = [];
  for (const color of ranked) {
    const nearby = clusters.find(({ rgb }) => distance(rgb, color.rgb) < 48);
    if (nearby) {
      nearby.rgb = nearby.rgb.map((value, i) => (value * nearby.total + color.rgb[i] * color.total) / (nearby.total + color.total)) as RGB;
      nearby.total += color.total;
    } else clusters.push(color);
  }
  const meaningful = clusters.sort((left, right) => right.total - left.total)
    .filter(({ total }) => total >= sample.length * 0.04);
  const saturated = meaningful.filter(({ rgb }) => chroma(rgb) >= 35);
  const first = saturated[0] ?? meaningful[0] ?? ranked[0];
  const second = (saturated.length ? saturated : meaningful).find(({ rgb }) => distance(first.rgb, rgb) >= 65);
  const coverage = saturated.reduce((sum, candidate) => sum + candidate.total, 0) / sample.length;
  return { primary: hex(first.rgb), secondary: second ? hex(second.rgb) : null, quality: coverage >= 0.18 ? 3 : coverage > 0 ? 2 : 1 };
}
