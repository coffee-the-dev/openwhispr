const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// The real folder handler closures over a real DatabaseManager and the real
// note files mirror (noteFilesSync over markdownMirror). The mirror keeps one
// directory per folder, named after it (a subfolder's name is unique per space),
// and a subfolder's notes and the user's files follow it through renames,
// re-parenting and deletes.
const { createDb } = require("./harness/db.js");
const { getUserDataDir, setUserDataDir } = require("./harness/electronStub.js");
const { MarkdownMirror } = require("../../src/helpers/markdownMirror");
const { NoteFilesSync } = require("../../src/helpers/noteFilesSync");
const format = require("../../src/helpers/noteExportFormat");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const sent = [];

const electronStub = {
  app: {
    getPath: () => getUserDataDir(),
    getAppPath: () => process.cwd(),
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    isReady: () => false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, handler) => handlers.set(channel, handler),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [
        {
          isDestroyed: () => false,
          webContents: { send: (channel, data) => sent.push([channel, data]) },
        },
      ];
    }

    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (request === "./debugLogger" || request === "../helpers/debugLogger") {
    return new Proxy({}, { get: () => () => {} });
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

const current = { db: null };
let target = null;
// Handler setup opens its own databases under userData before any test sets one.
const setupUserData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-subfolder-ipc-"));

test.before(() => {
  setUserDataDir(setupUserData);
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  target = Object.create(Ctor.prototype);
  // Handler setup reads the database before any test has one.
  Object.defineProperty(target, "databaseManager", { get: () => current.db ?? anything() });
  target.notifyVectorChanges = () => {};
  Ctor.prototype.setupHandlers.call(
    new Proxy(target, {
      get: (value, property) => (property in value ? value[property] : anything()),
      set: (value, property, next) => {
        value[property] = next;
        return true;
      },
    })
  );
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(setupUserData, { recursive: true, force: true });
});

const invoke = (channel, ...args) => handlers.get(channel)({ sender: {} }, ...args);

// The handlers' deferred work, then everything the mirror has scheduled.
const settle = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  target.noteFilesSync?.flush();
  await new Promise((resolve) => setImmediate(resolve));
};

async function setup(t) {
  const db = createDb(t);
  if (!db) return null;
  current.db = db;
  const basePath = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-subfolder-mirror-"));
  target.noteFilesSync = new NoteFilesSync({
    databaseManager: db,
    mirror: new MarkdownMirror(),
    stateFilePath: path.join(basePath, "..", `${path.basename(basePath)}-state.json`),
    debounceMs: 60_000,
    watch: false,
  });
  t.after(async () => {
    await settle();
    target.noteFilesSync.disable();
    fs.rmSync(basePath, { recursive: true, force: true });
  });
  const enabled = await invoke("note-files-set-enabled", true, basePath, { skipRebuild: true });
  assert.equal(enabled.success, true);
  await settle();
  sent.length = 0;
  return { db, basePath };
}

const createFolder = async (name, spaceId = null, parentFolderId = undefined) =>
  (await invoke("db-create-folder", name, spaceId, null, parentFolderId)).folder;
const setParent = (id, parentFolderId) => invoke("db-set-folder-parent", id, parentFolderId);

const writeUserFile = (...segments) => {
  fs.mkdirSync(path.dirname(path.join(...segments)), { recursive: true });
  fs.writeFileSync(path.join(...segments), "the user's own");
};
const saveMirroredNote = (db, title, folderId) =>
  db.saveNote(title, "Body", "personal", null, null, folderId, null).note;
const noteFile = (note) => format.noteFileName(format.buildFileStem(note));
const filesIn = (dirPath) => (fs.existsSync(dirPath) ? fs.readdirSync(dirPath).sort() : []);

