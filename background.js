const STORAGE_KEY = "meetCaptureStore";

async function getStore() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  return data[STORAGE_KEY] || { meetings: {} };
}

async function setStore(store) {
  await chrome.storage.local.set({ [STORAGE_KEY]: store });
}

function ensureMeeting(store, meetingId, meta = {}) {
  if (!store.meetings[meetingId]) {
    store.meetings[meetingId] = {
      id: meetingId,
      title: meta.title || meetingId,
      url: meta.url || "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      captions: [],
      chats: [],
      systemEvents: [],
      sources: {},
      participants: {}
    };
  }

  const meeting = store.meetings[meetingId];
  meeting.updatedAt = Date.now();
  if (meta.title) meeting.title = meta.title;
  if (meta.url) meeting.url = meta.url;
  return meeting;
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
  const alreadySeen = target.some((item) => item.eventId === dedupeKey);
  if (!alreadySeen) {
    target.push(payload.event);
  }

  if (payload.source) {
    meeting.sources[payload.source] = {
      id: payload.source,
      lastSeenAt: Date.now(),
      kinds: Array.from(
        new Set([
          ...(meeting.sources[payload.source]?.kinds || []),
          payload.kind
        ])
      )
    };
  }

  if (payload.event.user?.id) {
    meeting.participants[payload.event.user.id] = payload.event.user;
  }

  await setStore(store);
  return {
    ok: true,
    count: target.length,
    source: payload.source || null
  };
}

async function getMeeting(meetingId) {
  const store = await getStore();
  return store.meetings[meetingId] || null;
}

async function getAllMeetings() {
  const store = await getStore();
  return Object.values(store.meetings).sort((a, b) => b.updatedAt - a.updatedAt);
}

async function clearMeeting(meetingId) {
  const store = await getStore();
  delete store.meetings[meetingId];
  await setStore(store);
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case "capture-event":
        sendResponse(await appendEvent(message.payload));
        break;
      case "get-meeting":
        sendResponse(await getMeeting(message.meetingId));
        break;
      case "get-all-meetings":
        sendResponse(await getAllMeetings());
        break;
      case "clear-meeting":
        sendResponse(await clearMeeting(message.meetingId));
        break;
      case "export-meeting": {
        const meeting = await getMeeting(message.meetingId);
        sendResponse(meeting);
        break;
      }
      default:
        sendResponse({ ok: false, error: "Unknown message type" });
    }
  })().catch((error) => {
    sendResponse({ ok: false, error: error.message });
  });

  return true;
});
