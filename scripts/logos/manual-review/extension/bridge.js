(() => {
  const origin = "http://127.0.0.1:4174";
  if (location.origin !== origin) return;

  function report(message) {
    window.postMessage({ ...message, source: "logo-review-extension" }, origin);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== origin || event.data?.source !== "logo-review-app") return;
    const { type, school, query, website } = event.data;
    if (type === "connect") {
      report({ type: "connected" });
    } else if (type === "open-research") {
      chrome.runtime.sendMessage({ type, school, query, website })
        .then((reply) => { if (reply?.error) report({ type: "error", message: reply.error }); })
        .catch(() => report({ type: "error", message: "Reload the review tab to reconnect the research extension." }));
    }
  });

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === chrome.runtime.id) report(message);
  });
})();
