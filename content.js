const RETRY_INTERVAL_MS = 1500;

function meetingIdFromLocation() {
  return window.location.pathname.replace(/^\/+/, "") || "unknown-meeting";
}

function buildMeta() {
  return {
    title: document.title.replace(/\s+-\s+Google Meet$/i, "").trim(),
    url: window.location.href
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

  function registerAdapter(factory) {
    const adapter = factory({
      emit,
      meetingIdFromLocation,
      buildMeta,
      textFromNode,
      slugify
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

  const CHAT_CONTAINER_SELECTORS = [
    '[aria-label*="in-call messages" i]',
    '[aria-label*="chat" i][role="list"]',
    '[aria-live="polite"][role="log"]'
  ];

  const CHAT_ITEM_SELECTORS = [
    '[role="listitem"]',
    '[data-message-id]'
  ];

  const seenCaptionKeys = new Set();
  const seenChatKeys = new Set();
  const observers = [];
  let retryTimer = null;

  function makeEventId(prefix, speakerId, text) {
    return `${prefix}:${speakerId}:${text}`;
  }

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

  function captureCaptionBlock(block) {
    const speaker = speakerFromCaptionBlock(block);
    const caption = captionTextFromBlock(block);
    if (!caption) return;

    const eventId = makeEventId("caption", speaker.id, caption);
    if (seenCaptionKeys.has(eventId)) return;
    seenCaptionKeys.add(eventId);

    const now = Date.now();
    utils.emit("dom-observer", "caption", {
      eventId,
      messageId: `${now}`,
      firstReceiveTs: now,
      endTs: now,
      updatedAt: now,
      caption,
      user: speaker
    });
  }

  function findAuthorAndMessage(item) {
    const textNodes = Array.from(item.querySelectorAll("*"))
      .map((node) => utils.textFromNode(node))
      .filter(Boolean);

    if (textNodes.length === 0) return null;
    const [author, ...rest] = textNodes;
    const message = rest.join(" ").trim();
    if (!message) return null;

    return { author, message };
  }

  function captureChatItem(item) {
    const parsed = findAuthorAndMessage(item);
    if (!parsed) return;

    const eventId = makeEventId("chat", utils.slugify(parsed.author, "unknown-user"), parsed.message);
    if (seenChatKeys.has(eventId)) return;
    seenChatKeys.add(eventId);

    const now = Date.now();
    utils.emit("dom-observer", "chat", {
      eventId,
      messageId: `${now}`,
      firstReceiveTs: now,
      updatedAt: now,
      message: parsed.message,
      user: {
        id: utils.slugify(parsed.author, "unknown-user"),
        name: parsed.author
      }
    });
  }

  function bindObserver(container, onNode) {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        mutation.addedNodes.forEach((node) => {
          if (!(node instanceof HTMLElement)) return;
          onNode(node);
          node.querySelectorAll("*").forEach((child) => {
            if (child instanceof HTMLElement) onNode(child);
          });
        });
      }
    });

    observer.observe(container, { childList: true, subtree: true });
    observers.push(observer);
  }

  function attachCaptionObserver() {
    const container = CAPTION_CONTAINER_SELECTORS
      .map((selector) => document.querySelector(selector))
      .find(Boolean);

    if (!container) return false;

    bindObserver(container, captureCaptionBlock);
    container.querySelectorAll("*").forEach((node) => {
      if (node instanceof HTMLElement) captureCaptionBlock(node);
    });

    return true;
  }

  function attachChatObserver() {
    const container = CHAT_CONTAINER_SELECTORS
      .map((selector) => document.querySelector(selector))
      .find(Boolean);

    if (!container) return false;

    bindObserver(container, (node) => {
      const items = CHAT_ITEM_SELECTORS.flatMap((selector) =>
        node.matches(selector) ? [node] : Array.from(node.querySelectorAll(selector))
      );

      items.forEach((item) => {
        if (item instanceof HTMLElement) captureChatItem(item);
      });
    });

    CHAT_ITEM_SELECTORS.forEach((selector) => {
      container.querySelectorAll(selector).forEach((item) => {
        if (item instanceof HTMLElement) captureChatItem(item);
      });
    });

    return true;
  }

  function start() {
    let captionReady = attachCaptionObserver();
    let chatReady = attachChatObserver();

    if (captionReady && chatReady) return;

    retryTimer = window.setInterval(() => {
      if (!captionReady) captionReady = attachCaptionObserver();
      if (!chatReady) chatReady = attachChatObserver();
      if (captionReady && chatReady && retryTimer) {
        window.clearInterval(retryTimer);
        retryTimer = null;
      }
    }, RETRY_INTERVAL_MS);
  }

  return {
    id: "dom-observer",
    supports: () => /meet\.google\.com$/.test(window.location.host),
    start
  };
}

function createMeetProtocolStubAdapter(utils) {
  function start() {
    utils.emit("meet-protocol-stub", "adapter-status", {
      eventId: `adapter-status:${Date.now()}`,
      state: "available",
      message:
        "Protocol adapter stub loaded. Replace this with a data-channel/XHR parser when you are ready."
    });
  }

  return {
    id: "meet-protocol-stub",
    supports: () => /meet\.google\.com$/.test(window.location.host),
    start
  };
}

const runtime = createCaptureRuntime();
runtime.registerAdapter(createDomObserverAdapter);
runtime.registerAdapter(createMeetProtocolStubAdapter);
runtime.start();
