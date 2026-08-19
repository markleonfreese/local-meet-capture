const PAGE_SCRIPT_ID = "local-meet-redux-capture";
const REDUX_CAPTION_EVENT = "local-meet:caption";
const REDUX_STATUS_EVENT = "local-meet:status";
const REDUX_ERROR_EVENT = "local-meet:error";
const RETRY_INTERVAL_MS = 1500;
const END_CALL_SELECTORS = [
  'button[aria-label*="leave call" i]',
  'button[aria-label*="end call" i]',
  'button[aria-label*="hang up" i]',
  '[role="button"][aria-label*="leave call" i]',
  '[role="button"][aria-label*="end call" i]'
];

function meetingIdFromLocation() {
  try {
    const parsed = new URL(window.location.href);
    const match = parsed.pathname.match(/\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:\/|$)/i);
    return match?.[1] || parsed.pathname.replace(/^\/+/, "") || "unknown-meeting";
  } catch {
    return window.location.pathname.replace(/^\/+/, "") || "unknown-meeting";
  }
}

function buildMeta() {
  return {
    title: document.title
      .replace(/^Meet:\s*/i, "")
      .replace(/^Meet\s*-\s*/i, "")
      .replace(/\s+-\s+Google Meet$/i, "")
      .trim() || "Untitled meeting",
    url: window.location.href,
    meetingCode: meetingIdFromLocation()
  };
}

function textFromNode(node) {
  return node?.textContent?.replace(/\s+/g, " ").trim() || "";
}