test("a subfolder's notes are mirrored beside its name and follow renames and re-parenting", async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;
  const { db, basePath } = ctx;

  const parent = await createFolder("Client A");
  const child = await createFolder("Q1", null, parent.id);
  await settle();
  assert.equal(child.parent_folder_id, parent.id);
  assert.ok(fs.statSync(path.join(basePath, "Q1")).isDirectory());
  const note = saveMirroredNote(db, "Plan", child.id);
  await settle();
  assert.deepEqual(filesIn(path.join(basePath, "Q1")), [noteFile(note)]);

  const renamed = await invoke("db-rename-folder", child.id, "Q2");
  await settle();
  assert.equal(renamed.folder.parent_folder_id, parent.id, "a rename keeps the nesting");
  assert.deepEqual(filesIn(path.join(basePath, "Q2")), [noteFile(note)]);
  assert.ok(!fs.existsSync(path.join(basePath, "Q1")), "the emptied directory goes");

  sent.length = 0;
  const unnested = await setParent(child.id, null);
  await settle();
  assert.equal(unnested.folder.parent_folder_id, null);
  assert.deepEqual(sent.at(-1), ["folder-synced", unnested.folder]);
  assert.deepEqual(filesIn(path.join(basePath, "Q2")), [noteFile(note)]);

  const refused = await setParent(db.getMeetingsFolder().id, parent.id);
  assert.equal(refused.success, false);
});

test("creating a subfolder refuses a missing parent, a grandchild and a default folder's name", async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;

  const parent = await createFolder("Client A");
  const child = await createFolder("Q1", null, parent.id);
  const created = (...args) => invoke("db-create-folder", ...args);

  assert.equal((await created("Q2", null, null, 99999)).error, "Parent folder not found");
  assert.equal(
    (await created("Q3", null, null, child.id)).error,
    "Subfolders cannot contain folders"
  );
  assert.equal((await created("Meetings", null, null, parent.id)).code, "reserved_folder_name");
  const taken = await created("Q1");
  assert.equal(taken.success, false);
  assert.equal(taken.takenInFolderId, parent.id, "the clash names the folder it sits in");
});

test("deleting a parent announces each deleted folder, subfolders first, and removes their notes' files", async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;
  const { db, basePath } = ctx;

  const parent = await createFolder("Client A");
  const child = await createFolder("Q1", null, parent.id);
  const kept = await createFolder("Keep");
  const top = saveMirroredNote(db, "Top", parent.id);
  const nested = saveMirroredNote(db, "Nested", child.id);
  const survivor = saveMirroredNote(db, "Survivor", kept.id);
  await settle();
  writeUserFile(basePath, "Q1", "photo.png");
  assert.deepEqual(filesIn(path.join(basePath, "Client A")), [noteFile(top)]);
  sent.length = 0;

  const result = await invoke("db-delete-folder", parent.id);
  await settle();
  assert.ok(result.success);
  assert.deepEqual(
    sent.map(([channel, data]) => [channel, data.id]),
    [
      ["folder-deleted", child.id],
      ["folder-deleted", parent.id],
    ]
  );
  for (const [, data] of sent) {
    assert.deepEqual(
      [...data.noteIds].sort((a, b) => a - b),
      [top.id, nested.id]
    );
  }
  assert.ok(!fs.existsSync(path.join(basePath, "Client A")));
  assert.deepEqual(filesIn(path.join(basePath, "Q1")), ["photo.png"], "the user's own file stays");
  assert.deepEqual(filesIn(path.join(basePath, "Keep")), [noteFile(survivor)]);
  assert.equal(db.getNote(nested.id), null);
});

test("deleting a subfolder alone leaves its parent and the parent's notes", async (t) => {
  const ctx = await setup(t);
  if (!ctx) return;
  const { db, basePath } = ctx;

  const parent = await createFolder("Client A");
  const child = await createFolder("Q1", null, parent.id);
  const top = saveMirroredNote(db, "Top", parent.id);
  saveMirroredNote(db, "Nested", child.id);
  await settle();
  sent.length = 0;

  assert.ok((await invoke("db-delete-folder", child.id)).success);
  await settle();
  assert.deepEqual(
    sent.map(([channel, data]) => [channel, data.id]),
    [["folder-deleted", child.id]]
  );
  assert.ok(db.getNote(top.id));
  assert.deepEqual(filesIn(path.join(basePath, "Client A")), [noteFile(top)]);
  assert.ok(!fs.existsSync(path.join(basePath, "Q1")));
});
