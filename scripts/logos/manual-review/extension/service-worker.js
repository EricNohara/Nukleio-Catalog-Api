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

async function researchTab(id, url, review) {
  const existing = id === undefined ? null : await chrome.tabs.get(id).catch(() => null);
  if (existing?.windowId === review.windowId) return chrome.tabs.update(existing.id, { url });
  return chrome.tabs.create({ url, windowId: review.windowId, openerTabId: review.id, active: false });
}

async function openResearch(message, review) {
  const { school, query, website } = message;
  if (typeof school !== "string" || !school || school.length > 200 || typeof query !== "string" || !query.trim() || query.length > 1500) {
    throw new Error("The school or search query is unavailable.");
  }
  const state = await readSession();
  const tabs = state.reviews[review.id] ?? {};
  const owner = { review: review.id, school, query };
  const searchUrl = `https://www.google.com/search?${new URLSearchParams({ tbm: "isch", q: query })}`;
  const search = await researchTab(tabs.search, searchUrl, review);
  tabs.search = search.id;
  state.images[search.id] = owner;
  state.reviews[review.id] = { ...tabs, owner, window: review.windowId };
  await saveSession(state);

  const url = siteUrl(website);
  if (url) {
    const site = await researchTab(tabs.website, url, review);
    tabs.website = site.id;
    state.images[site.id] = owner;
  } else if (tabs.website !== undefined) {
    await chrome.tabs.remove(tabs.website).catch(() => {});
    delete state.images[tabs.website];
    delete tabs.website;
  }
  state.reviews[review.id] = { ...tabs, owner, window: review.windowId };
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
  const local = Object.values(state.reviews).filter((review) => review.window === tab.windowId);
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
  if (message?.type !== "open-research" || sender.frameId !== 0 || !sender.url?.startsWith(`${REVIEW_ORIGIN}/`) || sender.tab?.id === undefined) return;
  ordered(() => openResearch(message, sender.tab))
    .then(() => respond({}), (error) => respond({ error: `Could not open research tabs. ${error.message}` }));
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
