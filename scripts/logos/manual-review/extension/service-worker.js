const REVIEW_ORIGIN = "http://127.0.0.1:4174";
const MENU = "send-logo";
let work = Promise.resolve();

// Events can overlap across tabs. Keep all tab assignments in one ordered session state.
function ordered(action) {
  const result = work.then(action);
  work = result.catch(() => {});
  return result;
}

async function readSession() {
  const { research } = await chrome.storage.session.get("research");
  return research ?? { reviews: {}, images: {} };
}

async function saveSession(research) {
  await chrome.storage.session.set({ research });
}

function siteUrl(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function getTab(id) {
  return id === undefined ? null : chrome.tabs.get(id).catch(() => null);
}

function bounds({ left, top, width, height }) {
  return { left, top, width, height };
}

function displayArea(area, window) {
  if (!area || !Number.isInteger(area.width) || !Number.isInteger(area.height) || area.width <= 0 || area.height <= 0) return bounds(window);
  return {
    left: Number.isInteger(area.left) ? area.left : window.left,
    top: Number.isInteger(area.top) ? area.top : window.top,
    width: area.width,
    height: area.height,
  };
}

function splitBounds(area) {
  const width = Math.round(area.width * 0.55);
  const height = Math.floor(area.height / 2);
  const right = { ...area, left: area.left + width, width: area.width - width };
  return {
    review: { ...area, width },
    right,
    website: { ...right, height },
    search: { ...right, top: area.top + height, height: area.height - height },
  };
}

async function researchTab(id, url, review, pane, paneWindow) {
  const existing = await getTab(id);
  if (!pane) {
    if (existing?.windowId === review.windowId) return chrome.tabs.update(existing.id, { url });
    return chrome.tabs.create({ url, windowId: review.windowId, openerTabId: review.id, active: false });
  }
  if (existing && existing.windowId === paneWindow) {
    const window = await chrome.windows.get(paneWindow);
    if (window.state === "normal" && Object.keys(pane).some((key) => window[key] !== pane[key])) {
      await chrome.windows.update(paneWindow, pane);
    }
    return chrome.tabs.update(existing.id, { url, active: true });
  }
  const window = await chrome.windows.create({ ...(existing ? { tabId: existing.id } : { url }), ...pane,
    type: "popup", focused: false });
  return existing ? chrome.tabs.update(existing.id, { url }) : window.tabs[0];
}

function researchRequest(message) {
  const { school, query, website } = message;
  if (typeof school !== "string" || !school || school.length > 200 || typeof query !== "string" || !query.trim() || query.length > 1500) {
    throw new Error("The school or search query is unavailable.");
  }
  return { school, query, website: siteUrl(website) };
}

async function openResearch({ school, query, website }, review, state) {
  const tabs = state.reviews[review.id] ??= {};
  const { layout } = tabs;
  const panes = layout?.panes;
  const owner = { review: review.id, school, query };
  const searchUrl = `https://www.google.com/search?${new URLSearchParams({ tbm: "isch", q: query })}`;
  const search = await researchTab(tabs.search, searchUrl, review, website ? panes?.search : panes?.right, layout?.searchWindow);
  tabs.search = search.id;
  if (layout) layout.searchWindow = search.windowId;
  state.images[search.id] = owner;
  tabs.owner = owner;
  tabs.window = review.windowId;
  await saveSession(state);

  if (website) {
    const site = await researchTab(tabs.website, website, review, panes?.website, layout?.websiteWindow);
    tabs.website = site.id;
    if (layout) layout.websiteWindow = site.windowId;
    state.images[site.id] = owner;
  } else if (tabs.website !== undefined) {
    await chrome.tabs.remove(tabs.website).catch(() => {});
    delete state.images[tabs.website];
    delete tabs.website;
    if (layout) delete layout.websiteWindow;
  }
  await saveSession(state);
}

async function startSplit(request, area, review, state) {
  const tabs = state.reviews[review.id] ??= {};
  if (tabs.layout) return;
  const original = await chrome.windows.get(review.windowId);
  const panes = splitBounds(displayArea(area, original));
  if (panes.right.width <= 0) throw new Error("The display is too narrow for split review.");
  const evaluator = await chrome.windows.create({ tabId: review.id, ...panes.review, type: "popup", focused: true });
  tabs.layout = { original: { id: original.id, ...bounds(original), state: original.state, index: review.index }, panes };
  tabs.window = evaluator.id;
  await saveSession(state);
  try {
    await openResearch(request, await chrome.tabs.get(review.id), state);
    await chrome.windows.update(evaluator.id, { focused: true });
  } catch (error) {
    await stopSplit(await chrome.tabs.get(review.id), state).catch(console.error);
    throw error;
  }
}

async function restoreTab(tab, windowId, index) {
  if (!tab || tab.windowId === windowId) return;
  // tabs.move requires normal windows at both ends.
  if ((await chrome.windows.get(tab.windowId)).type === "popup") {
    await chrome.windows.create({ tabId: tab.id, type: "normal", state: "minimized", focused: false });
  }
  await chrome.tabs.move(tab.id, { windowId, index });
}

async function stopSplit(review, state) {
  const tabs = state.reviews[review.id];
  if (!tabs?.layout) return;
  const { original } = tabs.layout;
  let window = await chrome.windows.get(original.id).catch(() => null);
  if (window?.type === "normal") {
    await restoreTab(review, window.id, original.index);
  } else {
    window = await chrome.windows.create({ tabId: review.id, ...bounds(original), type: "normal", focused: true });
    tabs.layout.original.id = window.id;
    await saveSession(state);
    if (original.state === "maximized" || original.state === "fullscreen") {
      await chrome.windows.update(window.id, { state: original.state });
    }
  }
  for (const id of [tabs.website, tabs.search]) {
    await restoreTab(await getTab(id), window.id, -1);
  }
  await chrome.tabs.update(review.id, { active: true });
  await chrome.windows.update(window.id, { focused: true });
  tabs.window = window.id;
  delete tabs.layout;
  await saveSession(state);
}

async function sendToReview(owner, message) {
  const tab = await chrome.tabs.get(owner.review).catch(() => null);
  if (!tab) return;
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  await chrome.tabs.sendMessage(tab.id, message).catch(() => {});
}

async function sendImage(info, tab) {
  const state = await readSession();
  const linked = state.images[tab.id] ?? state.images[tab.openerTabId];
  // Some source sites open the original in a tab without an opener. In that case the app also checks the current school.
  const local = Object.values(state.reviews).filter(({ window, layout }) =>
    [window, layout?.searchWindow, layout?.websiteWindow].includes(tab.windowId));
  const owner = linked ?? (local.length === 1 ? local[0].owner : undefined);
  if (!owner) return;
  const page = siteUrl(info.pageUrl);
  if (page) {
    const address = new URL(page);
    const search = address.hostname === "www.google.com" && address.pathname === "/search" && address.searchParams.get("q");
    if (search && search !== owner.query) {
      await sendToReview(owner, { type: "error", message: "This search belongs to a different review. Open the research tabs for the school again." });
      return;
    }
  }
  const image = info.srcUrl;
  if (typeof image !== "string" || image.length > 17 * 1024 * 1024 || (!siteUrl(image) && !/^data:image\//i.test(image))) {
    await sendToReview(owner, { type: "error", message: "Open the original image and try again, or paste the image into the review app." });
    return;
  }
  await sendToReview(owner, { type: "image", school: owner.school, image, page, linked: Boolean(linked) });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU, title: "Send to Logo Review", contexts: ["image"] });
  });
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const type = message?.type;
  if (!["connect", "open-research", "start-split", "stop-split"].includes(type) || sender.frameId !== 0 ||
    !sender.url?.startsWith(`${REVIEW_ORIGIN}/`) || sender.tab?.id === undefined) return;
  ordered(async () => {
    const state = await readSession();
    const review = await chrome.tabs.get(sender.tab.id);
    const split = () => Boolean(state.reviews[review.id]?.layout);
    if (type === "connect") return { type: "connected", split: split() };
    try {
      if (type === "open-research") {
        await openResearch(researchRequest(message), review, state);
        return null;
      }
      if (type === "start-split") await startSplit(researchRequest(message), message.area, review, state);
      else await stopSplit(review, state);
      return { type: "layout", split: split() };
    } catch (error) {
      if (type === "open-research") return { type: "error", message: `Could not open research tabs. ${error.message}` };
      return { type: "layout", split: split(), message: `Could not ${type === "start-split" ? "split the review windows" : "restore the layout"}. ${error.message}` };
    }
  }).then(respond, (error) => respond({ type: "disconnected", message: error.message }));
  return true;
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU && tab?.id !== undefined) void ordered(() => sendImage(info, tab)).catch(console.error);
});

chrome.tabs.onCreated.addListener((tab) => {
  void ordered(async () => {
    const opener = tab.openerTabId ?? (await chrome.tabs.get(tab.id).catch(() => null))?.openerTabId;
    if (opener === undefined) return;
    const state = await readSession();
    const owner = state.images[opener];
    if (!owner) return;
    state.images[tab.id] = owner;
    await saveSession(state);
  }).catch(console.error);
});

chrome.tabs.onRemoved.addListener((id) => {
  void ordered(async () => {
    const state = await readSession();
    if (state.reviews[id]) {
      delete state.reviews[id];
      for (const [tab, owner] of Object.entries(state.images)) {
        if (owner.review === id) delete state.images[tab];
      }
    } else if (state.images[id]) {
      delete state.images[id];
    } else {
      return;
    }
    await saveSession(state);
  }).catch(console.error);
});
