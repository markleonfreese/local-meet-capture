const STORAGE_KEY = "meetCaptureStore.v2";
// Chrome can deliver several messages before an asynchronous storage write
// finishes. Serialize read/modify/write operations within the worker.
let storeOperations = Promise.resolve();
function withStoreOperation(operation) {
  const result = storeOperations.then(operation);
  storeOperations = result.catch(() => {});
  return result;
}
const CAPTION_DEDUPE_POLICY = {
  sameSourceWindowMs: 1500,
  crossSourceWindowMs: 8000,
  repeatedUtteranceWindowMs: 15000,
  sourcePriority: {
    "google-meet-redux": 100,
    "dom-observer": 50
  }
};

async function getStore() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  return data[STORAGE_KEY] || { meetings: {}, meetingOrder: [] };
}

async function setStore(store) {
  await chrome.storage.local.set({ [STORAGE_KEY]: store });
}

function ensureMeeting(store, meetingId, meta = {}) {
  if (!store.meetings[meetingId]) {
    const now = new Date().toISOString();
    store.meetings[meetingId] = {
      id: meetingId,
      meetingCode: meta.meetingCode || meetingId,
      title: meta.title || meetingId,
      url: meta.url || "",
      source: "google-meet-redux",
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      endedAt: null,
      status: "active",
      segmentCount: 0,
      captions: [],
      chats: [],
      systemEvents: [],
      sources: {},
      participants: {},
      speakerProfiles: {},
      exportState: {
        pendingPrompt: false,
        lastExportedAt: null,
        lastEndReason: null
      }
    };
  }

  const meeting = store.meetings[meetingId];
  meeting.revision = (meeting.revision || 0) + 1;
  meeting.updatedAt = new Date().toISOString();
  if (meta.title) meeting.title = meta.title;
  if (meta.url) meeting.url = meta.url;
  if (meta.meetingCode) meeting.meetingCode = meta.meetingCode;
  return meeting;
}

function buildSpeakerKey(event) {
  const id = String(event.user?.id || "").trim();
  if (id) return `id:${id.toLowerCase()}`;
  const name = String(event.user?.name || "").trim().toLowerCase();
  return name ? `name:${name}` : "name:unknown-speaker";
}

function isMeaningfulSpeakerName(name) {
  const value = String(name || "").trim().toLowerCase();
  return Boolean(value) && !["unknown", "unknown speaker", "speaker", "participant"].includes(value);
}

function chooseBetterSpeakerName(currentName, nextName) {
  if (isMeaningfulSpeakerName(currentName) && !isMeaningfulSpeakerName(nextName)) {
    return currentName;
  }
  if (!isMeaningfulSpeakerName(currentName) && isMeaningfulSpeakerName(nextName)) {
    return nextName.trim();
  }
  if ((nextName || "").trim().length > (currentName || "").trim().length) {
    return nextName.trim();
  }
  return currentName?.trim() || nextName?.trim() || "Unknown speaker";
}

function canonicalizeSpeaker(meeting, event) {
  const speakerKey = buildSpeakerKey(event);
  const existing = meeting.speakerProfiles[speakerKey];
  const nextName = chooseBetterSpeakerName(existing?.displayName || "", event.user?.name || "");
  meeting.speakerProfiles[speakerKey] = {
    speakerKey,
    speakerId: event.user?.id || existing?.speakerId || speakerKey,
    displayName: nextName,
    aliases: Array.from(new Set([...(existing?.aliases || []), ...(event.user?.name ? [event.user.name] : [])]))
  };

  event.speakerKey = speakerKey;
  event.user = {
    ...(event.user || {}),
    id: meeting.speakerProfiles[speakerKey].speakerId,
    name: meeting.speakerProfiles[speakerKey].displayName
  };
}

function captionFingerprint(event) {
  const speakerId = String(event.user?.id || event.user?.name || "").trim().toLowerCase();
  const caption = String(event.caption || "").replace(/\s+/g, " ").trim().toLowerCase();
  return speakerId && caption ? `${speakerId}|${caption}` : null;
}

function sourcePriority(source) {
  return CAPTION_DEDUPE_POLICY.sourcePriority[source] || 0;
}

function findEquivalentCaption(existingCaptions, event) {
  const fingerprint = event.dedupeSignature || captionFingerprint(event);
  if (!fingerprint) {
    return null;
  }

  const eventTs = Number(event.firstReceiveTs || event.updatedAt || Date.now());
  const eventSource = String(event.source || "");

  return existingCaptions.find((item) => {
    const otherFingerprint = item.dedupeSignature || captionFingerprint(item);
    if (!otherFingerprint || otherFingerprint !== fingerprint) {
      return false;
    }

    const otherTs = Number(item.firstReceiveTs || item.updatedAt || 0);
    const sameSource = String(item.source || "") === eventSource;
    const windowMs = sameSource
      ? CAPTION_DEDUPE_POLICY.repeatedUtteranceWindowMs
      : CAPTION_DEDUPE_POLICY.crossSourceWindowMs;

    return Math.abs(eventTs - otherTs) <= windowMs;
  });
}

