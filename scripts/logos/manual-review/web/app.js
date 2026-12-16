const byId = (id) => document.getElementById(id);
const $ = Object.fromEntries([...document.querySelectorAll("[id]")].map((node) => [node.id, node]));
const shownAssets = new Set();
const logoTypes = { lettermark: "Lettermark", seal: "Seal", symbol: "Symbol logo" };
const chatLogoTypes = { lettermark: "letterbox", seal: "seal", symbol: "symbol" };
const logoKinds = Object.keys(logoTypes);
const targetedSearches = [...document.querySelectorAll("[data-logo-search]")];
const slotControls = new Map();
const colors = ["primary", "secondary"];
const picker = document.createElement("canvas");
picker.width = picker.height = 1;
const pickerPixels = picker.getContext("2d", { willReadFrequently: true });
let pickingColor;
let activeKind = logoKinds[0];
const researchPreference = "logo-review:auto-research";
const chatProjectPreference = "logo-review:chat-project";
const sample = document.createElement("canvas");
const pixels = sample.getContext("2d", { willReadFrequently: true });
const linear = Array.from({ length: 256 }, (_, channel) => {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
});
const charcoal = luminance(34, 40, 38);
const logTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
let state;
let schoolId;
let schoolData;
let busy = false;
let refreshing = false;
let mutationVersion = 0;
let queueSignature = "";
let publishLogSignature = "";
let failureSignature = "";
let previewSelection;
let extensionConnected = false;
let splitLayout = false;
let changingLayout = false;
let autoResearch = true;
let researchSchool;
let receivingResearch = false;
let chatProject = "https://chatgpt.com/";
let chatWindowSupported = false;
let chatTypeSupported = false;
let chatPaste;

const fieldLabels = {
  id: "Record ID", source: "Source", source_id: "Source ID", name: "School", normalized_name: "Normalized name",
  category: "Type", city: "City", state: "State", country: "Country", website: "Recorded website", logo_key: "Logo",
  source_year: "Source year", is_active: "Active", created_at: "Created", imported_at: "Imported", updated_at: "Updated",
  street_address: "Street address", postal_code: "Postal code", address_type: "Address type", latitude: "Latitude",
  longitude: "Longitude", enrollment_count: "Enrollment",
};

function apiPath(action, params = {}) {
  return `/api/${action}?${new URLSearchParams(params)}`;
}

async function api(action, params, options) {
  const response = await fetch(apiPath(action, params), options);
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || "The request could not be completed.");
  return value;
}

function postOptions(body) {
  const headers = { "X-Logo-Review": "1" };
  if (typeof body === "string") headers["Content-Type"] = "text/plain;charset=UTF-8";
  return { method: "POST", headers, body };
}

function element(name, className, text) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function appearance(key, controls) {
  const storageKey = `logo-review:${key}`;
  let saved;
  try { saved = localStorage.getItem(storageKey); } catch { /* Storage can be disabled. */ }
  const apply = (value) => {
    document.documentElement.dataset[key] = value;
    for (const control of controls) control.value = value;
  };
  const first = controls[0];
  apply([...first.options].some((option) => option.value === saved) ? saved : first.value);
  for (const control of controls) control.addEventListener("change", () => {
    apply(control.value);
    try { localStorage.setItem(storageKey, control.value); } catch { /* Settings still apply to this page. */ }
  });
}

function luminance(red, green, blue) {
  return 0.2126 * linear[red] + 0.7152 * linear[green] + 0.0722 * linear[blue];
}

function chooseBackground(image, surface) {
  if (!pixels || !image.naturalWidth || !image.naturalHeight) return;
  const scale = Math.min(1, 64 / Math.max(image.naturalWidth, image.naturalHeight));
  sample.width = Math.max(1, Math.round(image.naturalWidth * scale));
  sample.height = Math.max(1, Math.round(image.naturalHeight * scale));
  pixels.drawImage(image, 0, 0, sample.width, sample.height);
  const { data } = pixels.getImageData(0, 0, sample.width, sample.height);
  let transparency = 0;
  let whiteScore = 0;
  let charcoalScore = 0;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] / 255;
    transparency += 1 - alpha;
    if (alpha === 0) continue;
    const foreground = luminance(data[i], data[i + 1], data[i + 2]);
    const onWhite = foreground * alpha + 1 - alpha;
    const onCharcoal = foreground * alpha + charcoal * (1 - alpha);
    const contrast = (Math.max(charcoal, onCharcoal) + 0.05) / (Math.min(charcoal, onCharcoal) + 0.05);
    whiteScore += alpha * Math.min(7, 1.05 / (onWhite + 0.05));
    charcoalScore += alpha * Math.min(7, contrast);
  }
  // Changing the backdrop only helps when some of the image is transparent.
  surface.dataset.autoBackground = transparency > sample.width * sample.height * 0.02 && charcoalScore > whiteScore ? "dark" : "light";
}

function locationOf(school) {
  return [school.city, school.state].filter(Boolean).join(", ");
}

function website(value) {
  if (!value) return null;
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(value) ? value : `https://${value.trim()}`);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function error(message) {
  $.error.hidden = !message;
  $.error.textContent = message || "";
}

function syncControls() {
  const rows = state?.batch?.schools ?? [];
  const complete = rows.length > 0 && rows.every((school) => school.decision);
  $.publish.disabled = busy || !complete;
  for (const id of ["inspect-existing", "use-existing", "retire-existing", "restore-existing", "finish-later",
    "publish-ready", "upload-button", "clear", "retry", "choose-preview", "edit-in-chat", "reset-palette"]) byId(id).disabled = busy;
  for (const { pick, inspect, preview } of slotControls.values()) {
    pick.disabled = inspect.disabled = preview.disabled = busy;
  }
  $["next-school"].disabled = busy || !schoolData || (!schoolData.editing && (!schoolData.palette.ready || Boolean(schoolData.existing)));
  $["open-research"].disabled = busy || changingLayout;
  $["split-review"].disabled = busy || changingLayout || (!splitLayout && !schoolData);
  $["auto-research"].disabled = splitLayout || changingLayout;
  $.workspace.setAttribute("aria-busy", String(busy));
}

