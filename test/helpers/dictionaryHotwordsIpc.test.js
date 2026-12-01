const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Every dictionary write must reload Parakeet's hotwords in the background, so
// a word added in the app, learned from a correction or restored by Undo is
// recognized by the next dictation.

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;
const handlers = new Map();
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-dictionary-hotwords-"));

const electronStub = {
  app: {
    getPath: () => userData,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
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

Module._load = function loadWithStubs(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./debugLogger") {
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

let Ctor;
let target;
let handlerThis;
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  Ctor = IPCHandlers.default || IPCHandlers;
  target = {
    _getDictionarySafe: Ctor.prototype._getDictionarySafe,
    _processCorrections: Ctor.prototype._processCorrections,
    _autoLearnEnabled: true,
    windowManager: { showDictationPanel: () => {} },
  };
  handlerThis = new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
  Ctor.prototype.setupHandlers.call(handlerThis);
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(userData, { recursive: true, force: true });
});

test("every dictionary write reloads Parakeet's hotwords in the background", async (t) => {
  let refreshes = 0;
  target.parakeetManager = { refreshHotwordsSoon: () => refreshes++ };
  target.databaseManager = {
    getDictionary: () => ["Piha"],
    setDictionary: () => ({ success: true }),
    applyDictionaryChanges: () => ({ success: true }),
    removeLearnedWords: () => ({ success: true }),
  };
  const writes = {
    set: () => handlers.get("db-set-dictionary")({}, ["Qdrant"]),
    apply: () => handlers.get("db-apply-dictionary-changes")({}, { add: ["Qdrant"] }),
    undo: () => handlers.get("undo-learned-corrections")({}, ["Qdrant"]),
    sync: () => handlers.get("db-broadcast-dictionary-updated")(),
    autoLearn: () => {
      target._autoLearnLatestData = {
        originalText: "We store vectors in Quadrant now",
        newFieldValue: "We store vectors in Qdrant now",
      };
      handlerThis._processCorrections();
    },
  };

  for (const [name, write] of Object.entries(writes)) {
    const before = refreshes;
    await write();
    assert.equal(refreshes, before + 1, name);
  }
});