function slugify(value, fallback) {
  const normalized = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || fallback;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function createCaptureRuntime() {
  const activeAdapters = [];

  function buildEnvelope(adapterId, kind, event) {
    return {
      source: adapterId,
      kind,
      meetingId: meetingIdFromLocation(),
      meta: buildMeta(),
      event: {
        ...event,
        source: adapterId
      }
    };
  }

  async function emit(adapterId, kind, event) {
    try {
      await chrome.runtime.sendMessage({
        type: "capture-event",
        payload: buildEnvelope(adapterId, kind, event)
      });
    } catch (error) {
      console.error(`Capture emit failed for ${adapterId}:${kind}`, error);
    }
  }

  async function updateMeetingStatus(status, reason = null) {
    try {
      await chrome.runtime.sendMessage({
        type: "meeting-status",
        payload: {
          meetingId: meetingIdFromLocation(),
          meta: buildMeta(),
          status,
          reason,
          endedAt: status === "ended" ? new Date().toISOString() : null
        }
      });
    } catch (error) {
      console.error(`Meeting status update failed: ${status}`, error);
    }
  }

  function registerAdapter(factory) {
    const adapter = factory({
      emit,
      updateMeetingStatus,
      meetingIdFromLocation,
      buildMeta,
      textFromNode,
      slugify,
      escapeHtml
    });

    if (adapter?.supports?.()) {
      activeAdapters.push(adapter);
    }
  }

  function start() {
    activeAdapters.forEach((adapter) => {
      try {
        adapter.start();
      } catch (error) {
        console.error(`Failed to start adapter ${adapter.id}`, error);
      }
    });
  }

  return {
    registerAdapter,
    start
  };
}

function createMeetReduxAdapter(utils) {
  let injected = false;
  let lastReduxCaptionAt = 0;
  let meetingWasLive = false;
  let endedForMeetingId = null;
  let promptVisible = false;
  let lastPromptedMeetingId = null;
  let missingCallControlsChecks = 0;
  let currentMeetingId = null;
  let lastKnownUrl = location.href;

  function injectPageScript() {
    if (injected || document.getElementById(PAGE_SCRIPT_ID)) {
      return;
    }

    const script = document.createElement("script");
    script.id = PAGE_SCRIPT_ID;
    script.src = chrome.runtime.getURL("page/googleMeetReduxCapture.js");
    script.async = false;
    script.onload = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
    injected = true;
  }

  function normalizeSegment(detail) {
    const text = String(detail.text ?? "").trim();
    const speakerName = String(detail.speakerName ?? "").trim() || "Unknown speaker";
    const speakerId = String(detail.speakerId ?? speakerName).trim();
    const timestamp = Number(detail.timestamp ?? Date.now());
    const signature = `${speakerId}|${text}|${timestamp}`;

    return {
      id: String(detail.id ?? signature),
      eventId: signature,
      caption: text,
      messageId: String(detail.id ?? timestamp),
      firstReceiveTs: timestamp,
      endTs: timestamp,
      updatedAt: Date.now(),
      language: detail.language ?? null,
      signature,
      user: {
        id: speakerId,
        name: speakerName
      }
    };
  }

  function hasEndCallControl() {
    return END_CALL_SELECTORS.some((selector) => document.querySelector(selector));
  }

  async function showExportPrompt(meetingId, meetingTitle) {
    if (promptVisible || lastPromptedMeetingId === meetingId) {
      return;
    }

    lastPromptedMeetingId = meetingId;
    promptVisible = true;

    const container = document.createElement("div");
    container.id = "local-meet-export-prompt";
    container.setAttribute(
      "style",
      [
        "position:fixed",
        "right:24px",
        "bottom:24px",
        "z-index:2147483647",
        "max-width:360px",
        "padding:16px",
        "border:1px solid #d8c7ae",
        "border-radius:18px",
        "background:#fffaf3",
        "box-shadow:0 20px 40px rgba(31,26,20,0.18)",
        "color:#1f1a14",
        "font:14px/1.45 Georgia, 'Times New Roman', serif"
      ].join(";")
    );

    container.innerHTML = `
      <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;color:#6f6455;margin-bottom:6px;">Recording finished</div>
      <div style="font-size:18px;font-weight:700;margin-bottom:8px;">${utils.escapeHtml(meetingTitle || "Meeting")}</div>
      <div style="margin-bottom:14px;color:#6f6455;">
        Transcript segments have already been written locally.
        Choose where to save the final <code>.md</code> export.
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <button id="local-meet-save-md" type="button" style="appearance:none;border:1px solid #a6501d;background:#a6501d;color:#fff;padding:10px 14px;border-radius:999px;cursor:pointer;">Save Markdown</button>
        <button id="local-meet-dismiss-md" type="button" style="appearance:none;border:1px solid #a6501d;background:transparent;color:#7e3911;padding:10px 14px;border-radius:999px;cursor:pointer;">Later</button>
      </div>
    `;

    document.documentElement.appendChild(container);

    container.querySelector("#local-meet-save-md")?.addEventListener("click", async () => {
      try {
        await chrome.runtime.sendMessage({
          type: "export-meeting-markdown",
          meetingId,
          options: { saveAs: true }
        });
        container.remove();
        promptVisible = false;
      } catch (error) {
        console.error("Failed to export markdown", error);
      }
    });

    container.querySelector("#local-meet-dismiss-md")?.addEventListener("click", () => {
      container.remove();
      promptVisible = false;
    });
  }

  async function finalizeMeeting(reason) {
    const meta = utils.buildMeta();
    if (!meta.meetingCode || endedForMeetingId === meta.meetingCode) {
      return;
    }

    endedForMeetingId = meta.meetingCode;
    await utils.updateMeetingStatus("ended", reason);
    await showExportPrompt(meta.meetingCode, meta.title);
  }

  function startLifecycleWatchers() {
    setInterval(() => {
      const meetingId = utils.meetingIdFromLocation();
      if (meetingId !== currentMeetingId) {
        currentMeetingId = meetingId;
        endedForMeetingId = null;
        promptVisible = false;
        missingCallControlsChecks = 0;
      }

      if (location.href !== lastKnownUrl) {
        lastKnownUrl = location.href;
        utils.updateMeetingStatus("active", "url-change");
      }
    }, 1000);

    setInterval(() => {
      const meetingControlsPresent = hasEndCallControl();
      if (meetingControlsPresent) {
        meetingWasLive = true;
        missingCallControlsChecks = 0;
        return;
      }

      if (!meetingWasLive) {
        return;
      }

      missingCallControlsChecks += 1;
      if (missingCallControlsChecks >= 3) {
        finalizeMeeting("call-controls-missing");
      }
    }, 2000);

    window.addEventListener("beforeunload", () => finalizeMeeting("page-unload"));
    window.addEventListener("pagehide", () => finalizeMeeting("page-hide"));
    window.addEventListener("offline", () => finalizeMeeting("offline"));
  }

  function start() {
    injectPageScript();
    startLifecycleWatchers();
    utils.updateMeetingStatus("active", "content-script-start");

    document.documentElement.addEventListener(REDUX_CAPTION_EVENT, (event) => {
      lastReduxCaptionAt = Date.now();

      const segment = normalizeSegment(event.detail ?? {});
      if (!segment.caption) {
        return;
      }

      utils.emit("google-meet-redux", "caption", segment);
    });

    document.documentElement.addEventListener(REDUX_STATUS_EVENT, (event) => {
      const detail = event.detail ?? {};
      if (detail.status === "ready") {
        utils.updateMeetingStatus("active", "redux-ready");
      }
      utils.emit("google-meet-redux", "adapter-status", {
        eventId: `redux-status:${detail.status || "unknown"}:${Date.now()}`,
        state: detail.status || "unknown",
        firstReceiveTs: Date.now(),
        updatedAt: Date.now()
      });
    });

    document.documentElement.addEventListener(REDUX_ERROR_EVENT, (event) => {
      console.warn("[local-meet] page capture error", event.detail);
      utils.emit("google-meet-redux", "adapter-status", {
        eventId: `redux-error:${Date.now()}`,
        state: "error",
        message: event.detail?.message || "Unknown Redux capture error",
        firstReceiveTs: Date.now(),
        updatedAt: Date.now()
      });
    });
  }

  return {
    id: "google-meet-redux",
    supports: () => /meet\.google\.com$/.test(window.location.host),
    start
  };
}

function createDomObserverAdapter(utils) {
  const CAPTION_CONTAINER_SELECTORS = [
    '[data-tid="closed-caption-v2-window-wrapper"]',
    '[aria-live="assertive"]',
    '[aria-live="polite"]'
  ];
  const CAPTION_TEXT_SELECTORS = [
    '[data-self-name] span',
    '[data-language-code] span',
    '.bh44bd.VbkSUe'
  ];
  const seenKeys = new Set();
  let observer = null;
  let retryTimer = null;

  function speakerFromCaptionBlock(block) {
    const label = block.querySelector("[data-self-name]") || block.querySelector("[data-participant-id]");
    const name = utils.textFromNode(label);
    return {
      id: utils.slugify(name, "unknown-speaker"),
      name: name || "Unknown speaker"
    };
  }

  function captionTextFromBlock(block) {
    for (const selector of CAPTION_TEXT_SELECTORS) {
      const text = utils.textFromNode(block.querySelector(selector));
      if (text) return text;
    }

    const spans = Array.from(block.querySelectorAll("span"))
      .map((node) => utils.textFromNode(node))
      .filter(Boolean);

    if (spans.length <= 1) return spans[0] || "";
    return spans.slice(1).join(" ");
  }

  function emitCaption(block) {
    const speaker = speakerFromCaptionBlock(block);
    const caption = captionTextFromBlock(block);
    if (!caption) return;

    const baseSignature = `${speaker.id}|${caption}`;
    if (seenKeys.has(baseSignature)) return;
    seenKeys.add(baseSignature);

    const now = Date.now();
    utils.emit("dom-observer", "caption", {
      id: `${now}-${baseSignature}`,
      eventId: `dom:${baseSignature}:${now}`,
      dedupeSignature: baseSignature,
      caption,
      messageId: String(now),
      firstReceiveTs: now,
      endTs: now,
      updatedAt: now,
      language: null,
      signature: `${baseSignature}|${now}`,
      user: speaker
    });

    window.setTimeout(() => {
      seenKeys.delete(baseSignature);
    }, 15000);
  }

  function attach() {
    const container = CAPTION_CONTAINER_SELECTORS
      .map((selector) => document.querySelector(selector))
      .find(Boolean);
    if (!container) return false;

    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        mutation.addedNodes.forEach((node) => {
          if (!(node instanceof HTMLElement)) return;
          emitCaption(node);
          node.querySelectorAll("*").forEach((child) => {
            if (child instanceof HTMLElement) emitCaption(child);
          });
        });
      }
    });

    observer.observe(container, { childList: true, subtree: true, characterData: true });
    container.querySelectorAll("*").forEach((node) => {
      if (node instanceof HTMLElement) emitCaption(node);
    });
    return true;
  }

  function start() {
    const ready = attach();
    if (ready) {
      utils.emit("dom-observer", "adapter-status", {
        eventId: `dom-status:ready:${Date.now()}`,
        state: "ready",
        firstReceiveTs: Date.now(),
        updatedAt: Date.now()
      });
      return;
    }

    retryTimer = window.setInterval(() => {
      if (attach()) {
        window.clearInterval(retryTimer);
        retryTimer = null;
        utils.emit("dom-observer", "adapter-status", {
          eventId: `dom-status:ready:${Date.now()}`,
          state: "ready",
          firstReceiveTs: Date.now(),
          updatedAt: Date.now()
        });
      }
    }, RETRY_INTERVAL_MS);
  }

  return {
    id: "dom-observer",
    supports: () => /meet\.google\.com$/.test(window.location.host),
    start
  };
}

const runtime = createCaptureRuntime();
runtime.registerAdapter(createMeetReduxAdapter);
runtime.registerAdapter(createDomObserverAdapter);
runtime.start();
