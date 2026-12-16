import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadSchools, logoKind } from "./catalog.js";
import { message } from "./discovery.js";
import { isColor } from "./palette.js";
import { IMAGE_LIMIT, Review, ReviewError } from "./review.js";

const HOST = "127.0.0.1";
const PORT = 4174;
const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
]);

function output(response: ServerResponse, status: number, type: string, content: Buffer | string): void {
  response.writeHead(status, { "Content-Type": type });
  response.end(content);
}

function json(response: ServerResponse, value: unknown, status = 200): void {
  output(response, status, "application/json; charset=utf-8", JSON.stringify(value));
}

async function body(request: IncomingMessage, max: number): Promise<Buffer> {
  if (Number(request.headers["content-length"]) > max) {
    request.resume();
    throw new ReviewError(413, "The upload is too large. Use an image up to 12 MB.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) {
      request.resume();
      throw new ReviewError(413, "The upload is too large. Use an image up to 12 MB.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function paletteEdit(params: URLSearchParams) {
  const mode = params.get("palette");
  if (mode === null) return undefined;
  if (mode === "source") return { mode } as const;
  const colors = { primary: params.get("primary")?.trim().toLowerCase() || null,
    secondary: params.get("secondary")?.trim().toLowerCase() || null };
  if (mode !== "manual" || !isColor(colors.primary) || !isColor(colors.secondary)) throw new ReviewError(422, "Use six-digit hex colors like #163b71, or leave a color blank.");
  return { mode, ...colors } as const;
}

export function createReviewServer(review: Review) {
  const server = createServer(async (request, response) => {
    const address = server.address();
    const origin = `http://${HOST}:${typeof address === "object" && address ? address.port : 0}`;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy",
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    try {
      if (`http://${request.headers.host}` !== origin || !request.url?.startsWith("/") || request.url.startsWith("//")) {
        throw new ReviewError(403, "Open the app from its 127.0.0.1 address.");
      }
      const url = new URL(request.url, origin);
      const school = url.searchParams.get("school") ?? "";
      const batch = url.searchParams.get("batch") ?? "";
      const staged = url.searchParams.get("staged") ?? "";
      if (request.method === "GET") {
        const file = files.get(url.pathname);
        if (file) return output(response, 200, file[1], readFileSync(path.join(import.meta.dirname, "web", file[0])));
        if (url.pathname === "/api/state") return json(response, review.summary());
        if (url.pathname === "/api/school") return json(response, review.detail(school));
        if (url.pathname === "/api/preview") {
          const asset = url.searchParams.get("asset") ?? "";
          return output(response, 200, "image/webp", await review.image(school, asset, url.searchParams.has("full")));
        }
        if (url.pathname === "/api/logo") {
          const value = url.searchParams.get("kind") ?? "";
          const kind = value === "existing" ? value : logoKind(value);
          if (!kind) throw new ReviewError(422, "Choose a logo type.");
          return output(response, 200, "image/webp", await review.savedLogo(school, kind));
        }
        if (url.pathname === "/api/image-palette") {
          const asset = url.searchParams.get("asset");
          const value = url.searchParams.get("kind") ?? "";
          const kind = value === "existing" ? value : logoKind(value);
          if (!asset && !kind) throw new ReviewError(422, "Choose an image to preview its colors.");
          return json(response, await review.imagePalette(school, asset ? { asset } : { kind: kind! }));
        }
        if (url.pathname === "/api/staged") return output(response, 200, "image/webp", review.stagedImage(school, batch, staged));
      } else if (request.method === "POST") {
        if (request.headers.origin !== origin || request.headers["x-logo-review"] !== "1") {
          throw new ReviewError(403, "Use the review app to make changes.");
        }
        const rawKind = url.searchParams.get("kind") ?? "";
        const kind = logoKind(rawKind);
        const requireKind = () => {
          if (!kind) throw new ReviewError(422, "Choose a logo type.");
          return kind;
        };
        if (url.pathname === "/api/select") {
          const asset = url.searchParams.get("asset");
          const edit = paletteEdit(url.searchParams);
          if (asset) await review.select(school, batch, requireKind(), { asset }, edit);
          else if (staged) await review.select(school, batch, requireKind(), { staged }, edit, url.searchParams.get("chatEdit") ?? undefined);
          else throw new ReviewError(422, "Choose a website image or preview your upload first.");
        } else if (url.pathname === "/api/stage") {
          const input = request.headers["content-type"]?.startsWith("text/plain")
            ? { url: (await body(request, 17 * 1024 * 1024)).toString().trim(), referer: url.searchParams.get("referer") ?? undefined }
            : { upload: await body(request, IMAGE_LIMIT) };
          const token = await review.stageImage(school, batch, input);
          return json(response, { staged: token, suggestion: review.stagedPalette(school, batch, token) });
        } else if (url.pathname === "/api/discard-staged") {
          review.discardStaged(school, batch, staged);
          return json(response, null);
        } else if (url.pathname === "/api/use-existing") await review.useExisting(school, batch, requireKind(), paletteEdit(url.searchParams));
        else if (url.pathname === "/api/retire-legacy") review.setRetiredLegacy(school, batch, !url.searchParams.has("restore"));
        else if (url.pathname === "/api/palette") await review.editPalette(school, batch, kind, paletteEdit(url.searchParams));
        else if (url.pathname === "/api/start-chat-edit") review.startChatEdit(school, batch, requireKind());
        else if (url.pathname === "/api/cancel-chat-edit") review.cancelChatEdit(school, batch, requireKind(), url.searchParams.get("chatEdit") ?? "");
        else if (url.pathname === "/api/finish-school") review.finishSchool(school, batch);
        else if (url.pathname === "/api/finish-later") review.finishLater(school, batch);
        else if (url.pathname === "/api/clear") review.clear(school, batch, requireKind());
        else if (url.pathname === "/api/publish") review.submit(batch);
        else if (url.pathname === "/api/publish-ready") review.submitReady();
        else if (url.pathname === "/api/retry") review.retry();
        else throw new ReviewError(404, "Page not found.");
        return json(response, review.summary());
      }
      throw new ReviewError(404, "Page not found.");
    } catch (error) {
      const status = error instanceof ReviewError ? error.status : 422;
      json(response, { error: message(error) }, status);
    }
  });
  return server;
}

async function main(): Promise<void> {
  const root = path.resolve(import.meta.dirname, "../../..");
  console.log("Reading schools from local D1…");
  const schools = await loadSchools();
  const review = new Review(schools, path.join(root, "data", "logos", "manual-review"));
  const server = createReviewServer(review);
  server.once("error", (error) => { console.error(message(error)); process.exitCode = 1; });
  server.listen(PORT, HOST, () => {
    review.start();
    console.log(`Logo review is ready at http://${HOST}:${PORT}`);
  });
  process.once("SIGINT", () => {
    server.close();
    void review.close().finally(() => process.exit(0));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(`Could not open logo review. ${message(error)}`);
    process.exitCode = 1;
  });
}
