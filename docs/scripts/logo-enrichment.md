# School logo enrichment

## Manual review app

From the repository root, run these commands with Node.js 22 or later. Install dependencies with `npm ci` if needed. Migration `0006_school_logo_fields_and_palette.sql` copies the typed R2 keys into `lettermark_logo`, `seal_logo`, and `symbol_logo` on each school, and adds its palette fields. Keep the legacy key and slot table during the backfill.

```powershell
npx wrangler d1 migrations apply nukleio-catalog --remote
npx wrangler d1 migrations apply nukleio-catalog --local
npm run logos:sync
npm run logos:review
```

Apply the remote migration once. Apply the local migration and run the sync on each computer. Open [School logo review](http://127.0.0.1:4174). A fresh checkout needs an imported local catalog before it has schools to review. The app uses Chromium, Edge, or Chrome for rendered graphics. Run `npx playwright-core install chromium` if you need to install one.

- Each batch has up to 20 schools. The current and next batches share 10 crawler slots. At most six can run fallback scans at once, leaving room for homepages. The app marks a gallery ready once eight previews are available, or once a smaller gallery is complete. Schools advance in the order shown in the sidebar.
- The new-school queue ranks colleges and high schools together by recorded enrollment, largest first. Schools with unknown enrollment follow the schools with known counts. The school header shows its enrollment, and existing drafts are kept when an older queue is first reordered.
- The app ranks image references from the homepage HTML and prepares up to 25 usable previews per school. It groups common size variants and tries the next candidate when an image fails. When the homepage has weak logo clues, the crawler can check one likely branding or about page and render the homepage for JavaScript and CSS graphics. New previews appear below existing tiles. Use the website, Google Images, or upload if the shortlist misses the logo.
- Select an image to preview it. **Theme** follows your system or can be set to Light or Dark. **Image background** chooses a backdrop based on transparency and contrast, with White and Charcoal overrides.
- The **Existing logos** batches come first. Press **1** for Lettermark, **2** for Seal, or **3** for Symbol logo. Press **Enter** to reuse the previous file in that type, or click its thumbnail for a full preview. Use **Retire legacy logo** to put a previously saved mark aside while keeping its R2 file. For a school that only needs colors, review its palette and press **Enter** to move on. The app switches to **New schools** after the backfill.
- Shift+click, paste, drop an image onto the reviewer, upload, or select a gallery image to preview it. **1**, **2**, and **3** change the type, and **Enter** saves to the highlighted type. Keep saving marks for the same school, or press **Enter** again for **Next school**. At the end of a reviewed batch, press **Enter** to publish. Leave unavailable types blank. Publishing writes those fields as `NULL`. **Next school** also records a school with zero logos. Use **Finish later** to keep a school open for follow-up, even after saving a mark.
- Auto colors prefer Lettermark, then Symbol logo, then Seal among similarly suitable palettes. A stronger color palette can take precedence over an earlier weak or neutral suggestion. Open any saved mark and choose **Use this palette** to pin its colors. Edit either hex field, or select a swatch and click a solid pixel in the preview with the eyedropper. Manual edits stay in place as you add images. **Reset to auto** restores automatic selection.
- Use **Finish later** when an image is being edited. Saved types and color choices stay in the draft across batches and app restarts. **Publish ready logos** publishes finished follow-ups independently.
- **Publish batch** opens the next batch immediately. The publisher uploads new WebP files at Sharp's default quality of 80, with a maximum of 1,200 pixels on the longest side. It writes the three logo fields and the approved palette to remote and local D1 by `source` and `source_id`. Check **Publish log** or use **Retry publishing** after a failure. Local drafts, earlier skips, and queued jobs live in `data/logos/manual-review/`.

### Browser-assisted research

1. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge. If the extension is already installed, click **Reload** on its card. For a first install, turn on **Developer mode**, choose **Load unpacked**, and select the repo folder `scripts/logos/manual-review/extension`.
2. Run `npm run logos:review` and open or refresh [School logo review](http://127.0.0.1:4174) in the same browser. The research controls appear once the extension connects.
3. As you move through schools, the extension reuses its Google Images tab for a general logo search and opens the recorded website when available. **Lettermark**, **Seal**, and **Mascot logo** update the same Google Images tab with a search including the school name, city, state, and requested logo type. Open **Research tools** for the website link, editable search, **Open research tabs**, and the auto-open setting.
4. Click **Split review** once to open compact windows with the review app on the left, the school website on the upper right, and Google Images on the lower right. Google Images fills the right side when there's no website. The windows update as you advance through schools and batches, including after a page refresh. Click **Restore layout** to bring the review and research tabs back together.
5. **Shift+click** an image in a research tab to open its confirmation preview in the review app, then press **Enter** to accept. On Google Images, Shift+click a thumbnail to send the original image. If the result data has no original URL, the extension tries Google's larger preview. If the original is unavailable, try the source page. Right-click **Send to Logo Review**, paste, and upload are also available.

The crawler retries plain HTTP once for a bare website address when its initial HTTPS connection fails. An explicit `403` goes to the regular manual research flow. The optional rendered pass extracts image URLs from the page while blocking automatic image downloads.

### Edit a logo in ChatGPT

1. Sign in to ChatGPT in the Chrome profile that runs the reviewer. In the ChatGPT sidebar, hover over **Projects**, click **+**, and create a private project named **Logo edits**.
2. Open the project’s **⋯ → Project settings** and paste these instructions into **Instructions**.

   > Edit the most recent image I attach. Follow the type in my message. “Symbol” means isolate the symbol or mascot. “Letterbox” or “lettermark” means isolate the lettering. “Seal” means isolate the seal. Return only the requested mark, centered on a transparent background. Preserve the original colors, outlines, proportions, and exact lettering. Tell me if any part had to be reconstructed.

3. Copy the project's normal URL from the address bar. In the reviewer's top bar, open **ChatGPT Project**, paste the URL, and click **Save**. The setting is saved in the Chrome profile across reviewer restarts. Reload the **School Logo Review** extension in `chrome://extensions` to enable the paste helper and split-window handoff. Refresh any already open ChatGPT tabs after reloading it.
4. In a logo preview, pick the type with **1**, **2**, or **3**, then press **C** or click **Edit in ChatGPT**. Press **Ctrl+V** in the ChatGPT composer to paste the image and its type together, then **Enter**. The reviewer keeps the current school open. Fill any other slots and use **Next school** when ready. Schools with pending edits stay available in the sidebar while the rest of the batch publishes.
5. In ChatGPT, click **Copy image**. Back in the reviewer, click **Paste result** for the matching school and slot, then **Enter** to accept the preview. If Chrome asks for clipboard access, allow it or press **Ctrl+V** after choosing **Paste result**. A completed follow-up can be published with **Publish ready logos** or with the next batch.

### Cloudflare setup

The app uses the D1 and R2 resources already in `wrangler.jsonc`. Browsing and collecting assets use local D1. Publishing requires a Wrangler session with write access to the remote D1 database and R2 bucket. Log in once and confirm the account if Wrangler is not already authenticated. [Wrangler login and account commands](https://developers.cloudflare.com/workers/wrangler/commands/general/)

```powershell
npx wrangler login
npx wrangler whoami
```

The manual app runs without an OpenAI key or a local model.

### Sync published logos after using another computer

From the repo root, run this before starting or restarting the review app:

```powershell
npm run logos:sync
```

The command copies published logo keys, reviewed status, approved palettes, and legacy decisions from remote D1, matching by `source` and `source_id`. Earlier legacy keys fill empty local values. For a preview, use `npm run logos:sync -- --dry-run`. Sync leaves drafts and deferred work in the local review-state folder.

## AI scraper

`scripts/logos/scrape-website-logos.ts` builds a broad inventory of image, SVG, CSS, and metadata assets from each school's official site. It records each asset's semantic DOM ancestry all the way to the document root, uses the selected AI provider to text-rank the inventory, converts the top ranked assets to compressed WebP previews, and asks a vision-language model to select one official institution or district logo—or decline them all.

The script has two modes:

- **Evaluation mode** is the default. It reads local D1 only and writes previews, a detailed manifest, a compact CSV, and a visual HTML review under `data/logos`. It never writes D1 or R2.
- **Apply mode** requires `--apply --yes`. It uploads only AI-approved candidates to remote R2 and writes the corresponding remote D1 `logo_key`. Candidates below the confidence threshold, model rejections, and model errors stay `NULL`.

## One-time local model setup

The default model is `qwen3-vl:4b`, selected for this computer's 6 GB RTX 4050 GPU. Ollama stores its models outside this repository at `C:\Users\<your-user>\.ollama\models` unless `OLLAMA_MODELS` is configured.

Install Ollama for Windows from [ollama.com](https://ollama.com/download/windows), then open a new PowerShell window and download the model:

```powershell
ollama pull qwen3-vl:4b
ollama list
```

Ollama normally starts as a local background service at `http://127.0.0.1:11434`. Verify the model is loaded after the first script run:

```powershell
ollama ps
```

The script requests a 30-minute keep-alive so repeated schools do not reload the model. The default AI queue concurrency is one; retain it for a 6 GB GPU.

## Optional OpenAI vision API mode

Ollama remains the default. To use the hosted OpenAI API instead, create a repository-root `.env` file from `.env.example` and add the key there. The scraper loads it automatically; a terminal environment variable still takes precedence. Do not put the key in a command-line argument or commit it to the repository:

```powershell
Copy-Item .env.example .env
```

OpenAI mode defaults to `gpt-6-luna` for both text ranking and visual verification. These requests use `reasoning.effort: "none"` to keep the output token budget available for the structured result. Use `--ai-model` to compare another model across both stages.

```powershell
npm run logos:scrape -- --ai-provider openai --limit 20 --seed logo-eval-001
```

OpenAI runs are evaluation-only and cannot be used with `--apply`. Their manifest, previews, review CSV/HTML, and retrieval audit are written under `data/logos/openai/<model>/`; standard Ollama runs continue using `data/logos/`. This keeps each tested OpenAI model separate from the local Ollama output without a combined comparison mode.

### Token-optimized OpenAI prompt experiment

Use `--ai-prompt-mode token-optimized` to compare a lower-token OpenAI prompt without changing the standard OpenAI run. The experiment uses a stable cached policy prefix, compact candidate metadata, an eight-candidate retrieval cap per text-ranking call, and smaller structured-output ceilings. It writes to `data/logos/openai/<model>/token-optimized/`, so it does not overwrite the standard run for the same model.

The console reports actual OpenAI input, output, and cached-input tokens separately for text retrieval and visual verification, both per school and in a run total. Compare quality in the two review pages before treating the experiment as a production replacement.

```powershell
# Standard baseline
npm run logos:scrape -- --ai-provider openai --limit 20 --seed logo-eval-004

# Isolated token-optimized comparison
npm run logos:scrape -- --ai-provider openai --ai-prompt-mode token-optimized --limit 20 --seed logo-eval-004

Invoke-Item .\data\logos\openai\gpt-6-luna\logo-review.html
Invoke-Item .\data\logos\openai\gpt-6-luna\token-optimized\logo-review.html
```

## Evaluation run

Use `--sample boston-st-louis` to evaluate a fixed set of 25 schools from [the sample file](../../scripts/logos/samples/boston-st-louis.json). The file supplies the URLs directly, so the sample can include schools outside the catalog. The command evaluates the full list by default. Named samples use their name as the seed unless you pass `--seed`.

```powershell
npm run logos:scrape -- --ai-provider openai --ai-prompt-mode token-optimized --sample boston-st-louis
$reviewDir = '.\data\logos\samples\boston-st-louis\openai\gpt-6-luna\token-optimized'
Invoke-Item "$reviewDir\logo-review.html"
Invoke-Item "$reviewDir\logo-retrieval-review.html"
```

To reevaluate the sample with the same model and prompt mode, first run the same command with `--reset-review --yes` appended. This clears the reports and previews for that named sample and model combination.

### Compare semantic and visual shortlists

For each school, the paired test collects one inventory of static and rendered assets. The semantic run ranks that inventory using DOM context and text signals. The visual run shortlists rendered candidates by on-page position and size. Both use the same visual model and prompt. Each produces a logo review and a retrieval audit, and `comparison.csv` records how many candidates were discovered and shown to the model, plus the model's choice for each school.

```powershell
npm run logos:scrape -- --ai-provider openai --ai-prompt-mode token-optimized --sample boston-st-louis --compare-shortlists
$reviewDir = '.\data\logos\samples\boston-st-louis\openai\gpt-6-luna\token-optimized\shortlists'
Invoke-Item "$reviewDir\semantic\logo-review.html"
Invoke-Item "$reviewDir\visual\logo-review.html"
Invoke-Item "$reviewDir\comparison.csv"
```

For a fresh paired test, first run that scraper command with `--reset-review --yes` appended. The comparison reset clears the `shortlists` folder for this sample and model.

Rendered discovery uses headless Chromium, Edge, or Chrome in a fresh browser context. It checks desktop and mobile viewports for visible branding, including backgrounds, masks, and pseudo-elements. With a normal run, it is used when strong homepage branding is missing or the first pass fails. Source files are used for logo candidates. Crops of styled elements can appear as review evidence.

From the repository root, reset prior local evaluation artifacts, evaluate a random balanced sample of 20 schools, and open the visual review:

```powershell
npm run logos:scrape -- --reset-review --yes
npm run logos:scrape -- --limit 20 --concurrency 8 --seed logo-eval-001
Invoke-Item .\data\logos\logo-review.html
Invoke-Item .\data\logos\logo-retrieval-review.html
```

The visual page shows the AI's one school-level choice and confidence once, then labels every candidate by its own AI classification (for example, `wordmark · eligible` or `photo · rejected`). It still shows every candidate so selections and declines can be assessed quickly. The detailed manifest retains the original candidate metadata, semantic ancestry, and page region for retrieval debugging.

`data/logos/logo-retrieval-review.html` and `data/logos/logo-retrieval-review.csv` are the first-stage text-ranking audit for Ollama runs. OpenAI runs use the corresponding paths under `data/logos/openai/<model>/`. They list every discovered DOM asset, its element metadata and semantic ancestry, its batch rank, and whether the text model handed it to visual evaluation. Use them to tell whether a missing logo was never discovered or was excluded by the text-ranking layer. They do not make a claim that an asset is a logo.

The scraper reserves visual review slots for branding in home links, headers, and footers, even when the text model omits the assets. It renders both same-document and external SVG symbols, and the audit records conversion failures. If the first pass finds no usable branding, the scraper tries up to five more ordinary candidates before evaluating favicons. The review keeps candidates from earlier passes.

The scraper handles structured attributes such as Finalsite's `data-image-sizes` as JSON asset descriptors rather than as `srcset`; the audit therefore links to the actual asset URL. Favicons and web-manifest icons are deferred during text ranking. In the fallback pass, the scraper groups recognizable size variants and prefers vectors or larger raster sources. A raster favicon needs both native dimensions to be at least 128 pixels for automatic approval. Smaller icons can still appear in the review. The model checks whether the icon is an institutional mark.

Responsive CDN renditions of the same versioned source image are collapsed before text ranking, downloading, and visual evaluation. Each HTML `<picture>` or `srcset` visual slot is also reduced to one representative candidate—preferring the largest declared source-set width—before it reaches the text model. Collapsed alternatives remain visible in the retrieval audit with status `collapsed_responsive_variant`.

Inline SVG discovery evaluates the SVG's title, accessible metadata, full semantic ancestry, and page-local `<use>` sprite references. High-signal header and navigation SVGs can be evaluated even without literal `logo` wording. SVGs excluded as likely UI/vendor assets remain visible in the retrieval audit with status `filtered_inline_svg` and an explanation. Video and audio assets are discarded during discovery and are also rejected by their response media type as a safeguard.

The review retains transparent WebP previews and displays them on a dark checkerboard so white marks are visible. The local vision model receives a separate dark-composited derivative capped at 320px on its long edge; this reduces visual-token work while keeping the stored/review logo asset transparent and at its original preview quality.

The default `compact` AI response returns only the institution-level choice, confidence, selected kind/eligibility, and a fixed short reason derived from a small model-returned reason code. It does not generate classifications for rejected candidates, keeping VLM output bounded. Use `--ai-response-detail diagnostic` only when investigating a troublesome batch; it restores the full per-candidate classifications.

`--seed` makes the random, category-balanced sample reproducible. If it is omitted, the script prints a generated seed; reuse that value with `--seed <value>` to recreate the same sample against the same local D1 state.

Useful evaluation options:

```powershell
# Run deterministic ranking only, without calling Ollama.
npm run logos:scrape -- --limit 20 --no-ai

# Be more conservative or test a different installed Ollama vision model.
npm run logos:scrape -- --limit 50 --ai-threshold 0.85
npm run logos:scrape -- --limit 20 --ai-model qwen3-vl:2b-instruct

# Restore full per-candidate VLM diagnostics for a troubleshooting run.
npm run logos:scrape -- --limit 20 --ai-response-detail diagnostic

# Reproduce a prior sample.
npm run logos:scrape -- --limit 20 --seed logo-eval-001

# Recreate review files from the retained local manifest.
npm run logos:scrape -- --render-review
```

`data/logos/logo-manifest.csv` retains the run seed, technical candidate details, and the AI model, choice, confidence, response, duration, and status. `data/logos/logo-review.csv` is intentionally compact. Neither directory nor any model file should be committed.

## Apply run

Only run this after reviewing a representative evaluation batch. This command processes the selected schools, uploads AI-approved WebPs to `nukleio-catalog-assets`, and updates remote D1 entries only when `logo_key` is still empty:

```powershell
npm run logos:scrape -- --limit 6000 --concurrency 24 --apply --yes
```

The remote object key is deterministic:

```text
education/colleges/<institution-id>.webp
education/high-schools/<institution-id>.webp
```

Apply mode is intentionally explicit. It requires active Cloudflare authentication, always requires `--yes`, and refuses to run with `--no-ai`. It does not generate the visual candidate review; use evaluation mode for visual checking. It does retain the local text-retrieval audit for troubleshooting.

## Swapping the AI implementation

The scraper depends on the `LogoSelector` interface in `scripts/logos/logo-selector.ts`, not directly on a single AI runtime. `OllamaLogoSelector` and `OpenAILogoSelector` first perform text-only inventory ranking and then send the short-listed previews in one schema-constrained visual request. The hosted selector uses OpenAI's Responses API with structured JSON output; the API key is read only from `OPENAI_API_KEY`.
