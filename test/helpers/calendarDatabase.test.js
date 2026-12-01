const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-calendar-db-"));
const originalLoad = Module._load;

Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: {
        getPath: () => userDataDir,
        getAppPath: () => process.cwd(),
        isReady: () => false,
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

process.env.NODE_ENV = "test";

const DatabaseManager = require("../../src/helpers/database.js");

function isNativeBindingUnavailable(error) {
  const message = String(error?.message || error);
  return (
    message.includes("NODE_MODULE_VERSION") ||
    message.includes("Could not locate the bindings file")
  );
}

function createDb(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-calendar-db-"));
  try {
    return new DatabaseManager();
  } catch (error) {
    if (isNativeBindingUnavailable(error)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return null;
    }
    throw error;
  }
}

function appleEvent(id, overrides = {}) {
  return {
    id,
    calendar_id: "apple-calendar",
    provider: "apple",
    summary: id,
    start_time: "2026-07-20T10:00:00Z",
    end_time: "2026-07-20T11:00:00Z",
    is_all_day: false,
    status: "confirmed",
    ...overrides,
  };
}

test("Apple snapshots retain events referenced by meeting notes", (t) => {
  const db = createDb(t);
  if (!db) return;

  db.upsertCalendarEvents([appleEvent("linked-event"), appleEvent("unlinked-event")]);
  const note = db.saveNote("Linked meeting", "", "meeting").note;
  db.updateNote(note.id, { calendar_event_id: "linked-event" });

  db.replaceAppleCalendarEvents([]);

  assert.equal(db.getCalendarEventById("linked-event")?.summary, "linked-event");
  assert.equal(db.getCalendarEventById("unlinked-event"), null);
  db.db.close();
});

test("tentative Apple events remain visible in upcoming meetings", (t) => {
  const db = createDb(t);
  if (!db) return;

  const now = Date.now();
  db.upsertCalendarEvents([
    appleEvent("tentative-event", {
      start_time: new Date(now + 5 * 60_000).toISOString(),
      end_time: new Date(now + 35 * 60_000).toISOString(),
      status: "tentative",
    }),
  ]);

  const events = db.getUpcomingEvents(15);
  assert.equal(
    events.some((event) => event.id === "tentative-event"),
    true
  );
  db.db.close();
});

function insertAppleCalendar(db, id) {
  db.db.prepare("INSERT INTO apple_calendars (id, title) VALUES (?, ?)").run(id, id);
}

test("calendar availability fields are persisted with events", (t) => {
  const db = createDb(t);
  if (!db) return;

  db.upsertCalendarEvents([
    appleEvent("free-declined", {
      availability_status: "free",
      self_response_status: "declined",
    }),
  ]);

  const event = db.getCalendarEventById("free-declined");
  assert.equal(event.availability_status, "free");
  assert.equal(event.self_response_status, "declined");
  db.db.close();
});

test("availability range query uses overlap boundaries and known calendars", (t) => {
  const db = createDb(t);
  if (!db) return;
  insertAppleCalendar(db, "apple-calendar");

  db.upsertCalendarEvents([
    appleEvent("ends-at-start", {
      start_time: "2026-07-22T09:00:00Z",
      end_time: "2026-07-22T10:00:00Z",
    }),
    appleEvent("overlaps", {
      start_time: "2026-07-22T09:30:00Z",
      end_time: "2026-07-22T10:30:00Z",
    }),
    appleEvent("removed-calendar", {
      calendar_id: "gone-calendar",
      start_time: "2026-07-22T10:15:00Z",
      end_time: "2026-07-22T10:45:00Z",
    }),
  ]);

  const events = db.getCalendarEventsInRange("2026-07-22T10:00:00Z", "2026-07-22T11:00:00Z", [
    "apple",
  ]);
  assert.deepEqual(
    events.map((event) => event.id),
    ["overlaps"]
  );
  db.db.close();
});

test("availability range query treats date-only all-day events as local dates", (t) => {
  const db = createDb(t);
  if (!db) return;
  insertAppleCalendar(db, "apple-calendar");
  db.upsertCalendarEvents([
    appleEvent("all-day", {
      start_time: "2026-07-22",
      end_time: "2026-07-23",
      is_all_day: true,
    }),
  ]);

  const events = db.getCalendarEventsInRange(
    new Date(2026, 6, 22, 9).toISOString(),
    new Date(2026, 6, 22, 18).toISOString(),
    ["apple"]
  );
  assert.deepEqual(
    events.map((event) => event.id),
    ["all-day"]
  );
  db.db.close();
});

test("reopening drops Google and Microsoft calendar data", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.db.exec(`
    CREATE TABLE google_calendar_tokens (id INTEGER PRIMARY KEY, refresh_token TEXT);
    CREATE TABLE microsoft_calendars (id TEXT PRIMARY KEY);
  `);
  db.upsertCalendarEvents([
    appleEvent("apple-event"),
    appleEvent("google-event", { provider: "google", calendar_id: "google-calendar" }),
    appleEvent("microsoft-event", { provider: "microsoft", calendar_id: "ms-calendar" }),
  ]);
  db.db.close();

  const reopened = new DatabaseManager();
  const tables = reopened.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?")
    .all("%_calendar%")
    .map((row) => row.name);
  assert.equal(tables.includes("google_calendar_tokens"), false);
  assert.equal(tables.includes("microsoft_calendars"), false);
  assert.equal(reopened.getCalendarEventById("apple-event")?.summary, "apple-event");
  assert.equal(reopened.getCalendarEventById("google-event"), null);
  assert.equal(reopened.getCalendarEventById("microsoft-event"), null);
  reopened.db.close();
});

