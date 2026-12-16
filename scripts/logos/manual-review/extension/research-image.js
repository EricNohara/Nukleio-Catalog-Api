// Chrome executes this function in the isolated world of an assigned research page.
export function enableResearchImageGesture(owner) {
  if (globalThis.logoReviewImageGesture) {
    globalThis.logoReviewImageGesture.owner = owner;
    return;
  }

  const gesture = { owner };
  globalThis.logoReviewImageGesture = gesture;
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === chrome.runtime.id && message?.type === "disable-research-image") gesture.owner = null;
  });

  const previewImages = "img.sFlh5c.FyHeAf, img.iPVvYb, img.n3VNCb";
  let clickNumber = 0;

  function isThumbnail(value) {
    if (!value || value.startsWith("data:")) return true;
    const url = new URL(value, location.href);
    return /^encrypted-tbn\d*\.gstatic\.com$/i.test(url.hostname) ||
      (url.hostname === "www.google.com" && url.pathname === "/images" && url.searchParams.has("tbn"));
  }

  function originalUrl(value) {
    if (!/^https?:\/\//i.test(value ?? "") || value.length > 16_384 || !URL.canParse(value) || isThumbnail(value)) return null;
    return value;
  }

  function originalForTile(tile, image) {
    const link = image.closest('a[href*="imgurl="]') ?? tile?.querySelector('a[href*="imgurl="]');
    const linked = link && URL.canParse(link.href) ? new URL(link.href).searchParams.get("imgurl") : null;
    for (const value of [linked, image.dataset.iurl, image.dataset.original, tile?.dataset.iurl]) {
      const url = originalUrl(value);
      if (url) return url;
    }

    const id = tile?.dataset.docid;
    if (!id || !/^[\w-]{1,100}$/.test(id)) return null;
    // Google pairs the result ID with two arrays containing the thumbnail and original.
    const quoted = '"(?:[^"\\\\]|\\\\.)*"';
    const entry = new RegExp('"' + id + '"\\s*,\\s*\\[\\s*' + quoted +
      '\\s*,\\s*\\d+\\s*,\\s*\\d+\\s*\\]\\s*,\\s*\\[\\s*(' + quoted + ')\\s*,');
    for (const script of document.scripts) {
      if (script.src || !script.textContent.includes('"' + id + '"')) continue;
      const match = entry.exec(script.textContent);
      if (!match) continue;
      try {
        const url = originalUrl(JSON.parse(match[1]));
        if (url) return url;
      } catch { /* The result can still be opened in Google's preview. */ }
    }
    return null;
  }

  function visiblePreviewImages() {
    return [...document.querySelectorAll(previewImages)].filter((image) =>
      image.getClientRects().length && getComputedStyle(image).visibility === "visible");
  }

  async function originalFromPreview(image, tile, request) {
    const before = new Set(visiblePreviewImages().map((preview) => preview.currentSrc || preview.src));
    image.click();
    const deadline = performance.now() + 2500;
    while (request === clickNumber && performance.now() < deadline) {
      const sources = new Set();
      for (const preview of visiblePreviewImages()) {
        const id = preview.closest("[data-docid]")?.dataset.docid;
        if (id && id !== tile.dataset.docid) continue;
        const url = originalUrl(preview.currentSrc || preview.src);
        if (url && !before.has(url)) sources.add(url);
      }
      if (sources.size === 1) return sources.values().next().value;
      await new Promise((resolve) => setTimeout(resolve, 65));
    }
    return null;
  }

  window.addEventListener("click", async (event) => {
    if (!event.isTrusted) return;
    const request = ++clickNumber;
    if (!gesture.owner || !chrome.runtime?.id || event.defaultPrevented || event.button !== 0 ||
        !event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;

    const control = event.target instanceof Element ? event.target.closest("a, button, [role=button]") : null;
    const image = event.composedPath().find((element) => element instanceof HTMLImageElement) ?? (control &&
      document.elementsFromPoint(event.clientX, event.clientY)
        .find((element) => element instanceof HTMLImageElement && control.contains(element)));
    const source = image?.currentSrc || image?.src;
    if (!source || source.length > 17 * 1024 * 1024 || !/^(?:https?:\/\/|data:image\/)/i.test(source)) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    const currentOwner = gesture.owner;
    let selected = source;
    const googleSearch = location.hostname === "www.google.com" && location.pathname === "/search";
    if (googleSearch) {
      const tile = image.closest("[data-docid]") ?? control?.closest("[data-docid]");
      const original = originalForTile(tile, image);
      if (original) selected = original;
      else if (isThumbnail(source)) selected = tile ? await originalFromPreview(image, tile, request) : null;
    }
    if (request !== clickNumber) return;
    void chrome.runtime.sendMessage({ type: "research-image", owner: currentOwner, image: selected }).catch(() => {});
  }, true);
}
