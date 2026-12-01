const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const path = require("node:path");
const sourceRoot = process.env.OPENWHISPR_TEST_SOURCE || path.resolve(__dirname, "../..");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
  installMicCaptureGlobals,
} = require(path.join(sourceRoot, "test/lib/rendererTestHarness"));

// The voice draft on the real hook: a take recorded with a fake MediaRecorder
// and transcribed through a stubbed file transcription, so what reaches the
// microphone and the transcription config can be read back. `gate` holds the
// transcription open until it resolves; `agent` mounts the agent window's
// useAgentVoice over it instead.
async function mountVoiceDraft(t, { settings, getUserMedia, gate = null }) {
  let root = null;
  // After hooks run in registration order: unmount while the globals exist.
  t.after(() => root && React.act(async () => root.unmount()));
  const transcribed = [];
  const deleted = [];
  const cancelled = [];
  globalThis.__voiceDraftTranscribed = transcribed;
  globalThis.__voiceDraftGate = gate;
  t.after(() => {
    delete globalThis.__voiceDraftTranscribed;
    delete globalThis.__voiceDraftGate;
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        saveTempAudio: async () => ({ path: "/tmp/take.webm" }),
        deleteTempAudio: async (path) => deleted.push(path),
        cancelUploadTranscription: async (id) => cancelled.push(id),
        getSystemDefaultMicrophone: async () => null,
      },
    },
  });
  const container = installHookDom(t);
  installMicCaptureGlobals(t);
  const opened = [];
  const stream = await navigator.mediaDevices.getUserMedia();
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    opened.push(constraints);
    return getUserMedia(constraints, stream);
  };
  navigator.mediaDevices.enumerateDevices = async () => [
    { kind: "audioinput", deviceId: "default", label: "Default - MacBook Pro Microphone" },
    { kind: "audioinput", deviceId: "usb-mic", label: "USB Mic" },
  ];
  globalThis.MediaRecorder = class FakeMediaRecorder {
    start() {}
    stop() {
      this.ondataavailable({ data: new Blob(["audio"]) });
      this.onstop();
    }
  };
  t.after(() => delete globalThis.MediaRecorder);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-voice-draft-test-",
    mockModules: {
      "/hooks/useSettings": `import { useSettingsStore } from "/stores/settingsStore.ts";
        export const useSettings = () => useSettingsStore();`,
      "/services/fileTranscription": `
        export const transcribeFile = async (_path, config, options) => {
          globalThis.__voiceDraftTranscribed.push({ ...config, requestId: options.requestId });
          const text = (await globalThis.__voiceDraftGate) ?? "hello there";
          return { success: true, text };
        };
`,
    },
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState(settings);
  const { useVoiceDraft } = await vite.ssrLoadModule("/components/chat/useVoiceDraft.ts");

  const transcripts = [];
  let voice = null;
  function Harness() {
    voice = useVoiceDraft({
      onTranscript: (text) => transcripts.push(text),
      onError: (message) => transcripts.push(`error:${message}`),
      onMicError: (message) => transcripts.push(`mic:${message}`),
    });
    return null;
  }
  const { createRoot } = require("react-dom/client");
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  return {
    vite,
    voice: () => voice,
    opened,
    transcribed,
    deleted,
    cancelled,
    transcripts,
    unmount: () => React.act(async () => root.unmount()).then(() => (root = null)),
  };
}

const LOCAL = {
  useLocalWhisper: true,
  microphoneSelectionMode: "specific",
  selectedMicDeviceId: "usb-mic",
  selectedMicDeviceLabel: "USB Mic",
};

async function recordTake(harness) {
  let started;
  await React.act(async () => {
    started = await harness.voice().start();
  });
  await React.act(async () => {
    harness.voice().stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return started;
}

test("the take records from the chosen microphone with dictation's constraints", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: LOCAL,
    getUserMedia: (_constraints, stream) => stream,
  });

  await recordTake(harness);
  assert.deepEqual(harness.opened, [
    {
      audio: {
        deviceId: { exact: "usb-mic" },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
      },
    },
  ]);
});

test("a chosen microphone that won't open falls back to the default one", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: LOCAL,
    getUserMedia: (constraints, stream) => {
      if (constraints.audio.deviceId) throw new Error("OverconstrainedError");
      return stream;
    },
  });

  assert.equal(await recordTake(harness), true);
  assert.equal(harness.opened.length, 2);
  assert.equal(harness.opened[1].audio.deviceId, undefined);
  assert.deepEqual(harness.transcripts, ["hello there"]);
});

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a take can't start while the last one is still transcribing", async (t) => {
  const transcription = deferred();
  const harness = await mountVoiceDraft(t, {
    settings: LOCAL,
    getUserMedia: (_constraints, stream) => stream,
    gate: transcription.promise,
  });

  assert.equal(await recordTake(harness), true);
  assert.equal(harness.voice().status, "transcribing");
  let second;
  await React.act(async () => {
    second = await harness.voice().start();
  });
  assert.equal(second, false);
  assert.equal(harness.voice().status, "transcribing");

  await React.act(async () => {
    transcription.resolve("first take");
    await settle();
  });
  assert.deepEqual(harness.transcripts, ["first take"]);
  assert.equal(harness.voice().status, "idle");
});

test("cancel abandons a transcription: its text never arrives and the next take can start", async (t) => {
  const transcription = deferred();
  const harness = await mountVoiceDraft(t, {
    settings: LOCAL,
    getUserMedia: (_constraints, stream) => stream,
    gate: transcription.promise,
  });

  await recordTake(harness);
  await React.act(async () => harness.voice().cancel());
  const id = harness.transcribed[0].requestId;
  assert.ok(id);
  assert.deepEqual(harness.cancelled, [id]);
  assert.equal(harness.voice().status, "idle");

  let next;
  await React.act(async () => {
    next = await harness.voice().start();
  });
  assert.equal(next, true);

  await React.act(async () => {
    transcription.resolve("abandoned take");
    await settle();
  });
  assert.deepEqual(harness.transcripts, []);
  assert.equal(harness.voice().status, "recording", "the new take keeps recording");
});

test("unmount cancels the dispatched transcription and still removes the recorded file", async (t) => {
  const transcription = deferred();
  const harness = await mountVoiceDraft(t, {
    settings: LOCAL,
    getUserMedia: (_constraints, stream) => stream,
    gate: transcription.promise,
  });

  await recordTake(harness);
  await harness.unmount();
  const id = harness.transcribed[0].requestId;
  assert.ok(id);
  assert.deepEqual(harness.cancelled, [id]);
  transcription.resolve("abandoned take");
  await settle();
  assert.deepEqual(harness.transcripts, []);
  assert.deepEqual(harness.deleted, ["/tmp/take.webm"]);
});

test("a microphone that won't open is reported apart from a failed transcription", async (t) => {
  const harness = await mountVoiceDraft(t, {
    settings: LOCAL,
    getUserMedia: () => {
      throw new Error("NotAllowedError");
    },
  });

  let started;
  await React.act(async () => {
    started = await harness.voice().start();
  });
  assert.equal(started, false);
  assert.deepEqual(harness.transcripts, ["mic:NotAllowedError"]);
});