function renderPublishing() {
  const current = state.currentPublish;
  const log = state.publishLog ?? [];
  const queued = Math.max(0, state.publishing - Number(Boolean(current)));
  const counts = [current && "1 publishing", queued && `${queued} queued`,
    state.published && `${state.published} published`, state.failures.length && `${state.failures.length} failed`].filter(Boolean);
  const status = counts.join(" · ") || "No uploads queued";
  if ($["publish-status"].textContent !== status) $["publish-status"].textContent = status;
  const step = current ? `${current.step} · ${current.name}` : "";
  if ($["publish-current"].textContent !== step) $["publish-current"].textContent = step;
  $["publish-current"].hidden = !current;
  const progress = state.publishProgress;
  $["publish-meter"].hidden = !progress;
  if (progress) {
    const { total, processed, failed } = progress;
    let result = `Publishing · ${processed} / ${total} processed`;
    if (processed === total) result = failed ? `Publishing finished · ${total - failed} published` : `Published ${total} / ${total}`;
    if (failed) result += ` · ${failed} failed`;
    $["publish-progress"].max = total;
    $["publish-progress"].value = processed;
    if ($["publish-meter-text"].textContent !== result) $["publish-meter-text"].textContent = result;
  }
  $["publishing-activity"].hidden = !counts.length && !log.length;
  $["publish-activity-details"].hidden = !log.length;
  const logSignature = JSON.stringify(log);
  if (logSignature !== publishLogSignature) {
    publishLogSignature = logSignature;
    $["publish-log"].replaceChildren(...log.map(({ time, text, failed }) => {
      const entry = element("li", failed ? "publish-failed" : "");
      const stamp = element("time", "", logTime.format(new Date(time)));
      stamp.dateTime = time;
      entry.append(stamp, element("span", "", text));
      return entry;
    }));
  }
  const failureNote = `${state.failures.length} need${state.failures.length === 1 ? "s" : ""} a publish retry`;
  $["failure-count"].textContent = failureNote;
  $.failures.hidden = !state.failures.length;
  const signature = JSON.stringify(state.failures);
  if (signature !== failureSignature) {
    failureSignature = signature;
    $["failure-list"].replaceChildren(...state.failures.map(({ name, error }) => element("li", "", `${name} · ${error}`)));
  }
}

function renderState() {
  const rows = state.batch?.schools ?? [];
  const followUps = state.followUps ?? [];
  const waiting = followUps.filter((school) => school.decision === "deferred" && !school.editing);
  const ready = followUps.filter((school) => school.decision !== "deferred");
  const pendingEdits = state.pendingEdits ?? [];
  const done = rows.filter((school) => school.decision).length;
  $["queue-title"].textContent = state.batch?.existing ? "Existing logos" : "New schools";
  $.progress.max = Math.max(rows.length, 1);
  $.progress.value = done;
  $["progress-text"].textContent = `${done} / ${rows.length} reviewed`;
  const next = state.next;
  $["next-status"].textContent = next ? [
    `Next batch · ${next.ready} of ${next.total} ready to review`,
    next.scanning && `${next.scanning} still scanning`,
    next.manual && `${next.manual} ${next.manual === 1 ? "needs" : "need"} manual research`,
  ].filter(Boolean).join(" · ") : "No further batch queued";
  $["waiting-section"].hidden = waiting.length === 0;
  $["ready-section"].hidden = ready.length === 0;
  $["publish-ready"].hidden = !ready.some((school) => !school.inBatch);
  renderPublishing();
  const signature = JSON.stringify([schoolId, rows, followUps, pendingEdits]);
  if (signature !== queueSignature) {
    queueSignature = signature;
    renderQueue($.queue, rows);
    renderQueue($["waiting-queue"], waiting, true);
    renderQueue($["ready-queue"], ready, true);
    renderChatEdits(pendingEdits);
  }
  syncControls();
}

function renderChatEdits(edits) {
  $["chat-edits-section"].hidden = !edits.length;
  $["chat-edits"].replaceChildren(...edits.map((edit) => {
    const row = element("div", "chat-edit");
    const school = element("button", "chat-edit-school", edit.name);
    school.addEventListener("click", () => { if (!busy) void openSchool(edit.school, true); });
    const paste = element("button", "", "Paste result");
    paste.setAttribute("aria-label", `Paste result for ${edit.name} · ${logoTypes[edit.kind]}`);
    paste.addEventListener("click", () => void pasteChatResult(edit));
    const cancel = element("button", "secondary", "Cancel edit");
    cancel.addEventListener("click", () => {
      if (chatPaste?.id === edit.id) chatPaste = undefined;
      void mutate("cancel-chat-edit", { school: edit.school, kind: edit.kind, chatEdit: edit.id });
    });
    row.append(school, element("small", "muted", logoTypes[edit.kind]), paste, cancel);
    return row;
  }));
}

function renderQueue(container, rows, followUp = false) {
  const statuses = { logo: "Selected", "no-logo": "No logo", deferred: "Waiting for image" };
  container.replaceChildren(...rows.map((school) => {
    const button = element("button", "queue-entry");
    button.setAttribute("aria-current", String(school.id === schoolId));
    const mark = element("span", "queue-mark");
    mark.dataset.state = school.decision ?? (school.reviewable ? "ready" : school.status);
    mark.setAttribute("aria-hidden", "true");
    const label = element("span");
    const name = element("span", "queue-name", school.name);
    const status = followUp ? (school.inBatch ? "In current batch" : "") : statuses[school.decision];
    const place = element("span", "queue-place", [locationOf(school), status].filter(Boolean).join(" · "));
    label.append(name, place);
    button.append(mark, label);
    button.addEventListener("click", () => { if (!busy) void openSchool(school.id, true); });
    return button;
  }));
}

