import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { queryLocal, queryRemote, runWrangler, sqlValue } from "../scrape-website-logos.js";

export type School = Record<string, string | number | null> & {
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
type LogoRow = { id: string; logo_key: string | null };
const emptyLogo = "(logo_key IS NULL OR TRIM(logo_key) = '')";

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
  return queryLocal(`SELECT * FROM educational_institutions WHERE ${emptyLogo} ORDER BY id;`, 96 * 1024 * 1024);
}

export async function publishLogo(
  school: SchoolIdentity,
  file: string,
  progress?: (step: string) => void,
  store = cloudflare,
): Promise<string> {
  // Local and remote catalogs assign different row IDs to the same source record.
  const identity = `source = ${sqlValue(school.source)} AND source_id = ${sqlValue(school.source_id)}`;
  const select = `SELECT id, logo_key FROM educational_institutions WHERE ${identity};`;
  progress?.("Checking remote D1");
  const remote = (await store.remote(select))[0];
  if (!remote) throw new Error("This record is missing from remote D1.");

  let key = remote.logo_key?.trim();
  if (!key) {
    const digest = createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 20);
    const category = school.category === "college" ? "colleges" : "high-schools";
    const proposed = `education/${category}/${encodeURIComponent(remote.id)}-${digest}.webp`;
    progress?.("Uploading image to R2");
    await store.upload(proposed, file);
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