test("only self-declined schedule rows are hidden, and reacceptance restores them", (t) => {
  const db = createDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  const now = Date.now();
  const make = (id, response) =>
    appleEvent(id, {
      start_time: new Date(now - 5 * 60_000).toISOString(),
      end_time: new Date(now + 30 * 60_000).toISOString(),
      self_response_status: response,
    });
  const declined = make("declined", "declined");
  db.upsertCalendarEvents([
    declined,
    ...["accepted", "tentative", "needsAction", "unknown"].map((response) =>
      make(response, response)
    ),
  ]);
  const note = db.saveNote("Declined meeting notes", "Keep", "meeting").note;
  db.updateNote(note.id, { calendar_event_id: "declined" });
  const expected = ["accepted", "needsAction", "tentative", "unknown"];
  for (const events of [db.getUpcomingEvents(60), db.getActiveEvents()]) {
    assert.deepEqual(events.map((e) => e.id).sort(), expected);
  }
  assert.equal(
    db.db.prepare("SELECT calendar_event_id FROM notes WHERE id=?").get(note.id).calendar_event_id,
    "declined"
  );
  db.upsertCalendarEvents([{ ...declined, self_response_status: "accepted" }]);
  assert.ok(db.getUpcomingEvents(60).some((e) => e.id === "declined"));
  assert.ok(db.getActiveEvents().some((e) => e.id === "declined"));
});

function insertAppleCalendarWithColor(db, id, color = null) {
  db.db
    .prepare("INSERT INTO apple_calendars (id, title, color) VALUES (?, ?, ?)")
    .run(id, id, color);
}

test("linkable events cover selected calendars and skip cancelled and declined ones", (t) => {
  const db = createDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  insertAppleCalendar(db, "apple-calendar");
  db.upsertCalendarEvents([
    appleEvent("tentative", {
      start_time: "2026-07-22T12:00:00Z",
      end_time: "2026-07-22T13:00:00Z",
      status: "tentative",
    }),
    appleEvent("confirmed"),
    appleEvent("cancelled", { status: "cancelled" }),
    appleEvent("declined", { self_response_status: "declined" }),
    appleEvent("hidden", { calendar_id: "unselected-calendar" }),
  ]);

  assert.deepEqual(
    db
      .getLinkableCalendarEvents()
      .map((event) => event.id)
      .sort(),
    ["confirmed", "tentative"]
  );
});

