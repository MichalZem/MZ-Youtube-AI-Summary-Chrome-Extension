function getDefaultPrompt() {
  return chrome.i18n.getMessage("defaultPrompt") ||
    "Please provide a comprehensive summary of the following YouTube video.\n\nVideo title: {title}\nVideo URL: {url}\nSubtitle language: {lang}\n\nSubtitles:\n{subtitles}\n\n---\nPlease summarize the key points of this video in a clear and structured way.";
}

function formatTime(totalSeconds) {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = Math.floor(totalSeconds % 60);
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

// Group segments into ~intervalSec chunks, breaking at sentence boundaries
function formatWithTimestamps(segments, intervalSec) {
  const result = [];
  let chunkTexts = [];
  let chunkStartTime = segments[0]?.time || 0;
  let lastTime = chunkStartTime;

  for (const seg of segments) {
    chunkTexts.push(seg.text);
    lastTime = seg.time;

    const elapsed = seg.time - chunkStartTime;
    if (elapsed >= intervalSec) {
      // Try to break at sentence end (. ! ?)
      const joined = chunkTexts.join(" ");
      const sentenceEnd = joined.search(/[.!?]\s+[^.!?]*$/);

      if (sentenceEnd > 0 && sentenceEnd > joined.length * 0.4) {
        // Split: flush up to sentence end, keep remainder
        const flushed = joined.substring(0, sentenceEnd + 1).trim();
        const remainder = joined.substring(sentenceEnd + 1).trim();
        result.push(`[${formatTime(chunkStartTime)}] ${flushed}`);
        chunkTexts = remainder ? [remainder] : [];
      } else {
        result.push(`[${formatTime(chunkStartTime)}] ${joined}`);
        chunkTexts = [];
      }
      chunkStartTime = seg.time;
    }
  }

  // Flush remaining
  if (chunkTexts.length > 0) {
    result.push(`[${formatTime(chunkStartTime)}] ${chunkTexts.join(" ")}`);
  }

  return result.join("\n");
}

const AI_URLS = {
  chatgpt: "https://chatgpt.com/",
  claude: "https://claude.ai/new",
  gemini: "https://gemini.google.com/app",
  grok: "https://grok.com/",
};

// Migrate old single-template format to new multi-template format
async function migrateTemplates() {
  const data = await chrome.storage.local.get(["ytPromptTemplates", "ytPromptTemplate"]);
  if (data.ytPromptTemplates) return; // already migrated

  const defaultPrompt = getDefaultPrompt();
  const defaultName = chrome.i18n.getMessage("templateDefaultName") || "Default Summary";
  const templates = [{ id: "default", name: defaultName, prompt: defaultPrompt }];

  const oldPrompt = data.ytPromptTemplate;
  if (oldPrompt && oldPrompt !== defaultPrompt) {
    const migratedName = chrome.i18n.getMessage("templateMigratedName") || "My Prompt";
    templates.push({ id: "t_" + Date.now(), name: migratedName, prompt: oldPrompt });
  }

  await chrome.storage.local.set({ ytPromptTemplates: templates });
}

// Create context menu on install
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "yt-summary-settings",
    title: chrome.i18n.getMessage("contextMenuSettings") || "Settings",
    contexts: ["action"],
  });
  migrateTemplates();
});

// Right-click context menu → open settings
chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId === "yt-summary-settings") {
    chrome.runtime.openOptionsPage();
  }
});

// Run the extraction in the page. Errors are i18n keys (or raw exception messages).
async function getSubtitles(tabId, videoId) {
  let data;
  // Each run waits up to 20 s for an ad to finish. Repeating short runs (instead of
  // one long one) keeps the service worker from being killed as idle.
  for (let attempt = 0; attempt < 5; attempt++) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: extractSubtitlesWithPOToken,
      args: [videoId],
    });
    data = results?.[0]?.result;
    if (data?.error !== "errorAdPlaying") break;
  }

  if (!data || data.error) {
    const error = data?.error || "errorSubtitleFetch";
    throw new Error(chrome.i18n.getMessage(error) || error);
  }
  return data;
}

function formatSubtitles(segments, timestamps) {
  return timestamps
    ? formatWithTimestamps(segments, 20)
    : segments.map((s) => s.text).join(" ");
}

// Subtitles only, for copying to the clipboard (the caller writes the clipboard)
async function getSubtitlesText(tabId, videoId) {
  const data = await getSubtitles(tabId, videoId);
  const { ytTimestamps } = await chrome.storage.local.get(["ytTimestamps"]);
  return formatSubtitles(data.segments, ytTimestamps || false);
}

