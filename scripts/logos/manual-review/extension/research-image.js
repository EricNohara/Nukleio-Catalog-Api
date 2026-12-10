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

  window.addEventListener("click", (event) => {
    if (!gesture.owner || !chrome.runtime?.id || !event.isTrusted || event.defaultPrevented || event.button !== 0 ||
        !event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;

    const control = event.target instanceof Element ? event.target.closest("a, button, [role=button]") : null;
    const image = event.composedPath().find((element) => element instanceof HTMLImageElement) ?? (control &&
      document.elementsFromPoint(event.clientX, event.clientY)
        .find((element) => element instanceof HTMLImageElement && control.contains(element)));
    const source = image?.currentSrc || image?.src;
    if (!source || source.length > 17 * 1024 * 1024 || !/^(?:https?:\/\/|data:image\/)/i.test(source)) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    void chrome.runtime.sendMessage({ type: "research-image", owner: gesture.owner, image: source }).catch(() => {});
  }, true);
}
