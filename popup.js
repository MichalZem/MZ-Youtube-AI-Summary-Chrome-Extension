(async () => {
  const content = document.getElementById("content");

  // Get current tab
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let videoId = null;
  try {
    const url = new URL(tab.url || "");
    if (url.hostname.includes("youtube.com")) {
      videoId = url.searchParams.get("v");
      if (!videoId) {
        const match = url.pathname.match(/^\/(live|shorts)\/([a-zA-Z0-9_-]+)/);
        if (match) videoId = match[2];
      }
    }
  } catch {}

  if (!videoId) {
    content.innerHTML = '<div class="status error">Not a YouTube video</div>';
    return;
  }

  // Read templates
  const data = await chrome.storage.local.get(["ytPromptTemplates"]);
  const templates = data.ytPromptTemplates;

  const items = templates?.length
    ? templates
    : [{ id: null, name: chrome.i18n.getMessage("templateDefaultName") }];

  for (const t of items) {
    addItem(t.name, () => triggerSummarize(tab.id, videoId, t.id));
  }
  addItem("\ud83d\udccb " + chrome.i18n.getMessage("copySubtitles"), copySubtitles)
    .classList.add("copy-item");

  function addItem(label, onClick) {
    const btn = document.createElement("button");
    btn.className = "template-item";
    btn.textContent = label;
    btn.addEventListener("click", onClick);
    content.appendChild(btn);
    return btn;
  }

  function showStatus(type, text) {
    const div = document.createElement("div");
    div.className = "status " + type;
    div.textContent = text;
    content.replaceChildren(div);
  }

  async function copySubtitles() {
    showStatus("loading", chrome.i18n.getMessage("buttonLoading"));
    try {
      const response = await chrome.runtime.sendMessage({
        action: "getSubtitles",
        tabId: tab.id,
        videoId,
      });
      if (response?.error) throw new Error(response.error);
      await navigator.clipboard.writeText(response.text);
      showStatus("loading", "\u2705 " + chrome.i18n.getMessage("subtitlesCopied"));
      setTimeout(() => window.close(), 1000);
    } catch (err) {
      showStatus("error", chrome.i18n.getMessage("buttonError") + ": " + err.message);
    }
  }

  async function triggerSummarize(tabId, videoId, templateId) {
    content.innerHTML = '<div class="status loading">' +
      (chrome.i18n.getMessage("buttonLoading") || "Loading...") + '</div>';

    try {
      const response = await chrome.runtime.sendMessage({
        action: "summarizeFromPopup",
        tabId,
        videoId,
        templateId,
        tabTitle: tab.title,
      });
      if (response?.error) throw new Error(response.error);
      window.close();
    } catch (err) {
      content.innerHTML = '<div class="status error">' +
        (chrome.i18n.getMessage("buttonError") || "Error") +
        ': ' + err.message + '</div>';
    }
  }
})();
