(() => {
  const types = new Set(["letterbox", "seal", "symbol"]);

  document.addEventListener("paste", async (event) => {
    const clipboard = event.clipboardData;
    if (!event.isTrusted || !clipboard || ![...clipboard.items].some((item) => item.type.startsWith("image/"))) return;
    const editor = event.target.closest('[contenteditable="true"], textarea');
    if (!editor || editor.closest("form")?.matches('[role="search"]')) return;

    // Leave the image-only paste to ChatGPT, then add the job's type to the composer.
    try {
      const type = await chrome.runtime.sendMessage({ type: "chat-paste-type" });
      if (!types.has(type)) return;
      if (!editor.isConnected || !editor.contains(document.activeElement)) return;
      const text = editor.matches("textarea") ? editor.value : editor.innerText;
      if (text.trim().toLowerCase().split(/\s+/).includes(type)) return;
      document.execCommand("insertText", false, text.trim() ? ` ${type}` : type);
    } catch { /* A reloaded extension can leave an already open tab disconnected. */ }
  }, true);
})();
