# Logo enrichment with local AI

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

OpenAI mode uses the exact same two-stage retrieval and visual-verification prompts, candidate metadata, confidence threshold, and 320px model-only WebP previews as Ollama. It defaults to the low-cost `gpt-5.4-nano` model. Override the model when comparing quality:

```powershell
npm run logos:scrape -- --ai-provider openai --limit 20 --seed logo-eval-001
npm run logos:scrape -- --ai-provider openai --ai-model gpt-5.4-mini --limit 20 --seed logo-eval-001
```

OpenAI runs are evaluation-only and cannot be used with `--apply`. Their manifest, previews, review CSV/HTML, and retrieval audit are written under `data/logos/openai/<model>/`; standard Ollama runs continue using `data/logos/`. This keeps each tested OpenAI model separate from the local Ollama output without a combined comparison mode.

### Token-optimized OpenAI prompt experiment

Use `--ai-prompt-mode token-optimized` to compare a lower-token OpenAI prompt without changing the standard OpenAI run. The experiment uses a stable cached policy prefix, compact candidate metadata, an eight-candidate retrieval cap per text-ranking call, and smaller structured-output ceilings. It writes to `data/logos/openai/<model>/token-optimized/`, so it does not overwrite the standard run for the same model.

The console reports actual OpenAI input, output, and cached-input tokens separately for text retrieval and visual verification, both per school and in a run total. Compare quality in the two review pages before treating the experiment as a production replacement.

```powershell
# Standard baseline
npm run logos:scrape -- --ai-provider openai --ai-model gpt-5.4-mini --limit 20 --seed logo-eval-004

# Isolated token-optimized comparison
npm run logos:scrape -- --ai-provider openai --ai-model gpt-5.4-mini --ai-prompt-mode token-optimized --limit 20 --seed logo-eval-004

Invoke-Item .\data\logos\openai\gpt-5.4-mini\logo-review.html
Invoke-Item .\data\logos\openai\gpt-5.4-mini\token-optimized\logo-review.html
```

## Evaluation run

From the repository root, reset prior local evaluation artifacts, evaluate a random balanced sample of 20 schools, and open the visual review:

```powershell
npm run logos:scrape -- --reset-review --yes
npm run logos:scrape -- --limit 20 --concurrency 8 --seed logo-eval-001
Invoke-Item .\data\logos\logo-review.html
Invoke-Item .\data\logos\logo-retrieval-review.html
```

The visual page shows the AI's one school-level choice and confidence once, then labels every candidate by its own AI classification (for example, `wordmark · eligible` or `photo · rejected`). It still shows every candidate so selections and declines can be assessed quickly. The detailed manifest retains the original candidate metadata, semantic ancestry, and page region for retrieval debugging.

`data/logos/logo-retrieval-review.html` and `data/logos/logo-retrieval-review.csv` are the first-stage text-ranking audit for Ollama runs. OpenAI runs use the corresponding paths under `data/logos/openai/<model>/`. They list every discovered DOM asset, its element metadata and semantic ancestry, its batch rank, and whether the text model handed it to visual evaluation. Use them to tell whether a missing logo was never discovered or was excluded by the text-ranking layer. They do not make a claim that an asset is a logo.

The scraper handles structured attributes such as Finalsite's `data-image-sizes` as JSON asset descriptors rather than as `srcset`; the audit therefore links to the actual asset URL. Favicons and web-manifest icons are shown as `deferred_favicon` and do not compete with ordinary assets in text ranking. They are used only as a dedicated second visual pass when normal page assets do not produce an approved selection. A favicon must still be judged as a distinctive institutional monogram, seal, crest, or branding mark; generic browser, vendor, and UI icons remain ineligible.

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