function shouldReplaceCaption(existingCaption, nextCaption) {
  const existingSource = String(existingCaption.source || "");
  const nextSource = String(nextCaption.source || "");
  const sameSource = existingSource === nextSource;
  if (sameSource) {
    const existingTs = Number(existingCaption.firstReceiveTs || existingCaption.updatedAt || 0);
    const nextTs = Number(nextCaption.firstReceiveTs || nextCaption.updatedAt || 0);
    return Math.abs(existingTs - nextTs) <= CAPTION_DEDUPE_POLICY.sameSourceWindowMs;
  }

  return sourcePriority(nextSource) > sourcePriority(existingSource);
}

function mergeCaption(existingCaption, nextCaption) {
  const preferNext = shouldReplaceCaption(existingCaption, nextCaption);
  return {
    ...existingCaption,
    ...nextCaption,
    source: preferNext ? nextCaption.source : existingCaption.source,
    user: preferNext ? nextCaption.user : existingCaption.user,
    speakerKey: existingCaption.speakerKey || nextCaption.speakerKey,
    firstReceiveTs: Math.min(
      Number(existingCaption.firstReceiveTs || Date.now()),
      Number(nextCaption.firstReceiveTs || Date.now())
    ),
    endTs: Math.max(
      Number(existingCaption.endTs || 0),
      Number(nextCaption.endTs || 0)
    ),
    updatedAt: Date.now(),
    dedupeSignature: existingCaption.dedupeSignature || nextCaption.dedupeSignature
  };
}

async function appendEvent(payload) {
  const store = await getStore();
  const meeting = ensureMeeting(store, payload.meetingId, payload.meta);
  const targetByKind = {
    caption: meeting.captions,
    chat: meeting.chats,
    "adapter-status": meeting.systemEvents
  };
  const target = targetByKind[payload.kind];

  if (!target) {
    return { ok: false, error: `Unsupported event kind: ${payload.kind}` };
  }

  const dedupeKey = payload.event.eventId;
  const exactDuplicate = target.find((item) => item.eventId === dedupeKey);
  const equivalentCaption =
    payload.kind === "caption" ? findEquivalentCaption(meeting.captions, payload.event) : null;

  if (!exactDuplicate && !equivalentCaption) {
    if (payload.kind === "caption") {
      canonicalizeSpeaker(meeting, payload.event);
      payload.event.dedupeSignature = payload.event.dedupeSignature || captionFingerprint(payload.event);
      meeting.segmentCount += 1;
    }
    target.push(payload.event);
  } else if (payload.kind === "caption" && equivalentCaption && shouldReplaceCaption(equivalentCaption, payload.event)) {
    canonicalizeSpeaker(meeting, payload.event);
    const merged = mergeCaption(equivalentCaption, payload.event);
    canonicalizeSpeaker(meeting, merged);
    const index = meeting.captions.findIndex((item) => item.eventId === equivalentCaption.eventId);
    if (index >= 0) {
      meeting.captions[index] = merged;
    }
  }

  if (payload.source) {
    meeting.sources[payload.source] = {
      id: payload.source,
      lastSeenAt: new Date().toISOString(),
      kinds: Array.from(new Set([...(meeting.sources[payload.source]?.kinds || []), payload.kind]))
    };
  }

  if (payload.event.user?.id) {
    meeting.participants[payload.event.user.id] = payload.event.user;
  }

  meeting.status = "active";
  meeting.endedAt = null;
  meeting.updatedAt = new Date().toISOString();
  store.meetingOrder = [meeting.id, ...store.meetingOrder.filter((id) => id !== meeting.id)];
  await setStore(store);

  return { ok: true, count: target.length, source: payload.source || null };
}

async function updateMeetingStatus(payload) {
  const store = await getStore();
  const meeting = ensureMeeting(store, payload.meetingId, payload.meta);
  meeting.status = payload.status || meeting.status;
  meeting.updatedAt = new Date().toISOString();

  if (meeting.status === "ended") {
    meeting.endedAt = payload.endedAt || new Date().toISOString();
    meeting.exportState.pendingPrompt = true;
    meeting.exportState.lastEndReason = payload.reason || null;
  } else {
    meeting.endedAt = null;
  }

  store.meetingOrder = [meeting.id, ...store.meetingOrder.filter((id) => id !== meeting.id)];
  await setStore(store);
  return meeting;
}

function escapeMarkdown(value) {
  return String(value ?? "")
    .replaceAll("\\", "\\\\")
    .replaceAll("*", "\\*")
    .replaceAll("_", "\\_")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll("`", "\\`");
}

function sanitizeFilename(filename) {
  return filename.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_");
}

