(() => {
  const origin = "http://127.0.0.1:4174";
  if (location.origin !== origin) return;

  function report(message) {
    window.postMessage({ ...message, source: "logo-review-extension" }, origin);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== origin || event.data?.source !== "logo-review-app") return;
    const { type, school, query, website, url, chatType, focusSearch } = event.data;
    if (!["connect", "open-research", "start-split", "stop-split", "open-chatgpt"].includes(type)) return;
    const area = type === "start-split" ? {
      left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight,
    } : undefined;
    chrome.runtime.sendMessage({ type, school, query, website, area, url, chatType, focusSearch })
      .then((reply) => { if (reply) report(reply); })
      .catch(() => report({ type: "disconnected", message: "Reload the review tab to reconnect the research extension." }));
  });

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === chrome.runtime.id) report(message);
  });
})();
