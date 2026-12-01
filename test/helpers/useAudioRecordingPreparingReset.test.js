const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

// A minimal AudioManager stand-in whose startRecording() fails without ever
// invoking the onStateChange callback registered via setCallbacks — this
// mirrors the real failure path (mic-open rejection, permission denial,
// etc.), where only onError fires. The "preparing" reservation inside
// performStartRecording, and its finally-block release, are the only things
// this test exercises.
const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.voiceAgentRequested = false;
    this.translationRequested = false;
    this.sttConfig = { success: true };
  }
  getState() {
    return { isRecording: false, isProcessing: false, isPreparing: false };
  }
  setCallbacks() {}
  setVoiceAgentRequested(value) {
    this.voiceAgentRequested = value;
  }
  setAssistantSelectionContext() {}
  setTranslationRequested(value) {
    this.translationRequested = value;
  }
  prepareMicCapture() {}
  cancelPreparedMicCapture() {}
  cleanup() {}
  async startRecording() {
    return false;
  }
}
`;

test("a failed dictation start reports the lifecycle back to idle instead of sticking on preparing", async (t) => {
  // t.after hooks run in registration order, so this unmount must be
  // registered before installBrowserGlobals/installHookDom's own cleanup —
  // otherwise window/document are already torn down when unmount runs.
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  const reported = [];
  const noopDispose = () => () => {};
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        // The mount effect registers all seven of these unconditionally (or
        // via optional chaining); onToggleDictation in particular is called
        // without "?.", so it must exist even though this test drives
        // startRecording() directly rather than through any of these events.
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onPrepareDictation: noopDispose,
        onCancelDictationPreparation: noopDispose,
        onStopDictation: noopDispose,
        // Main admits the attempt the hook names; only the states matter here.
        dictationLifecycleStateChanged: (state) => {
          reported.push(state);
          return true;
        },
      },
    },
  });
  const container = installHookDom(t);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-recording-preparing-reset-",
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  let api;
  function Harness() {
    api = useAudioRecording(() => {}, { onDemoEvent: () => {} });
    return null;
  }

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
  });

  let started;
  await React.act(async () => {
    started = await api.startRecording();
  });

  assert.equal(started, false);
  assert.deepEqual(reported, ["preparing", "idle"]);
});