// Core: extract subtitles, build prompt, open AI
async function summarizeVideo(tabId, videoId, tabTitle, templateId) {
  const data = await getSubtitles(tabId, videoId);

  const settings = await chrome.storage.local.get([
    "ytAiService",
    "ytPromptTemplates",
    "ytTimestamps",
    "ytCloseTab",
  ]);
  const ai = settings.ytAiService || "chatgpt";
  const timestamps = settings.ytTimestamps || false;
  const closeTab = settings.ytCloseTab || false;

  let template = getDefaultPrompt();
  const templates = settings.ytPromptTemplates;
  if (templates && templates.length > 0) {
    const found = templateId
      ? templates.find((t) => t.id === templateId)
      : templates[0];
    if (found) template = found.prompt;
  }

  const subtitlesText = formatSubtitles(data.segments, timestamps);

  const title = (tabTitle || "").replace(" - YouTube", "").trim() || "Unknown";
  const prompt = template
    .replace(/\{title\}/g, title)
    .replace(/\{url\}/g, `https://www.youtube.com/watch?v=${videoId}`)
    .replace(/\{lang\}/g, data.lang)
    .replace(/\{subtitles\}/g, subtitlesText);

  await chrome.storage.local.set({
    ytSummaryPrompt: prompt,
    ytSummaryTimestamp: Date.now(),
  });

  const currentTab = await chrome.tabs.get(tabId);
  chrome.tabs.create({ url: AI_URLS[ai], index: currentTab.index + 1 });
  if (closeTab) {
    chrome.tabs.remove(tabId);
  }
}

// Message from YouTube page button or popup
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "summarize" && msg.videoId) {
    const tabId = sender.tab.id;
    const tabTitle = sender.tab.title;
    summarizeVideo(tabId, msg.videoId, tabTitle, msg.templateId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.action === "summarizeFromPopup" && msg.videoId) {
    summarizeVideo(msg.tabId, msg.videoId, msg.tabTitle, msg.templateId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  // From the YouTube button (sender.tab) or the popup (msg.tabId)
  if (msg.action === "getSubtitles" && msg.videoId) {
    getSubtitlesText(sender.tab?.id ?? msg.tabId, msg.videoId)
      .then((text) => sendResponse({ text }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }
});

// Runs in MAIN world on YouTube page
function extractSubtitlesWithPOToken(videoId) {
  return (async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (check, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = check();
        if (value) return value;
        if (Date.now() >= deadline) return null;
        await sleep(50);
      }
    };

    try {
      // After in-page navigation the player may still hold the previous video
      const player = await waitFor(
        () =>
          [...document.querySelectorAll("#movie_player, #shorts-player")].find(
            (p) => p.getPlayerResponse?.()?.videoDetails?.videoId === videoId
          ),
        5000
      );
      if (!player) return { error: "errorPlayerNotFound" };

      const tracks =
        player.getPlayerResponse().captions?.playerCaptionsTracklistRenderer
          ?.captionTracks;
      if (!tracks || tracks.length === 0) {
        return { error: "errorNoSubtitles" };
      }

      // The player ignores the CC button while an ad is playing
      const adDone = await waitFor(
        () => !player.classList.contains("ad-showing"),
        20000
      );
      if (!adDone) return { error: "errorAdPlaying" };

      const userLang = navigator.language.slice(0, 2);
      const preferred =
        tracks.find(
          (t) => t.languageCode === userLang && t.kind !== "asr"
        ) ||
        tracks.find(
          (t) => t.languageCode === "en" && t.kind !== "asr"
        ) ||
        tracks.find((t) => t.kind !== "asr") ||
        tracks.find((t) => t.languageCode === userLang) ||
        tracks.find((t) => t.languageCode === "en") ||
        tracks[0];

      const ccButton = player.querySelector(".ytp-subtitles-button");
      const isOn = () =>
        player.isSubtitlesOn
          ? player.isSubtitlesOn()
          : ccButton?.getAttribute("aria-pressed") === "true";
      const setSubtitles = async (on) => {
        if (isOn() === on) return;
        if (ccButton) ccButton.click();
        else player.toggleSubtitles?.();
        await waitFor(() => isOn() === on, 500);
      };
      const findToken = () => {
        for (const e of performance.getEntriesByType("resource").reverse()) {
          if (!e.name.includes("/api/timedtext?")) continue;
          const params = new URL(e.name).searchParams;
          if (params.get("v") === videoId && params.get("pot")) {
            return params.get("pot");
          }
        }
        return null;
      };

      // Subtitles must STAY on until the player sends its request; switching them
      // off right away cancels it. They are intentionally left on afterwards.
      let pot = null;
      for (let attempt = 0; attempt < 3 && !pot; attempt++) {
        await setSubtitles(false);
        performance.clearResourceTimings();
        await setSubtitles(true);
        pot = await waitFor(findToken, 3000);
      }

      if (!pot) return { error: "errorNoToken" };

      const subtitleUrl = `${preferred.baseUrl}&pot=${encodeURIComponent(pot)}&c=WEB`;
      let xml = "";
      for (let attempt = 0; attempt < 3 && !xml.trim(); attempt++) {
        if (attempt > 0) await sleep(500);
        const response = await fetch(subtitleUrl);
        if (response.ok) xml = await response.text();
      }
      if (!xml.trim()) return { error: "errorSubtitleFetch" };

      const segments = [];
      const regex = /<text\s+start="([^"]*)"[^>]*>([\s\S]*?)<\/text>/g;
      let match;
      while ((match = regex.exec(xml)) !== null) {
        const startSec = parseFloat(match[1]) || 0;
        // &amp; first: YouTube double-escapes entities (&amp;#39;)
        const decoded = match[2]
          .replace(/&amp;/g, "&")
          .replace(/&#39;/g, "'")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/\n/g, " ")
          .trim();
        if (decoded) segments.push({ time: startSec, text: decoded });
      }

      if (segments.length === 0) return { error: "errorSubtitleFetch" };

      return { segments, lang: preferred.languageCode };
    } catch (e) {
      return { error: e.message };
    }
  })();
}
