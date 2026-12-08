const byId = (id) => document.getElementById(id);
const $ = Object.fromEntries([...document.querySelectorAll("[id]")].map((node) => [node.id, node]));
const pageSize = 36;
const shownAssets = new Set();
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
let previewAsset;
let dragging = 0;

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
  for (const id of ["no-logo", "finish-later", "resume-batch", "publish-ready", "upload-button", "clear", "crawl-more", "retry", "choose-preview"]) byId(id).disabled = busy;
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
  const waiting = followUps.filter((school) => school.decision === "deferred");
  const ready = followUps.filter((school) => school.decision === "logo");
  const done = rows.filter((school) => school.decision).length;
  $.progress.max = Math.max(rows.length, 1);
  $.progress.value = done;
  $["progress-text"].textContent = `${done} / ${rows.length} reviewed`;
  $["next-status"].textContent = state.next ? `Next batch · ${state.next.ready} of ${state.next.total} ready` : "No further batch queued";
  $["waiting-section"].hidden = waiting.length === 0;
  $["ready-section"].hidden = ready.length === 0;
  $["publish-ready"].hidden = !ready.some((school) => !school.inBatch);
  renderPublishing();
  const signature = JSON.stringify([schoolId, rows, followUps]);
  if (signature !== queueSignature) {
    queueSignature = signature;
    renderQueue($.queue, rows);
    renderQueue($["waiting-queue"], waiting, true);
    renderQueue($["ready-queue"], ready, true);
  }
  syncControls();
}