test("linkable events carry their calendar's colour only when it is a hex colour", (t) => {
  const db = createDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  insertAppleCalendarWithColor(db, "colored", "#FF0000");
  insertAppleCalendarWithColor(db, "plain", "auto");
  db.upsertCalendarEvents([
    appleEvent("colored-event", { calendar_id: "colored" }),
    appleEvent("plain-event", { calendar_id: "plain", summary: "Other" }),
  ]);

  const colors = Object.fromEntries(
    db.getLinkableCalendarEvents().map((event) => [event.id, event.calendar_color])
  );
  assert.deepEqual(colors, { "colored-event": "#FF0000", "plain-event": null });
});

test("linkable events leave out old rows kept only for the notes that link them", (t) => {
  const db = createDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  insertAppleCalendar(db, "apple-calendar");
  const at = (daysAgo) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  db.upsertCalendarEvents([
    appleEvent("recent", { start_time: at(2), end_time: at(1.9) }),
    appleEvent("old-linked", { start_time: at(30), end_time: at(29.9) }),
  ]);
  const note = db.saveNote("Old meeting", "", "meeting").note;
  db.updateNote(note.id, { calendar_event_id: "old-linked" });

  assert.deepEqual(
    db.getLinkableCalendarEvents({ endsAfter: at(4) }).map((event) => event.id),
    ["recent"]
  );
  assert.equal(db.getCalendarEventById("old-linked")?.id, "old-linked", "the row itself stays");
  assert.equal(db.getOwnNoteByCalendarEventId(""), null, "an unlinked note never matches");
});

const localDate = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const localDay = (offset) => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
};

test("the assistant's upcoming events add all-day ones on the local days its window touches", (t) => {
  const db = createDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  const allDay = (id, first, after) =>
    appleEvent(id, {
      start_time: localDate(localDay(first)),
      end_time: localDate(localDay(after)),
      is_all_day: true,
    });
  db.upsertCalendarEvents([
    allDay("yesterday", -1, 0),
    allDay("today", 0, 1),
    allDay("all-week", -2, 5),
    allDay("in-three-days", 3, 4),
    allDay("in-ten-days", 10, 11),
    // Calendar.app writes local midnights as instants.
    appleEvent("apple-tomorrow", {
      start_time: localDay(1).toISOString(),
      end_time: localDay(2).toISOString(),
      is_all_day: true,
    }),
  ]);
  const ids = (events) => events.map((event) => event.id).sort();

  assert.deepEqual(
    ids(db.getUpcomingEvents(10080)),
    [],
    "reminders and the meeting list skip them"
  );
  assert.deepEqual(ids(db.getUpcomingEvents(10080, { includeAllDay: true })), [
    "all-week",
    "apple-tomorrow",
    "in-three-days",
    "today",
  ]);
});

test("today's window, rounded up past midnight as the calendar tool does, keeps tomorrow's all-day events out", (t) => {
  const db = createDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  db.upsertCalendarEvents(
    [0, 1].map((offset) =>
      appleEvent(offset === 0 ? "today" : "tomorrow", {
        start_time: localDate(localDay(offset)),
        end_time: localDate(localDay(offset + 1)),
        is_all_day: true,
      })
    )
  );
  const now = new Date();
  const endOfToday = new Date(now);
  endOfToday.setHours(23, 59, 59, 999);
  const today = Math.max(1, Math.ceil((endOfToday.getTime() - now.getTime()) / 60000));
  const ids = (events) => events.map((event) => event.id).sort();

  assert.deepEqual(ids(db.getUpcomingEvents(today, { includeAllDay: true })), ["today"]);
  assert.deepEqual(ids(db.getUpcomingEvents(today + 1440, { includeAllDay: true })), [
    "today",
    "tomorrow",
  ]);
});
