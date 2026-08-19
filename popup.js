async function getCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function meetingIdFromTab(tab) {
  try {
    const url = new URL(tab.url);
    return url.pathname.replace(/^\/+/, "") || null;
  } catch {
    return null;
  }
}

function formatTime(ts) {
  return new Date(ts).toLocaleString();
}

function renderSummary(container, meeting) {
  if (!meeting) {
    container.innerHTML = '<div class="card muted">Open a Google Meet tab to inspect locally captured captions and chat.</div>';
    return;
  }

  container.innerHTML = `
    <div class="card">
      <strong>${meeting.title || meeting.id}</strong><br />
      <span class="muted">${meeting.id}</span><br />
      <span class="muted">Updated ${formatTime(meeting.updatedAt)}</span><br />
      <span class="muted">${meeting.captions.length} captions, ${meeting.chats.length} chat messages</span><br />
      <span class="muted">${Object.keys(meeting.sources || {}).length} active sources</span>
    </div>
  `;
}

function renderEvents(container, meeting) {
  if (!meeting) {
    container.innerHTML = "";
    return;
  }

  const events = [
    ...meeting.captions.map((event) => ({ type: "caption", ts: event.firstReceiveTs, event })),
    ...meeting.chats.map((event) => ({ type: "chat", ts: event.firstReceiveTs, event })),
    ...((meeting.systemEvents || []).map((event) => ({
      type: "system",
      ts: event.firstReceiveTs || Date.now(),
      event
    })))
  ].sort((a, b) => b.ts - a.ts);

  container.innerHTML = events.slice(0, 50).map(({ type, event }) => `
    <div class="card">
      <div class="event-type">${type}</div>
      <div class="muted">${event.user?.name || event.source || "Unknown"} • ${formatTime(event.firstReceiveTs || event.updatedAt || Date.now())}</div>
      <div class="event-body">${event.caption || event.message || event.state || ""}</div>
    </div>
  `).join("");
}

async function loadMeeting() {
  const tab = await getCurrentTab();
  const meetingId = meetingIdFromTab(tab);
  const meeting = meetingId
    ? await chrome.runtime.sendMessage({ type: "get-meeting", meetingId })
    : null;

  renderSummary(document.getElementById("summary"), meeting);
  renderEvents(document.getElementById("events"), meeting);

  return { tab, meetingId, meeting };
}

function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

document.getElementById("refreshBtn").addEventListener("click", loadMeeting);

document.getElementById("exportBtn").addEventListener("click", async () => {
  const { meetingId, meeting } = await loadMeeting();
  if (!meetingId || !meeting) return;
  downloadJson(`${meetingId}.json`, meeting);
});

document.getElementById("clearBtn").addEventListener("click", async () => {
  const { meetingId } = await loadMeeting();
  if (!meetingId) return;
  await chrome.runtime.sendMessage({ type: "clear-meeting", meetingId });
  await loadMeeting();
});

loadMeeting();