function inBatch(id) {
  return state.batch?.schools.some((school) => school.id === id) ?? false;
}

function inReview(id) {
  return inBatch(id) || state.followUps?.some((school) => school.id === id);
}

function nextSchool(after) {
  const rows = state.batch?.schools ?? [];
  const index = rows.findIndex((row) => row.id === after);
  return (rows.slice(index + 1).find((row) => !row.decision) ??
    rows.slice(0, Math.max(0, index)).find((row) => !row.decision))?.id;
}

function logoQuery(school, term) {
  return [school.name, school.city, school.state, term].map((part) => part?.trim()).filter(Boolean).join(" ");
}

function sendResearchMessage(message) {
  window.postMessage({ ...message, source: "logo-review-app" }, location.origin);
}

function researchRequest(type, query = $.search.value.trim()) {
  if (!schoolData || !query) return;
  researchSchool = schoolId;
  return { type, school: schoolId, query, website: $.website.hidden ? null : $.website.href };
}

function openResearch() {
  if (!extensionConnected || busy || changingLayout) return;
  const request = researchRequest("open-research");
  if (request) sendResearchMessage(request);
}

function maybeOpenResearch() {
  if (receivingResearch || researchSchool === schoolId || (!splitLayout && !autoResearch) || $["preview-dialog"].open) return;
  openResearch();
}

function changeLayout() {
  const request = splitLayout ? { type: "stop-split" } : researchRequest("start-split");
  if (!request) return;
  changingLayout = true;
  error("");
  syncControls();
  sendResearchMessage(request);
}

async function receiveResearchImage({ school, image, page, linked }) {
  if (!state || busy || receivingResearch || $["preview-dialog"].open) {
    error("Finish the current image preview before sending another logo.");
    return;
  }
  if (!inReview(school) || (!linked && schoolId !== school)) {
    error("Open the research tabs for the school you want to send this image to, then try again.");
    return;
  }
  receivingResearch = true;
  try {
    if (schoolId !== school) await openSchool(school, true);
    if (schoolId === school && schoolData) {
      researchSchool = school;
      await previewUpload(image, typeof page === "string" ? website(page) : null);
    }
  } finally {
    receivingResearch = false;
  }
}

function createLogoControls() {
  for (const [index, kind] of logoKinds.entries()) {
    const label = logoTypes[kind];
    const card = element("div", "logo-slot");
    const pick = element("button", "slot-pick");
    pick.setAttribute("aria-keyshortcuts", String(index + 1));
    const name = element("span", "slot-label");
    const title = element("strong", "", `${index + 1} ${label}`);
    const status = element("small");
    name.append(title, status);
    const image = element("img", "image-matte");
    image.alt = "";
    image.hidden = true;
    image.addEventListener("load", () => chooseBackground(image, image));
    pick.append(image, name);
    pick.addEventListener("click", () => activateSlot(kind));
    const inspect = element("button", "slot-preview", "◎");
    inspect.setAttribute("aria-label", `Preview ${label.toLowerCase()} and its colors`);
    inspect.title = `Preview ${label.toLowerCase()} and its colors`;
    inspect.addEventListener("click", () => showSavedLogo(kind));
    card.append(pick, inspect);
    $["logo-slots"].append(card);
    const preview = element("button", "", `${index + 1} ${label}`);
    preview.addEventListener("click", () => activateSlot(kind));
    $["preview-slots"].append(preview);
    slotControls.set(kind, { pick, inspect, image, status, preview });
  }
}

function setThumbnail(image, url) {
  image.hidden = !url;
  if (!url || image.getAttribute("src") === url) return;
  delete image.dataset.autoBackground;
  image.src = url;
}

function renderLogoControls(data) {
  for (const slot of data.slots) {
    const { pick, inspect, image, status } = slotControls.get(slot.kind);
    pick.setAttribute("aria-pressed", String(slot.kind === activeKind));
    const text = slot.status === "saved" ? "Saved" : "Optional";
    if (status.textContent !== text) status.textContent = text;
    setThumbnail(image, slot.url);
    inspect.hidden = slot.status !== "saved";
  }
  $["existing-logo"].hidden = !data.existing;
  setThumbnail($["existing-image"], data.existing?.url);
  $["retired-logo"].hidden = !data.retiredLegacy;
  const oldColors = [data.existing?.suggestion?.primary, data.existing?.suggestion?.secondary].filter(Boolean);
  $["legacy-suggestion"].textContent = oldColors.join(" · ");
  $["use-existing-label"].textContent = `Use as ${logoTypes[activeKind]}`;
  const hasSaved = data.slots.some((slot) => slot.status === "saved");
  $["next-school"].title = data.editing ? "Keep the ChatGPT edit pending and move on" : data.existing ? "Assign or retire the previously saved logo first" :
    "Finish this school and leave unused logo types blank";
  $["school-palette"].hidden = !hasSaved;
  const { value, ready } = data.palette;
  $["palette-description"].textContent = !ready ? "Preparing suggestions…" : value.mode === "manual" ? `Manually edited${value.source ? ` · ${logoTypes[value.source]}` : ""}` :
    value.source ? `${value.mode === "auto" ? "Auto · " : "Selected · "}${logoTypes[value.source]}` : "No colors suggested";
  for (const color of colors) {
    setSwatch($[`school-${color}-swatch`], value[color]);
    $[`school-${color}`].textContent = value[color] ?? "None";
  }
  $["reset-palette"].hidden = value.mode === "auto";
}

function renderPreviewChoices() {
  for (const [kind, { preview }] of slotControls) preview.setAttribute("aria-pressed", String(kind === previewSelection.kind));
  $["preview-slots"].hidden = Boolean(previewSelection.saved || previewSelection.chatEdit);
  $["edit-in-chat"].hidden = Boolean(previewSelection.chatEdit);
  $.clear.hidden = !previewSelection.clearable;
  $["choose-preview"].textContent = previewSelection.saved ? (previewSelection.edit ? "Save colors" : "Done") :
    `Save ${logoTypes[previewSelection.kind].toLowerCase()}`;
  renderProposedPalette();
}

