const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

// Main's wrong-script fragment filter falls back to the user's spoken
// languages when the meeting language is auto, so the start options carry them.
test("meeting transcription options carry the user's spoken languages", async (t) => {
  const started = [];
  const noopListener = () => () => {};
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        checkSystemAudioAccess: async () => ({
          granted: true,
          status: "granted",
          mode: "native",
          strategy: "native",
        }),
        meetingTranscriptionStart: async (options) => {
          started.push(options);
          return { success: true, systemAudioMode: "native", systemAudioStrategy: "native" };
        },
        meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
        meetingTranscriptionStop: async () => ({ success: true }),
        meetingTranscriptionSend: () => {},
        updateNote: async () => ({ success: true }),
        onMeetingTranscriptionSegment: noopListener,
        onMeetingSpeakerIdentified: noopListener,
        onMeetingSpeakersMerged: noopListener,
        onMeetingSessionSpeakerConfigUpdated: noopListener,
        onMeetingTranscriptionError: noopListener,
        onMeetingSystemAudioSilent: noopListener,
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-fragment-languages-test-",
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({ preferredLanguage: "auto", spokenLanguages: ["en", "ru"] });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  await store.startRecording({
    noteId: 11,
    noteTitle: "Standup",
    folderId: null,
    autoEndEligible: true,
  });
  await store.stopRecording();

  assert.equal(started.length, 1, "the start must reach main");
  assert.equal(started[0].language, undefined);
  assert.deepEqual([...started[0].spokenLanguages], ["en", "ru"]);
});
