async function getCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function meetingIdFromTab(tab) {
  try {
    const url = new URL(tab.url);
    const match = url.pathname.match(/\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:\/|$)/i);
    return match?.[1] || url.pathname.replace(/^\/+/, "") || null;
  } catch {
    return null;
  }
}

function formatTime(ts) {
  return ts ? new Date(ts).toLocaleString() : "Not recorded";
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderSummary(container, meeting) {
  if (!meeting) {
    container.innerHTML = '<div class="card muted">Open a Google Meet tab with captions enabled to inspect the stored transcript.</div>';
    return;
  }

  container.innerHTML = `
    <div class="card">
      <strong>${escapeHtml(meeting.title || meeting.id)}</strong><br />
      <span class="muted">${escapeHtml(meeting.meetingCode || meeting.id)}</span><br />
      <span class="muted">Status: ${escapeHtml(meeting.status || "unknown")}</span><br />
      <span class="muted">Started ${escapeHtml(formatTime(meeting.startedAt))}</span><br />
      <span class="muted">${meeting.segmentCount || meeting.captions.length} transcript segments, ${Object.keys(meeting.sources || {}).length} active sources</span><br />
      <span class="muted">${meeting.exportState?.pendingPrompt ? "Markdown save pending" : "Markdown current"}</span>
    </div>
  `;
}

function renderEvents(container, meeting) {
  if (!meeting) {
    container.innerHTML = "";
    return;
  }

  const events = [
    ...(meeting.captions || []).map((event) => ({ type: "caption", ts: event.firstReceiveTs, event })),
    ...(meeting.chats || []).map((event) => ({ type: "chat", ts: event.firstReceiveTs, event })),
    ...((meeting.systemEvents || []).map((event) => ({
      type: "system",
      ts: event.firstReceiveTs || Date.now(),
      event
    })))
  ].sort((a, b) => b.ts - a.ts);

  container.innerHTML = events.slice(0, 50).map(({ type, event }) => `
    <div class="card">
      <div class="event-type">${escapeHtml(type)}</div>
      <div class="muted">${escapeHtml(event.user?.name || event.source || "Unknown")} • ${escapeHtml(formatTime(event.firstReceiveTs || event.updatedAt || Date.now()))}</div>
      <div class="event-body">${escapeHtml(event.caption || event.message || event.state || "")}</div>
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

document.getElementById("exportMarkdownBtn").addEventListener("click", async () => {
  const { meetingId } = await loadMeeting();
  if (!meetingId) return;
  await chrome.runtime.sendMessage({
    type: "export-meeting-markdown",
    meetingId,
    options: { saveAs: true }
  });
  await loadMeeting();
});

document.getElementById("exportJsonBtn").addEventListener("click", async () => {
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