function activateSlot(kind) {
  if (busy) return;
  if ($["preview-dialog"].open && previewSelection) {
    if (previewSelection.saved || previewSelection.chatEdit) return;
    previewSelection.kind = kind;
    renderPreviewChoices();
    $["choose-preview"].focus();
  } else if (schoolData) {
    activeKind = kind;
    renderLogoControls(schoolData);
  }
}

function setSwatch(swatch, hex) {
  swatch.toggleAttribute("data-empty", !hex);
  if (hex) swatch.style.setProperty("--swatch-color", hex);
  else swatch.style.removeProperty("--swatch-color");
}

function normalizeHex(text) {
  const value = text.trim().toLowerCase().replace(/^#/, "");
  if (!value) return "";
  return /^[0-9a-f]{6}$/.test(value) ? `#${value}` : null;
}

function renderImagePalette() {
  const selection = previewSelection;
  const { suggestion, edit } = selection;
  const value = edit?.mode === "manual" ? edit : suggestion;
  for (const color of colors) {
    $[`${color}-hex`].value = value?.[color] ?? "";
    setSwatch($[`pick-${color}`], normalizeHex(value?.[color] ?? ""));
  }
  $["use-palette"].disabled = !suggestion?.primary;
  $["use-palette"].setAttribute("aria-pressed", String(edit?.mode === "source"));
  $["image-palette-state"].textContent = edit?.mode === "manual" ? "Edited" : edit?.mode === "source" ? "Selected for the school" :
    !suggestion ? "Preparing colors…" : suggestion.primary ? "Suggested" : "No colors suggested";
  renderProposedPalette();
}

function renderProposedPalette() {
  if (!schoolData || !previewSelection) return;
  const { suggestion, saved, kind, edit } = previewSelection;
  const current = schoolData.palette.value;
  let projected = current;
  if (edit) {
    projected = { ...(edit.mode === "manual" ? edit : suggestion), mode: edit.mode, source: kind };
  } else if (!saved && current.mode === "auto") {
    const candidates = new Map(schoolData.slots.filter((slot) => slot.status === "saved").map((slot) => [slot.kind, slot.suggestion]));
    candidates.set(kind, suggestion);
    if ([...candidates.values()].some((candidate) => candidate === undefined)) {
      $["preview-school-palette"].textContent = "School palette · Preparing suggestions…";
      return;
    }
    let source = null;
    for (const type of schoolData.palettePriority) {
      if ((candidates.get(type)?.quality ?? 0) > (candidates.get(source)?.quality ?? 0)) source = type;
    }
    projected = { ...candidates.get(source), source, mode: "auto" };
  }
  const values = colors.map((color) => normalizeHex(projected[color] ?? "") || "None").join(" / ");
  const label = projected.mode === "manual" ? "Edited" : projected.source ? logoTypes[projected.source] : "No colors";
  $["preview-school-palette"].textContent = `School palette · ${label} · ${values}`;
}

async function showSavedLogo(kind) {
  if (!schoolData || busy || $["preview-dialog"].open) return;
  const legacy = kind === "existing";
  const logo = legacy ? schoolData.existing : schoolData.slots.find((slot) => slot.kind === kind);
  if (!logo?.url) return;
  const selection = { school: schoolId, kind: legacy ? activeKind : kind, existing: legacy, saved: !legacy,
    suggestion: logo.suggestion, clearable: logo.editable };
  openImagePreview(selection, { image: logo.url, description: legacy ? "Previously saved logo" : logoTypes[kind], confirm: true });
  if (!selection.suggestion) await loadImagePalette(selection, { school: schoolId, kind });
}

function renderSchool(data, changed) {
  const { school } = data;
  $.placeholder.hidden = true;
  $["school-panel"].hidden = false;
  $["finish-later"].hidden = data.deferred;
  if (changed) {
    $["school-name"].textContent = school.name;
    $.category.textContent = school.category === "college" ? "College" : "High school";
    const enrollment = typeof school.enrollment_count === "number" ? `${school.enrollment_count.toLocaleString()} enrolled` : "";
    $.location.textContent = [locationOf(school), enrollment].filter(Boolean).join(" · ");
    $.search.value = logoQuery(school, "logo");
    for (const link of targetedSearches) {
      const q = logoQuery(school, link.dataset.logoSearch);
      link.href = `https://www.google.com/search?${new URLSearchParams({ tbm: "isch", q })}`;
    }
    $["copy-status"].textContent = "";
    $.copy.textContent = "Copy";
    $["record-details"].open = false;
    $["school-details"].replaceChildren(...Object.entries(school).filter(([key, value]) => key !== "logo_url" && !key.endsWith("_logo_url") && value !== null && value !== "")
      .flatMap(([key, value]) => [element("dt", "", fieldLabels[key] ?? key.replaceAll("_", " ")),
        element("dd", "", key === "is_active" ? (value ? "Yes" : "No") : String(value))]));
  }
  const link = website(data.website ?? school.website);
  $.website.hidden = !link;
  if (link) {
    $.website.href = link.href;
    $.website.textContent = "School website ↗";
    $.website.title = link.hostname;
  }
  renderLogoControls(data);
  const collecting = data.status === "crawling" || data.status === "waiting";
  const found = data.assets.length.toLocaleString();
  const status = collecting ? [
    data.reviewable ? "Ready to review · preparing more previews" : "Preparing website previews…",
    data.assets.length && `${found} ready`,
  ].filter(Boolean).join(" · ") : data.needsResearch || !data.assets.length ? "No website previews available." :
    `${found} images from ${data.pages} ${data.pages === 1 ? "page" : "pages"}.`;
  if ($["asset-status"].textContent !== status) $["asset-status"].textContent = status;
  const notes = data.notes.join(" ");
  if ($["asset-notes"].textContent !== notes) $["asset-notes"].textContent = notes;
  $["asset-notes-section"].hidden = !notes;
  if (changed) $["asset-notes-section"].open = false;
  appendAssets(data.assets);
  maybeOpenResearch();
}

function appendAssets(assets) {
  const cards = document.createDocumentFragment();
  for (const asset of assets) {
    if (shownAssets.has(asset.id)) continue;
    shownAssets.add(asset.id);
    cards.append(assetCard(asset, schoolId));
  }
  $["asset-grid"].append(cards);
}

function assetCard(asset, school) {
  const label = asset.metadata || asset.source;
  const card = element("article", "asset-card");
  card.dataset.id = asset.id;
  const pick = element("button", "asset-pick image-matte");
  pick.title = label;
  pick.setAttribute("aria-label", `Use image: ${label}`);
  const image = element("img");
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.addEventListener("load", () => chooseBackground(image, pick));
  image.addEventListener("error", () => {
    pick.replaceChildren(element("span", "", "Preview unavailable"));
    pick.disabled = true;
  });
  image.src = apiPath("preview", { school, asset: asset.id });
  pick.append(image);
  pick.addEventListener("click", () => {
    if (busy || $["preview-dialog"].open) return;
    const selection = { school, asset: asset.id, kind: activeKind };
    openImagePreview(selection, { image: apiPath("preview", { school, asset: asset.id, full: "1" }), description: label,
      source: website(asset.url ?? asset.page), background: pick.dataset.autoBackground });
    void loadImagePalette(selection, { school, asset: asset.id });
  });
  card.append(pick);
  return card;
}

function preparePreview({ image, description, source, background = "light", confirm = false }) {
  $["preview-title"].textContent = confirm ? "Confirm logo" : "Image preview";
  $["close-preview"].textContent = confirm ? "Cancel" : "Close";
  $["dialog-image"].classList.toggle("confirmation-preview", confirm);
  $["dialog-image"].dataset.autoBackground = background;
  $["large-image"].src = image;
  $["large-metadata"].textContent = description;
  $["chat-preview-status"].hidden = true;
  $.original.hidden = !source;
  if (source) $.original.href = source.href;
  renderPreviewChoices();
  renderImagePalette();
  setPicker();
}

function openImagePreview(selection, presentation) {
  previewSelection = selection;
  preparePreview(presentation);
  $["preview-dialog"].showModal();
  $["choose-preview"].focus();
}

async function loadImagePalette(selection, params) {
  try {
    selection.suggestion = await api("image-palette", params);
  } catch {
    selection.suggestion = { primary: null, secondary: null };
  }
  if (previewSelection === selection && selection.edit?.mode !== "manual") renderImagePalette();
}

function setPicker(color) {
  pickingColor = color;
  $["dialog-image"].toggleAttribute("data-picking", Boolean(color));
  for (const field of colors) $[`pick-${field}`].setAttribute("aria-pressed", String(field === color));
  $["picker-status"].textContent = color ? `Click a pixel in the logo for the ${color} color. Esc cancels.` :
    "Click a swatch to pick a pixel from the logo.";
}

function sampleColor(event) {
  if (!pickingColor || !previewSelection || !pickerPixels) return;
  const image = $["large-image"];
  if (!image.naturalWidth || !image.naturalHeight) return;
  const rect = image.getBoundingClientRect();
  const scale = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight);
  const x = Math.floor((event.clientX - rect.left - (rect.width - image.naturalWidth * scale) / 2) / scale);
  const y = Math.floor((event.clientY - rect.top - (rect.height - image.naturalHeight * scale) / 2) / scale);
  if (x < 0 || y < 0 || x >= image.naturalWidth || y >= image.naturalHeight) {
    $["picker-status"].textContent = "Pick a pixel inside the logo.";
    return;
  }
  pickerPixels.clearRect(0, 0, 1, 1);
  pickerPixels.drawImage(image, x, y, 1, 1, 0, 0, 1, 1);
  const [r, g, b, a] = pickerPixels.getImageData(0, 0, 1, 1).data;
  if (a < 144) {
    $["picker-status"].textContent = "That pixel is transparent. Pick a solid pixel in the logo.";
    return;
  }
  $[`${pickingColor}-hex`].value = `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  readColorEdits();
  setPicker();
  $["choose-preview"].focus();
}

function readColorEdits() {
  if (!previewSelection) return;
  const edit = { mode: "manual" };
  for (const color of colors) {
    edit[color] = $[`${color}-hex`].value;
    setSwatch($[`pick-${color}`], normalizeHex(edit[color]));
  }
  previewSelection.edit = edit;
  $["use-palette"].setAttribute("aria-pressed", "false");
  $["image-palette-state"].textContent = "Edited";
  renderPreviewChoices();
}

function discardPreview(selection) {
  if (selection?.staged) {
    const { school, batch, staged } = selection;
    void api("discard-staged", { school, batch, staged }, postOptions()).catch(() => {});
  }
}

async function previewUpload(body, source, chatResult) {
  if (!schoolId || busy || $["preview-dialog"].open) return;
  const scope = { school: schoolId, batch: state.batch?.id ?? "" };
  busy = true;
  error("");
  syncControls();
  const hint = $["upload-hint"].textContent;
  $["upload-hint"].textContent = "Preparing image preview…";
  $["upload-button"].textContent = "Preparing preview…";
  try {
    const referer = source ? source.origin + source.pathname : undefined;
    const { staged, suggestion } = await api("stage", referer ? { ...scope, referer } : scope, postOptions(body));
    previewSelection = { ...scope, staged, kind: activeKind, suggestion, ...chatResult };
    const school = schoolData?.school;
    const description = school ? [school.name, locationOf(school)].filter(Boolean).join(" · ") : "";
    preparePreview({ image: apiPath("staged", previewSelection), description, source, confirm: true });
    await $["large-image"].decode();
    $["preview-dialog"].showModal();
  } catch (reason) {
    discardPreview(previewSelection);
    previewSelection = undefined;
    error(reason.message);
  } finally {
    busy = false;
    $["upload-hint"].textContent = hint;
    $["upload-button"].textContent = "Upload image";
    syncControls();
  }
  if ($["preview-dialog"].open) $["choose-preview"].focus();
}

async function startChatEdit() {
  const selection = previewSelection;
  const image = $["large-image"];
  if (!selection || busy || !image.naturalWidth) return;
  const status = $["chat-preview-status"];
  status.hidden = false;
  status.textContent = "Copying image…";
  $["edit-in-chat"].disabled = true;
  const kind = selection.kind;
  const chatType = chatLogoTypes[kind];
  try {
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext("2d").drawImage(image, 0, 0);
    const png = new Promise((resolve, reject) => canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Could not copy this image."));
    }, "image/png"));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    if (previewSelection !== selection) return;
    if (!await mutate("start-chat-edit", { kind })) throw new Error($.error.textContent);
    $["preview-dialog"].close();
    $["next-school"].focus();
    $["chat-project-link"].textContent = `Open ChatGPT ↗ · Paste image and type “${chatType}” if needed`;
    if (!chatTypeSupported) error(`Image copied. Reload the School Logo Review extension to fill “${chatType}” automatically.`);
    if (chatWindowSupported) sendResearchMessage({ type: "open-chatgpt", url: chatProject, chatType });
    else window.open(chatProject, "_blank", "noopener,noreferrer");
  } catch (reason) {
    status.textContent = reason.message || "Chrome could not copy the image.";
  } finally {
    $["edit-in-chat"].disabled = busy;
  }
}

async function previewChatResult(edit, image) {
  if (busy || receivingResearch || $["preview-dialog"].open || !state.pendingEdits?.some(({ id }) => id === edit.id)) return;
  const returnSchool = schoolId;
  chatPaste = undefined;
  receivingResearch = true;
  try {
    await openSchool(edit.school);
    if (schoolId !== edit.school || !schoolData) return;
    await previewUpload(image, undefined, { kind: edit.kind, chatEdit: edit.id, returnSchool });
    if (!$["preview-dialog"].open) await returnFromChatResult(returnSchool);
  } finally {
    receivingResearch = false;
  }
}

function returnFromChatResult(id) {
  return openSchool(id && inReview(id) ? id : nextSchool());
}

async function pasteChatResult(edit) {
  if (busy || receivingResearch || $["preview-dialog"].open) return;
  chatPaste = edit;
  error("");
  try {
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find((value) => value.startsWith("image/"));
      if (!type) continue;
      const image = await item.getType(type);
      if (chatPaste === edit) await previewChatResult(edit, image);
      return;
    }
  } catch { /* The regular paste event is also available. */ }
  if (chatPaste === edit) error(`Copy the ChatGPT image and press Ctrl+V here for ${edit.name}.`);
}

async function openSchool(id, focus = false) {
  const version = mutationVersion;
  const changed = schoolId !== id || !schoolData;
  if (schoolId !== id) researchSchool = undefined;
  schoolId = id;
  if (focus) {
    chatPaste = undefined;
    error("");
  }
  if (changed) {
    schoolData = undefined;
    shownAssets.clear();
    $["asset-grid"].replaceChildren();
    $["school-panel"].hidden = true;
    $.placeholder.hidden = false;
    $.placeholder.textContent = id ? "Opening school…" : state.batch ? "Batch reviewed. Press Enter to publish and open the next batch." :
      state.followUps?.length ? "Open a school from the sidebar to finish a deferred logo." : "All schools in this local queue have been reviewed.";
    renderState();
  }
  if (!id) {
    if (focus && !$.publish.disabled) $.publish.focus({ preventScroll: true });
    return;
  }
  try {
    const data = await api("school", { school: id });
    if (schoolId !== id || mutationVersion !== version || !inReview(id)) return;
    schoolData = data;
    if (changed) activeKind = data.slots.find((slot) => slot.status === "open")?.kind ?? logoKinds[0];
    renderSchool(data, changed);
    syncControls();
    if (focus) {
      window.scrollTo({ top: 0 });
      $["school-name"].focus({ preventScroll: true });
    }
  } catch (reason) {
    if (schoolId === id) error(reason.message);
  }
}

async function refresh() {
  if (busy || refreshing) return;
  refreshing = true;
  const version = mutationVersion;
  try {
    const incoming = await api("state");
    if (busy || version !== mutationVersion) return;
    state = incoming;
    renderState();
    await openSchool(schoolId && inReview(schoolId) ? schoolId : nextSchool());
  } catch (reason) {
    error(reason.message);
  } finally {
    refreshing = false;
  }
}

async function mutate(action, params = {}, advance = false) {
  if (busy || !state) return false;
  busy = true;
  mutationVersion++;
  error("");
  syncControls();
  const current = schoolId;
  const batch = state.batch?.id;
  try {
    state = await api(action, { school: current ?? "", batch: batch ?? "", ...params }, postOptions());
    renderState();
    if (action === "finish-school" || action === "finish-later") await openSchool(nextSchool(current), true);
    else if (action === "publish" || (current && !inReview(current))) await openSchool(nextSchool(), true);
    else {
      await openSchool(current);
      if (advance && schoolData) {
        const index = logoKinds.indexOf(params.kind ?? activeKind);
        const order = [...logoKinds.slice(index + 1), ...logoKinds.slice(0, index + 1)];
        const open = order.find((kind) => schoolData.slots.some((slot) => slot.kind === kind && slot.status === "open"));
        if (!open && schoolData.decided === "logo") await openSchool(nextSchool(current), true);
        else {
          if (open) activeKind = open;
          renderLogoControls(schoolData);
        }
      }
    }
    return true;
  } catch (reason) {
    error(reason.message);
    return false;
  } finally {
    busy = false;
    syncControls();
    maybeOpenResearch();
    if (advance && current === schoolId && !$["next-school"].disabled) $["next-school"].focus({ preventScroll: true });
    else if (!schoolId && !$.publish.disabled) $.publish.focus({ preventScroll: true });
  }
}

function advanceSchool() {
  if (busy || !schoolData || $["next-school"].disabled) return;
  if (schoolData.editing || schoolData.decided === "logo" || schoolData.decided === "no-logo") {
    return openSchool(nextSchool(schoolId), true);
  }
  return mutate("finish-school");
}

function imagePayload(transfer) {
  const file = [...transfer.files].find((value) => value.type.startsWith("image/") || /\.(?:png|jpe?g|webp|gif|avif|heic|heif|ico|svg)$/i.test(value.name));
  if (file) return file;
  const html = transfer.getData("text/html");
  const copied = html ? new DOMParser().parseFromString(html, "text/html").querySelector("img[src]")?.getAttribute("src") : "";
  const text = transfer.getData("text/uri-list").split(/\r?\n/).find((line) => line && !line.startsWith("#")) || transfer.getData("text/plain").trim();
  return [copied, text].find((value) => value && /^(?:https?:\/\/|data:image\/)/i.test(value));
}

for (const link of targetedSearches) {
  link.addEventListener("click", (event) => {
    if (!extensionConnected || !schoolData || busy || changingLayout ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const request = researchRequest("open-research", logoQuery(schoolData.school, link.dataset.logoSearch));
    if (!request) return;
    event.preventDefault();
    sendResearchMessage({ ...request, focusSearch: true });
  });
}
$.copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($.search.value);
    $.copy.textContent = "Copied";
    $["copy-status"].textContent = "Search text copied.";
  } catch {
    $.search.focus();
    $.search.select();
  }
});
$["next-school"].addEventListener("click", () => void advanceSchool());
$["use-existing"].addEventListener("click", () => void mutate("use-existing", { kind: activeKind }, true));
$["inspect-existing"].addEventListener("click", () => void showSavedLogo("existing"));
$["retire-existing"].addEventListener("click", () => void mutate("retire-legacy", {}, true));
$["restore-existing"].addEventListener("click", () => void mutate("retire-legacy", { restore: "1" }));
$["reset-palette"].addEventListener("click", () => void mutate("palette"));
$["finish-later"].addEventListener("click", () => void mutate("finish-later"));
$["edit-in-chat"].addEventListener("click", () => void startChatEdit());
$["chat-settings"].addEventListener("click", () => {
  $["chat-project"].value = chatProject === "https://chatgpt.com/" ? "" : chatProject;
  $["chat-settings-error"].hidden = true;
  $["chat-settings-dialog"].showModal();
});
$["close-chat-settings"].addEventListener("click", () => $["chat-settings-dialog"].close());
$["chat-settings-form"].addEventListener("submit", (event) => {
  event.preventDefault();
  const url = website($["chat-project"].value.trim() || "https://chatgpt.com/");
  if (!url || url.origin !== "https://chatgpt.com" || /^\/share(?:\/|$)/.test(url.pathname)) {
    $["chat-settings-error"].textContent = "Use the private Project address from chatgpt.com.";
    $["chat-settings-error"].hidden = false;
    return;
  }
  chatProject = url.href;
  $["chat-project-link"].href = chatProject;
  try { localStorage.setItem(chatProjectPreference, chatProject); } catch { /* Applies until page reload. */ }
  $["chat-settings-dialog"].close();
});
$.clear.addEventListener("click", () => {
  if (!previewSelection?.clearable || previewSelection.school !== schoolId || busy) return;
  const { kind } = previewSelection;
  $["preview-dialog"].close();
  void mutate("clear", { kind });
});
$.publish.addEventListener("click", () => void mutate("publish"));
$["publish-ready"].addEventListener("click", () => void mutate("publish-ready"));
$.retry.addEventListener("click", () => void mutate("retry"));
$["large-image"].addEventListener("load", () => chooseBackground($["large-image"], $["dialog-image"]));
$["existing-image"].addEventListener("load", () => chooseBackground($["existing-image"], $["existing-image"]));
$["use-palette"].addEventListener("click", () => {
  if (!previewSelection || busy) return;
  previewSelection.edit = previewSelection.edit?.mode === "source" ? undefined : { mode: "source" };
  renderImagePalette();
  renderPreviewChoices();
  $["choose-preview"].focus();
});
for (const color of colors) {
  $[`pick-${color}`].addEventListener("click", () => setPicker(pickingColor === color ? undefined : color));
  $[`${color}-hex`].addEventListener("input", readColorEdits);
  $[`${color}-hex`].addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      $["choose-preview"].focus();
    }
  });
}
$["dialog-image"].addEventListener("click", sampleColor);
$["preview-dialog"].addEventListener("cancel", (event) => {
  if (pickingColor) {
    event.preventDefault();
    setPicker();
    $["choose-preview"].focus();
  }
});
$["close-preview"].addEventListener("click", () => $["preview-dialog"].close());
$["preview-dialog"].addEventListener("close", () => {
  if ($["preview-dialog"].open) return;
  const selection = previewSelection;
  discardPreview(selection);
  previewSelection = undefined;
  $["large-image"].removeAttribute("src");
  if (selection?.chatEdit) void returnFromChatResult(selection.returnSchool);
});
$["choose-preview"].addEventListener("click", async () => {
  const selection = previewSelection;
  if (!selection || busy) return;
  const { kind, asset, staged, existing, saved, edit, chatEdit } = selection;
  const params = { kind, ...(asset ? { asset } : staged ? { staged } : {}), ...(chatEdit ? { chatEdit } : {}) };
  if (edit) {
    params.palette = edit.mode;
    if (edit.mode === "manual") {
      for (const color of colors) {
        const hex = normalizeHex(edit[color]);
        if (hex === null) {
          $["picker-status"].textContent = "Enter a six-digit hex color like #163b71, or leave it blank.";
          $[`${color}-hex`].focus();
          return;
        }
        params[color] = hex;
      }
    }
  }
  previewSelection = undefined;
  $["preview-dialog"].close();
  if (selection.school !== schoolId) {
    discardPreview(selection);
    error("The school changed while the preview was open. Paste or upload the image again.");
    return;
  }
  if (saved && !edit) return;
  if (!await mutate(saved ? "palette" : existing ? "use-existing" : "select", params, !chatEdit)) discardPreview(selection);
  else if (chatEdit) await returnFromChatResult(selection.returnSchool);
});

document.addEventListener("keydown", (event) => {
  if (busy || $["chat-settings-dialog"].open || event.repeat || event.ctrlKey || event.metaKey || event.altKey ||
      event.target.closest("input, textarea, select, [contenteditable]")) return;
  const control = event.target.closest("button, a, summary");
  if (!schoolData) {
    if (!schoolId && event.key === "Enter" && !$.publish.disabled && (!control || control === $.publish)) {
      event.preventDefault();
      $.publish.click();
    }
    return;
  }
  const preview = $["preview-dialog"].open;
  const chat = $["edit-in-chat"];
  if (preview && event.key.toLowerCase() === "c" && !chat.hidden && !chat.disabled) {
    event.preventDefault();
    chat.click();
    return;
  }
  const kind = /^[123]$/.test(event.key) ? logoKinds[Number(event.key) - 1] : undefined;
  if (kind) {
    event.preventDefault();
    activateSlot(kind);
    return;
  }
  if (event.key !== "Enter" || preview) return;
  if (schoolData.existing && !schoolData.editing && (!control || control.matches('.slot-pick[aria-pressed="true"]'))) {
    event.preventDefault();
    $["use-existing"].click();
  } else if (!$["next-school"].disabled && (!control || control === $["next-school"])) {
    event.preventDefault();
    void advanceSchool();
  }
});
$["upload-button"].addEventListener("click", () => $.upload.click());
$.upload.addEventListener("change", () => {
  const file = $.upload.files[0];
  if (file) void previewUpload(file);
  $.upload.value = "";
});
function previewTransfer(transfer) {
  const value = transfer && imagePayload(transfer);
  if (!value) return false;
  if (chatPaste) void previewChatResult(chatPaste, value);
  else void previewUpload(value);
  return true;
}

document.addEventListener("paste", (event) => {
  if ((!schoolId && !chatPaste) || busy || $["preview-dialog"].open || event.target.closest("input, textarea, [contenteditable]")) return;
  if (previewTransfer(event.clipboardData)) event.preventDefault();
});
const dragTypes = new Set(["Files", "text/uri-list", "text/html"]);
document.addEventListener("dragover", (event) => {
  if (!event.dataTransfer?.types.some((type) => dragTypes.has(type))) return;
  event.preventDefault();
  const accepted = Boolean((schoolId || chatPaste) && !busy && !$["preview-dialog"].open && !$["chat-settings-dialog"].open);
  event.dataTransfer.dropEffect = accepted ? "copy" : "none";
  $["drop-zone"].classList.toggle("dragging", accepted);
});
document.addEventListener("dragleave", (event) => {
  if (!event.relatedTarget) $["drop-zone"].classList.remove("dragging");
});
document.addEventListener("drop", (event) => {
  if (!event.dataTransfer?.types.some((type) => dragTypes.has(type))) return;
  event.preventDefault();
  $["drop-zone"].classList.remove("dragging");
  if ((!schoolId && !chatPaste) || busy || $["preview-dialog"].open || $["chat-settings-dialog"].open) return;
  if (!previewTransfer(event.dataTransfer)) error("Drop an image file or a direct image address.");
});

createLogoControls();
appearance("theme", [$.theme]);
appearance("imageBackground", [$["image-background"], $["dialog-background"]]);
try { autoResearch = localStorage.getItem(researchPreference) !== "off"; } catch { /* The default still applies. */ }
try {
  const saved = website(localStorage.getItem(chatProjectPreference));
  if (saved?.origin === "https://chatgpt.com") chatProject = saved.href;
} catch { /* Use the default ChatGPT address. */ }
$["chat-project-link"].href = chatProject;
$["auto-research"].checked = autoResearch;
$["auto-research"].addEventListener("change", () => {
  autoResearch = $["auto-research"].checked;
  try { localStorage.setItem(researchPreference, autoResearch ? "on" : "off"); } catch { /* Keep the current value. */ }
  if (autoResearch) researchSchool = undefined;
  maybeOpenResearch();
});
$["open-research"].addEventListener("click", openResearch);
$["split-review"].addEventListener("click", changeLayout);
window.addEventListener("message", (event) => {
  if (event.source !== window || event.origin !== location.origin || event.data?.source !== "logo-review-extension") return;
  const message = event.data;
  if (message.type === "connected" || message.type === "layout") {
    extensionConnected = true;
    changingLayout = false;
    splitLayout = message.split === true;
    document.body.classList.toggle("split-layout", splitLayout);
    $["research-controls"].hidden = false;
    if (message.type === "connected") {
      $["research-image-hint"].hidden = message.imageGesture !== true;
      chatWindowSupported = message.chatWindow === true;
      chatTypeSupported = message.chatType === true;
    }
    $["split-review"].hidden = typeof message.split !== "boolean";
    $["split-review"].textContent = splitLayout ? "Restore layout" : "Split review";
    $["auto-research"].checked = splitLayout || autoResearch;
    syncControls();
    if (message.message) error(message.message);
    maybeOpenResearch();
  } else if (message.type === "image" && typeof message.school === "string" && typeof message.image === "string") {
    void receiveResearchImage(message);
  } else if (message.type === "disconnected") {
    extensionConnected = false;
    chatWindowSupported = false;
    chatTypeSupported = false;
    changingLayout = false;
    document.body.classList.remove("split-layout");
    $["research-controls"].hidden = true;
    $["research-image-hint"].hidden = true;
    $["split-review"].hidden = true;
    error(message.message);
  } else if (message.type === "error" && typeof message.message === "string") {
    error(message.message);
  }
});
sendResearchMessage({ type: "connect" });
void refresh();
setInterval(() => void refresh(), 1_500);
