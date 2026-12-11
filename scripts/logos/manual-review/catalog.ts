import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { queryLocal, queryRemote, runWrangler, sqlValue } from "../scrape-website-logos.js";
import type { SchoolPalette } from "./palette.js";

export type School = Record<string, string | number | null> & LogoFields & {
  id: string;
  source: string;
  source_id: string;
  name: string;
  normalized_name: string;
  category: "college" | "high_school";
  city: string | null;
  state: string | null;
  website: string | null;
};

export type SchoolIdentity = Pick<School, "source" | "source_id" | "category">;
export const LOGO_KINDS = ["lettermark", "seal", "symbol"] as const;
export type LogoKind = (typeof LOGO_KINDS)[number];
export type LogoKeys = Partial<Record<LogoKind, string | null>>;
export type LogoChoice = { key: string } | { file: string };
export type LogoChoices = Partial<Record<LogoKind, LogoChoice | null>>;
export type LogoReview = { slots: LogoChoices; palette: SchoolPalette; retireLegacy?: boolean };
export const SCHOOL_LOGO_COLUMNS = ["logo_key", "lettermark_logo", "seal_logo", "symbol_logo", "logo_reviewed_at", "legacy_logo_retired_at",
  "primary_color", "secondary_color", "palette_mode", "palette_source", "palette_source_key", "palette_reviewed_at"] as const;
export type LogoFields = Partial<Record<(typeof SCHOOL_LOGO_COLUMNS)[number], string | null>>;
export type LogoRow = LogoFields & { id: string };
const emptyLogo = "(logo_key IS NULL OR TRIM(logo_key) = '')";

export function logoKind(value: string): LogoKind | undefined {
  return LOGO_KINDS.find((kind) => kind === value);
}

export function readLogoSlots(row: LogoFields): LogoKeys {
  const slots: LogoKeys = {};
  for (const kind of LOGO_KINDS) {
    const key = row[`${kind}_logo`];
    if (key) slots[kind] = key;
    else if (row.logo_reviewed_at) slots[kind] = null;
  }
  return slots;
}

function identityOf(school: Pick<School, "source" | "source_id">): string {
  return `source = ${sqlValue(school.source)} AND source_id = ${sqlValue(school.source_id)}`;
}

export function sqlNullable(key: string | null | undefined): string {
  return key == null ? "NULL" : sqlValue(key);
}

const cloudflare = {
  remote: (sql: string) => queryRemote<LogoRow>(sql),
  local: (sql: string) => queryLocal<LogoRow>(sql),
  async upload(key: string, file: string): Promise<void> {
    await runWrangler([
      "r2", "object", "put", `nukleio-catalog-assets/${key}`,
      "--file", file, "--content-type", "image/webp", "--remote",
    ]);
  },
};

export function loadSchools(): Promise<School[]> {
  return queryLocal(`SELECT * FROM educational_institutions ORDER BY id;`, 96 * 1024 * 1024);
}

