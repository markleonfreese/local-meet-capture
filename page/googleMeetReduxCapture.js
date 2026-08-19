(function bootstrapLocalMeetReduxCapture() {
  if (window.__LOCAL_MEET_REDUX_CAPTURE__) {
    return;
  }

  window.__LOCAL_MEET_REDUX_CAPTURE__ = true;

  const CAPTION_EVENT = "local-meet:caption";
  const STATUS_EVENT = "local-meet:status";
  const ERROR_EVENT = "local-meet:error";
  const seenSignatures = new Set();
  const lastEntryState = new Map();
  let unsubscribe = null;

  dispatchStatus({ status: "booting" });
  attemptAttach();

  function attemptAttach() {
    const intervalId = window.setInterval(() => {
      const store = getReduxStore();
      if (!store) {
        return;
      }

      window.clearInterval(intervalId);
      attachToStore(store);
      dispatchStatus({ status: "ready" });
    }, 1000);

    window.setTimeout(() => {
      const store = getReduxStore();
      if (!store) {
        dispatchStatus({ status: "store-unavailable" });
      }
    }, 10000);
  }

  function getReduxStore() {
    try {
      if (typeof window.wcCTX !== "function") {
        return null;
      }

      const context = window.wcCTX();
      return context?.reduxStore ?? null;
    } catch (error) {
      dispatchError(error);
      return null;
    }
  }

  function attachToStore(store) {
    if (unsubscribe) {
      unsubscribe();
    }

    let lastMessageMap = null;

    unsubscribe = store.subscribe(() => {
      try {
        const state = store.getState?.();
        const nextMessageMap = state?.newLiveTranscription?.newLTMessage;
        if (!nextMessageMap || typeof nextMessageMap !== "object") {
          return;
        }

        if (nextMessageMap === lastMessageMap) {
          return;
        }

        for (const [entryId, entryValue] of Object.entries(nextMessageMap)) {
          const snapshot = safeStringify(entryValue);
          if (lastEntryState.get(entryId) === snapshot) {
            continue;
          }

          lastEntryState.set(entryId, snapshot);
          const segment = normalizeTranscriptEntry(entryId, entryValue);
          if (!segment || !segment.text) {
            continue;
          }

          if (seenSignatures.has(segment.signature)) {
            continue;
          }

          seenSignatures.add(segment.signature);
          dispatchCaption(segment);
        }

        lastMessageMap = nextMessageMap;
      } catch (error) {
        dispatchError(error);
      }
    });
  }

  function normalizeTranscriptEntry(entryId, entryValue) {
    if (!entryValue || typeof entryValue !== "object") {
      return null;
    }

    const text =
      findBestString(entryValue, ["caption", "text", "transcript", "displayText", "utterance", "content"]) ?? "";
    const speakerName =
      findBestString(entryValue, ["speakerName", "userName", "fullName", "participantName", "name"]) ?? "Unknown speaker";
    const speakerId =
      findBestString(entryValue, ["deviceId", "speakerId", "participantId", "userId", "id"]) ?? speakerName;
    const timestamp =
      findBestNumber(entryValue, ["timestamp", "createdAt", "updatedAt", "startTime", "time"]) ?? Date.now();
    const language =
      findBestString(entryValue, ["language", "languageCode", "locale"]) ?? null;

    const normalizedText = normalizeText(text);
    if (!normalizedText) {
      return null;
    }

    const signature = `${speakerId}|${normalizedText}|${timestamp}`;

    return {
      id: entryId,
      text: normalizedText,
      speakerName: speakerName.trim(),
      speakerId: speakerId.trim(),
      timestamp,
      language,
      signature,
      source: "google-meet-redux"
    };
  }

  function normalizeText(value) {
    return String(value).replace(/\s+/g, " ").trim();
  }

  function findBestString(root, preferredKeys) {
    for (const key of preferredKeys) {
      const direct = findValueByKey(root, key);
      if (typeof direct === "string" && direct.trim()) {
        return direct;
      }
    }

    const fallbackStrings = collectStrings(root).filter((value) => value.trim().length > 2);
    return fallbackStrings.sort((left, right) => right.length - left.length)[0] ?? null;
  }

  function findBestNumber(root, preferredKeys) {
    for (const key of preferredKeys) {
      const direct = findValueByKey(root, key);
      if (typeof direct === "number" && Number.isFinite(direct)) {
        return direct;
      }
      if (typeof direct === "string" && /^\d{10,}$/.test(direct)) {
        return Number(direct);
      }
    }

    return null;
  }

  function findValueByKey(root, wantedKey) {
    const queue = [root];
    const visited = new WeakSet();

    while (queue.length) {
      const current = queue.shift();
      if (!current || typeof current !== "object") {
        continue;
      }

      if (visited.has(current)) {
        continue;
      }

      visited.add(current);

      for (const [key, value] of Object.entries(current)) {
        if (key.toLowerCase() === wantedKey.toLowerCase()) {
          return value;
        }

        if (value && typeof value === "object") {
          queue.push(value);
        }
      }
    }

    return null;
  }

  function collectStrings(root) {
    const values = [];
    const queue = [root];
    const visited = new WeakSet();

    while (queue.length) {
      const current = queue.shift();
      if (!current || typeof current !== "object") {
        continue;
      }

      if (visited.has(current)) {
        continue;
      }

      visited.add(current);

      for (const value of Object.values(current)) {
        if (typeof value === "string") {
          values.push(value);
        } else if (value && typeof value === "object") {
          queue.push(value);
        }
      }
    }

    return values;
  }

  function safeStringify(value) {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  function dispatchCaption(detail) {
    document.documentElement.dispatchEvent(new CustomEvent(CAPTION_EVENT, { detail }));
  }

  function dispatchStatus(detail) {
    document.documentElement.dispatchEvent(new CustomEvent(STATUS_EVENT, { detail }));
  }

  function dispatchError(error) {
    document.documentElement.dispatchEvent(
      new CustomEvent(ERROR_EVENT, {
        detail: {
          message: error?.message || String(error)
        }
      })
    );
  }
})();
