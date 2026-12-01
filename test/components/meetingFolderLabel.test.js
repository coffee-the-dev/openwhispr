const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/components/meetingFolderLabel.ts");

const t = (key) =>
  ({
    "meetingNotification.folders.private": "Private",
    "notes.folders.defaults.meetings": "Réunions",
  })[key] ?? key;

const folder = (id, overrides = {}) => ({
  id,
  name: `Folder ${id}`,
  is_default: 0,
  space_id: 1,
  parent_folder_id: null,
  ...overrides,
});

const context = (folders) => ({
  spaces: [{ id: 1, kind: "private", name: "Personal" }],
  folders,
  defaultDestination: null,
  selectedDestination: null,
  recentDestinations: [],
  existingNote: null,
});

test("a private folder reads as Private / Folder", async () => {
  const { meetingFolderLabel } = await load();
  const meetings = folder(1, { name: "Meetings", is_default: 1 });

  assert.equal(meetingFolderLabel(context([meetings]), meetings, t), "Private / Réunions");
});

test("a subfolder names its parent", async () => {
  const { meetingFolderLabel } = await load();
  const meetings = folder(1, { name: "Meetings", is_default: 1 });
  const client = folder(2, { name: "Client A", parent_folder_id: 1 });
  const destinations = context([meetings, client]);

  assert.equal(meetingFolderLabel(destinations, client, t), "Private / Réunions / Client A");
});

test("a subfolder whose parent isn't a destination reads as top level", async () => {
  const { meetingFolderLabel } = await load();
  const orphan = folder(2, { name: "Client A", parent_folder_id: 1 });

  assert.equal(meetingFolderLabel(context([orphan]), orphan, t), "Private / Client A");
});

test("a location label without a folder names only Private", async () => {
  const { meetingLocationLabel } = await load();

  assert.equal(meetingLocationLabel(null, t), "Private");
  assert.equal(meetingLocationLabel("Client A", t), "Private / Client A");
});