export async function readPublishedLogo(key: string): Promise<Buffer> {
  const directory = await mkdtemp(path.join(tmpdir(), "nukleio-logo-preview-"));
  try {
    const file = path.join(directory, "logo");
    await runWrangler(["r2", "object", "get", `nukleio-catalog-assets/${key}`, "--file", file, "--remote"]);
    return await readFile(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function uploadLogo(school: SchoolIdentity, id: string, file: string, upload: typeof cloudflare.upload): Promise<string> {
  const digest = createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 20);
  const category = school.category === "college" ? "colleges" : "high-schools";
  const key = `education/${category}/${encodeURIComponent(id)}-${digest}.webp`;
  await upload(key, file);
  return key;
}

export async function publishSchoolLogos(
  school: SchoolIdentity,
  review: LogoReview,
  progress?: (step: string) => void,
  store = cloudflare,
): Promise<LogoRow> {
  const identity = identityOf(school);
  const fields = SCHOOL_LOGO_COLUMNS.join(", ");
  const select = `SELECT id, ${fields} FROM educational_institutions WHERE ${identity};`;
  progress?.("Checking remote D1");
  let published = (await store.remote(select))[0];
  if (!published) throw new Error("This record is missing from remote D1.");

  if (!published.palette_reviewed_at) {
    const keys: LogoKeys = {};
    const uploads = new Map<string, string>();
    for (const kind of LOGO_KINDS) {
      const choice = review.slots[kind];
      if (choice === undefined) throw new Error("Finish all three logo types before publishing.");
      if (choice === null || "key" in choice) {
        keys[kind] = choice?.key ?? null;
      } else {
        let key = uploads.get(choice.file);
        if (!key) {
          progress?.("Uploading image to R2");
          key = await uploadLogo(school, published.id, choice.file, store.upload);
          uploads.set(choice.file, key);
        }
        keys[kind] = key;
      }
    }
    const { primary, secondary, mode, source } = review.palette;
    progress?.("Saving logo types and palette in remote D1");
    const assignments = LOGO_KINDS.map((kind) => `${kind}_logo = ${sqlNullable(keys[kind])}`);
    const result = await store.remote(`UPDATE educational_institutions SET
  ${assignments.join(", ")}, logo_reviewed_at = COALESCE(logo_reviewed_at, CURRENT_TIMESTAMP),
  legacy_logo_retired_at = ${review.retireLegacy ? "COALESCE(legacy_logo_retired_at, CURRENT_TIMESTAMP)" : "legacy_logo_retired_at"},
  primary_color = ${sqlNullable(primary)}, secondary_color = ${sqlNullable(secondary)},
  palette_mode = ${sqlValue(mode)}, palette_source = ${sqlNullable(source)},
  palette_source_key = ${sqlNullable(source ? keys[source] : null)},
  palette_reviewed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
WHERE ${identity} AND palette_reviewed_at IS NULL RETURNING id, ${fields};`);
    // A previously completed remote review wins even when two laptops start publishing together.
    published = result[0] ?? (await store.remote(select))[0];
  }
  if (!published?.palette_reviewed_at) throw new Error("The published logo review could not be confirmed.");

  progress?.("Updating local D1");
  const assignments = SCHOOL_LOGO_COLUMNS.filter((column) => column !== "logo_key")
    .map((column) => `${column} = ${sqlNullable(published[column])}`);
  const updated = await store.local(`UPDATE educational_institutions SET
  logo_key = COALESCE(${sqlNullable(published.logo_key)}, logo_key), ${assignments.join(", ")}, updated_at = CURRENT_TIMESTAMP
WHERE ${identity} RETURNING id;`);
  if (!updated[0]) throw new Error("This record is missing from local D1.");
  return published;
}

export async function publishLogo(
  school: SchoolIdentity,
  file: string,
  progress?: (step: string) => void,
  store = cloudflare,
): Promise<string> {
  // Local and remote catalogs assign different row IDs to the same source record.
  const identity = identityOf(school);
  const select = `SELECT id, logo_key FROM educational_institutions WHERE ${identity};`;
  progress?.("Checking remote D1");
  const remote = (await store.remote(select))[0];
  if (!remote) throw new Error("This record is missing from remote D1.");

  let key = remote.logo_key?.trim();
  if (!key) {
    progress?.("Uploading image to R2");
    const proposed = await uploadLogo(school, remote.id, file, store.upload);
    progress?.("Updating remote D1");
    const updated = await store.remote(
      `UPDATE educational_institutions SET logo_key = ${sqlValue(proposed)}, updated_at = CURRENT_TIMESTAMP
       WHERE ${identity} AND ${emptyLogo} RETURNING id, logo_key;`,
    );
    // A concurrent editor can fill the field between our read and conditional write.
    key = (updated[0] ?? (await store.remote(select))[0])?.logo_key?.trim();
    if (!key) throw new Error("The remote logo could not be confirmed.");
  }

  progress?.("Updating local D1");
  const updated = await store.local(
    `UPDATE educational_institutions SET logo_key = ${sqlValue(key)}, updated_at = CURRENT_TIMESTAMP
     WHERE ${identity} AND ${emptyLogo} RETURNING id, logo_key;`,
  );
  const local = updated[0] ?? (await store.local(select))[0];
  if (local?.logo_key !== key) throw new Error("Local D1 is missing this record or has a different logo key.");
  return key;
}