function renderMeetingMarkdown(meeting) {
  const lines = [];
  const title = meeting.title || meeting.meetingCode || meeting.id;
  const speakerCount = Object.keys(meeting.speakerProfiles || {}).length;

  lines.push(`# ${title}`);
  lines.push("");
  lines.push(`- Meeting code: ${meeting.meetingCode || meeting.id}`);
  lines.push(`- Source: ${meeting.source}`);
  lines.push(`- Started: ${meeting.startedAt ? new Date(meeting.startedAt).toLocaleString() : "Not recorded"}`);
  lines.push(`- Ended: ${meeting.endedAt ? new Date(meeting.endedAt).toLocaleString() : "Still active"}`);
  lines.push(`- Segments: ${meeting.segmentCount || 0}`);
  lines.push(`- Speakers: ${speakerCount}`);
  if (meeting.url) lines.push(`- URL: ${meeting.url}`);
  if (meeting.exportState?.lastEndReason) lines.push(`- End reason: ${meeting.exportState.lastEndReason}`);
  lines.push("");
  lines.push("## Transcript");
  lines.push("");

  const sortedSegments = (meeting.captions || []).slice().sort((a, b) => a.firstReceiveTs - b.firstReceiveTs);
  if (!sortedSegments.length) {
    lines.push("_No transcript segments stored._");
    return lines.join("\n");
  }

  for (const segment of sortedSegments) {
    const speakerKey = segment.speakerKey || buildSpeakerKey(segment);
    const speakerName = meeting.speakerProfiles?.[speakerKey]?.displayName || segment.user?.name || "Unknown speaker";
    const timestamp = new Date(segment.firstReceiveTs || Date.now()).toLocaleTimeString();
    lines.push(`- **${escapeMarkdown(speakerName)}** [${timestamp}]: ${escapeMarkdown(segment.caption || "")}`);
  }

  return lines.join("\n");
}

async function getMeeting(meetingId) {
  const store = await getStore();
  const meeting = store.meetings[meetingId] || null;
  if (!meeting) return null;
  return {
    ...meeting,
    renderedMarkdown: renderMeetingMarkdown(meeting)
  };
}

async function getAllMeetings() {
  const store = await getStore();
  return store.meetingOrder
    .map((id) => store.meetings[id])
    .filter(Boolean)
    .map((meeting) => ({
      id: meeting.id,
      meetingCode: meeting.meetingCode,
      title: meeting.title,
      url: meeting.url,
      source: meeting.source,
      createdAt: meeting.createdAt,
      updatedAt: meeting.updatedAt,
      startedAt: meeting.startedAt,
      endedAt: meeting.endedAt,
      status: meeting.status,
      segmentCount: meeting.segmentCount,
      speakerCount: Object.keys(meeting.speakerProfiles || {}).length,
      exportPending: Boolean(meeting.exportState?.pendingPrompt),
      endReason: meeting.exportState?.lastEndReason || null
    }));
}

async function clearMeeting(meetingId) {
  const store = await getStore();
  delete store.meetings[meetingId];
  store.meetingOrder = store.meetingOrder.filter((id) => id !== meetingId);
  await setStore(store);
  return { ok: true };
}

async function clearAllMeetings() {
  await setStore({ meetings: {}, meetingOrder: [] });
  return { ok: true };
}

async function exportMeetingMarkdown(meetingId, options = {}) {
  const store = await withStoreOperation(getStore);
  const meeting = store.meetings[meetingId];
  if (!meeting) {
    throw new Error("Meeting not found");
  }

  const markdown = renderMeetingMarkdown(meeting);
  const filename = sanitizeFilename(`${meeting.title || meeting.meetingCode || meeting.id}.md`);
  const url = `data:text/markdown;charset=utf-8,${encodeURIComponent(markdown)}`;

  const downloadId = await chrome.downloads.download({
    url,
    filename,
    saveAs: options.saveAs !== false,
    conflictAction: "uniquify"
  });

  // A save dialog can stay open while new captions arrive. Re-read before
  // updating export metadata and never restore a meeting cleared meanwhile.
  await withStoreOperation(async () => {
    const latest = await getStore();
    const current = latest.meetings[meetingId];
    if (!current) return;
    if (current.revision === meeting.revision) current.exportState.pendingPrompt = false;
    current.exportState.lastExportedAt = new Date().toISOString();
    await setStore(latest);
  });
  return { downloadId, filename };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case "capture-event":
        sendResponse(await withStoreOperation(() => appendEvent(message.payload)));
        break;
      case "meeting-status":
        sendResponse(await withStoreOperation(() => updateMeetingStatus(message.payload)));
        break;
      case "get-meeting":
        sendResponse(await withStoreOperation(() => getMeeting(message.meetingId)));
        break;
      case "get-all-meetings":
        sendResponse(await withStoreOperation(getAllMeetings));
        break;
      case "clear-meeting":
        sendResponse(await withStoreOperation(() => clearMeeting(message.meetingId)));
        break;
      case "clear-all-meetings":
        sendResponse(await withStoreOperation(clearAllMeetings));
        break;
      case "export-meeting-markdown":
        sendResponse(await exportMeetingMarkdown(message.meetingId, message.options));
        break;
      default:
        sendResponse({ ok: false, error: "Unknown message type" });
    }
  })().catch((error) => {
    sendResponse({ ok: false, error: error.message });
  });

  return true;
});
