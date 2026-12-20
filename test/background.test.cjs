const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

function worker() {
  let data = {};
  let listener;
  let failNextWrite = false;
  let completeDownload;
  const chrome = {
    storage: { local: {
      async get(key) {
        const snapshot = structuredClone(data[key]);
        await new Promise(resolve => setImmediate(resolve));
        return { [key]: snapshot };
      },
      async set(value) {
        await new Promise(resolve => setImmediate(resolve));
        if (failNextWrite) { failNextWrite = false; throw Error("synthetic write failure"); }
        Object.assign(data, structuredClone(value));
      }
    } },
    downloads: { download: () => new Promise(resolve => { completeDownload = resolve; }) },
    runtime: { onMessage: { addListener(fn) { listener = fn; } } }
  };
  vm.runInNewContext(readFileSync(new URL("../background.js", `file://${__filename}`), "utf8"), {
    chrome, Date, Promise, encodeURIComponent
  });
  return {
    send(message) { return new Promise(resolve => listener(message, {}, resolve)); },
    failWrite() { failNextWrite = true; },
    finishDownload() { completeDownload(42); },
    downloadReady() { return Boolean(completeDownload); }
  };
}

function capture(kind, id) {
  return { type: "capture-event", payload: {
    meetingId: "abc-defg-hij", kind, source: "test",
    event: { eventId: id, firstReceiveTs: 1000, caption: id, message: id,
      user: { id: "speaker", name: "Synthetic" } }
  } };
}

test("simultaneous captions and chats survive read-modify-write", async () => {
  const w = worker();
  const results = await Promise.all([
    w.send(capture("caption", "one")), w.send(capture("chat", "chat")),
    w.send(capture("caption", "two"))
  ]);
  assert.ok(results.every(r => r.ok));
  const meeting = await w.send({ type: "get-meeting", meetingId: "abc-defg-hij" });
  assert.deepEqual(Array.from(meeting.captions, x => x.eventId), ["one", "two"]);
  assert.deepEqual(Array.from(meeting.chats, x => x.eventId), ["chat"]);
});

test("a failed write does not poison subsequent capture", async () => {
  const w = worker();
  w.failWrite();
  const [failed, next] = await Promise.all([
    w.send(capture("caption", "failed")), w.send(capture("caption", "next"))
  ]);
  assert.equal(failed.ok, false);
  assert.equal(next.ok, true);
  const meeting = await w.send({ type: "get-meeting", meetingId: "abc-defg-hij" });
  assert.equal(meeting.captions[0].eventId, "next");
});

test("a pending export does not block capture or resurrect cleared meetings", async () => {
  const w = worker();
  await w.send(capture("caption", "first"));
  const exporting = w.send({ type: "export-meeting-markdown", meetingId: "abc-defg-hij" });
  while (!w.downloadReady()) await new Promise(resolve => setImmediate(resolve));
  await w.send(capture("caption", "second"));
  await w.send({ type: "clear-meeting", meetingId: "abc-defg-hij" });
  w.finishDownload();
  assert.equal((await exporting).downloadId, 42);
  assert.equal(await w.send({ type: "get-meeting", meetingId: "abc-defg-hij" }), null);
});