function renderQueue(container, rows, followUp = false) {
  const statuses = { logo: "Selected", "no-logo": "No logo", deferred: "Waiting for image" };
  container.replaceChildren(...rows.map((school) => {
    const button = element("button", "queue-entry");
    button.setAttribute("aria-current", String(school.id === schoolId));
    const mark = element("span", "queue-mark");
    mark.dataset.state = school.decision ?? school.status;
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

function updateSearch() {
  $["image-search"].href = `https://www.google.com/search?${new URLSearchParams({ tbm: "isch", q: $.search.value })}`;
}

function renderSchool(data, changed) {
  const { school, decided, readyFollowUp } = data;
  const inCurrentBatch = inBatch(school.id);
  $.placeholder.hidden = true;
  $["school-panel"].hidden = false;
  $["resume-batch"].hidden = inCurrentBatch || !nextSchool();
  $["finish-later"].hidden = decided === "deferred" || readyFollowUp;
  if (changed) {
    $["school-name"].textContent = school.name;
    $.category.textContent = school.category === "college" ? "College" : "High school";
    $.location.textContent = locationOf(school);
    $.search.value = `${school.name} logo`;
    $["copy-status"].textContent = "";
    $.copy.textContent = "Copy";
    $["record-details"].open = false;
    $["school-details"].replaceChildren(...Object.entries(school).filter(([, value]) => value !== null && value !== "")
      .flatMap(([key, value]) => [element("dt", "", fieldLabels[key] ?? key.replaceAll("_", " ")),
        element("dd", "", key === "is_active" ? (value ? "Yes" : "No") : String(value))]));
    updateSearch();
  }
  const link = website(school.website);
  $.website.hidden = !link;
  $["no-website"].hidden = Boolean(link);
  if (link) {
    $.website.href = link.href;
    $.website.textContent = `Open website · ${link.hostname.replace(/^www\./, "")} ↗`;
  } else $["no-website"].textContent = school.website ? "Website address unavailable" : "No website on record";
  $.decision.hidden = !decided;
  $["decision-text"].textContent = readyFollowUp ? "Ready to publish" :
    { logo: "Logo selected", "no-logo": "Marked as no logo", deferred: "Waiting for image" }[decided] ?? "";
  $.clear.hidden = !inCurrentBatch && !readyFollowUp;
  $.clear.textContent = readyFollowUp ? "Remove selected image" : "Clear decision";
  $["selected-image"].hidden = decided !== "logo";
  if (decided === "logo" && (changed || !($["selected-image"].getAttribute("src")?.includes(encodeURIComponent(school.id))))) {
    delete $["selected-image"].dataset.autoBackground;
    $["selected-image"].src = apiPath("selected", { school: school.id, v: Date.now() });
  }
  const collecting = data.status === "crawling" || data.status === "waiting";
  const status = collecting ? `Collecting images… ${data.assets.length ? `· ${data.assets.length.toLocaleString()} found` : ""}` :
    data.assets.length ? `${data.assets.length.toLocaleString()} images from ${data.pages} ${data.pages === 1 ? "page" : "pages"}.` : "No website images available.";
  if ($["asset-status"].textContent !== status) $["asset-status"].textContent = status;
  const notes = data.notes.join(" ");
  if ($["asset-notes"].textContent !== notes) $["asset-notes"].textContent = notes;
  $["asset-notes"].hidden = !notes;
  $["crawl-more"].hidden = !data.more;
  if (!shownAssets.size && data.assets.length) appendAssets();
  else updateShowMore();
}

function updateShowMore() {
  const unseen = schoolData?.assets.filter((asset) => !shownAssets.has(asset.id)).length ?? 0;
  $["show-more"].hidden = unseen === 0;
  const text = `Show more images (${unseen.toLocaleString()})`;
  if ($["show-more"].textContent !== text) $["show-more"].textContent = text;
}

function appendAssets() {
  const next = (schoolData?.assets ?? []).filter((asset) => !shownAssets.has(asset.id)).slice(0, pageSize);
  const cards = next.map((asset) => {
    shownAssets.add(asset.id);
    return assetCard(asset, schoolId);
  });
  $["asset-grid"].append(...cards);
  updateShowMore();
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
  pick.addEventListener("click", () => void mutate("select", { asset: asset.id }, undefined, true));
  const caption = element("div", "asset-caption");
  const text = element("span", "asset-label", asset.source);
  const inspect = element("button", "", "Preview");
  inspect.setAttribute("aria-label", `Preview image: ${label}`);
  inspect.addEventListener("click", () => {
    previewAsset = asset.id;
    $["dialog-image"].dataset.autoBackground = pick.dataset.autoBackground ?? "light";
    $["large-image"].src = apiPath("preview", { school, asset: asset.id, full: "1" });
    $["large-metadata"].textContent = label;
    const source = website(asset.url ?? asset.page);
    $.original.hidden = !source;
    if (source) $.original.href = source.href;
    $["preview-dialog"].showModal();
  });
  caption.append(text, inspect);
  card.append(pick, caption);
  return card;
}

async function openSchool(id, focus = false) {
  const changed = schoolId !== id || !schoolData;
  schoolId = id;
  if (focus) error("");
  if (changed) {
    schoolData = undefined;
    shownAssets.clear();
    $["asset-grid"].replaceChildren();
    $["school-panel"].hidden = true;
    $.placeholder.hidden = false;
    $.placeholder.textContent = id ? "Opening school…" : state.batch ? "Batch reviewed. Publish it to open the next batch." :
      state.followUps?.length ? "Open a school from the sidebar to finish a deferred logo." : "All schools in this local queue have been reviewed.";
    renderState();
  }
  if (!id) return;
  try {
    const data = await api("school", { school: id });
    if (schoolId !== id || !inReview(id)) return;
    schoolData = data;
    renderSchool(data, changed);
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

async function mutate(action, params = {}, body, advance = false) {
  if (busy || !state) return false;
  busy = true;
  mutationVersion++;
  error("");
  syncControls();
  const current = schoolId;
  const wasInBatch = inBatch(current);
  try {
    const headers = { "X-Logo-Review": "1" };
    if (typeof body === "string") headers["Content-Type"] = "text/plain;charset=UTF-8";
    state = await api(action, { school: schoolId ?? "", batch: state.batch?.id ?? "", ...params }, { method: "POST", headers, body });
    if (action === "select") $["selected-image"].removeAttribute("src");
    renderState();
    if (action === "publish" || (current && !inReview(current))) await openSchool(nextSchool(), true);
    else if (advance && wasInBatch) await openSchool(nextSchool(current), true);
    else await openSchool(current);
    return true;
  } catch (reason) {
    error(reason.message);
    return false;
  } finally {
    busy = false;
    syncControls();
  }
}

function imagePayload(transfer) {
  const file = [...transfer.files].find((value) => value.type.startsWith("image/") || /\.(?:ico|svg)$/i.test(value.name));
  if (file) return file;
  const html = transfer.getData("text/html");
  const copied = html ? new DOMParser().parseFromString(html, "text/html").querySelector("img[src]")?.getAttribute("src") : "";
  const text = transfer.getData("text/uri-list").split(/\r?\n/).find((line) => line && !line.startsWith("#")) || transfer.getData("text/plain").trim();
  return [copied, text].find((value) => value && /^(?:https?:\/\/|data:image\/)/i.test(value));
}

$.search.addEventListener("input", updateSearch);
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
$["no-logo"].addEventListener("click", () => void mutate("no-logo", {}, undefined, true));
$["finish-later"].addEventListener("click", () => void mutate("finish-later", {}, undefined, true));
$["resume-batch"].addEventListener("click", () => void openSchool(nextSchool(), true));
$.clear.addEventListener("click", () => void mutate("clear"));
$.publish.addEventListener("click", () => void mutate("publish"));
$["publish-ready"].addEventListener("click", () => void mutate("publish-ready"));
$.retry.addEventListener("click", () => void mutate("retry"));
$["crawl-more"].addEventListener("click", () => void mutate("more"));
$["show-more"].addEventListener("click", appendAssets);
$["large-image"].addEventListener("load", () => chooseBackground($["large-image"], $["dialog-image"]));
$["selected-image"].addEventListener("load", () => chooseBackground($["selected-image"], $["selected-image"]));
$["close-preview"].addEventListener("click", () => $["preview-dialog"].close());
$["choose-preview"].addEventListener("click", async () => {
  $["preview-dialog"].close();
  await mutate("select", { asset: previewAsset }, undefined, true);
});
$["upload-button"].addEventListener("click", () => $.upload.click());
$.upload.addEventListener("change", () => {
  const file = $.upload.files[0];
  if (file) void mutate("select", {}, file, true);
  $.upload.value = "";
});
document.addEventListener("paste", (event) => {
  if (!schoolId || busy || event.target.closest("input, textarea, [contenteditable]")) return;
  const value = event.clipboardData && imagePayload(event.clipboardData);
  if (value) {
    event.preventDefault();
    void mutate("select", {}, value, true);
  }
});
$["drop-zone"].addEventListener("dragenter", (event) => {
  event.preventDefault();
  dragging++;
  $["drop-zone"].classList.add("dragging");
});
$["drop-zone"].addEventListener("dragover", (event) => event.preventDefault());
$["drop-zone"].addEventListener("dragleave", () => {
  if (--dragging <= 0) $["drop-zone"].classList.remove("dragging");
});
$["drop-zone"].addEventListener("drop", (event) => {
  event.preventDefault();
  dragging = 0;
  $["drop-zone"].classList.remove("dragging");
  const payload = event.dataTransfer && imagePayload(event.dataTransfer);
  if (payload) void mutate("select", {}, payload, true);
  else error("Drop an image file or a direct image address.");
});

appearance("theme", [$.theme]);
appearance("imageBackground", [$["image-background"], $["dialog-background"]]);
void refresh();
setInterval(() => void refresh(), 1_500);
