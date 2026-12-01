const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Cancelling a long self-hosted upload must reach the main process, or every
// remaining piece is still sent. Both the single-file view and the batch queue
// pass their requestId through transcribeFileWithSpeakers.
test("a self-hosted upload hands its cancel id to the main process", async (t) => {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-file-upload-cancel-test-",
  });
  const { transcribeFileWithSpeakers } = await vite.ssrLoadModule("/services/fileTranscription.ts");
  let received = null;
  window.electronAPI.transcribeAudioFileSelfHosted = async (options) => {
    received = options;
    return { success: true, text: "hello" };
  };

  await transcribeFileWithSpeakers(
    "/tmp/meeting.mp3",
    {
      useLocalWhisper: false,
      localTranscriptionProvider: "whisper",
      whisperModel: "base",
      parakeetModel: "parakeet-tdt-0.6b-v3",
      cohereModel: "",
      language: "",
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl: "https://stt.lan/v1",
      remoteTranscriptionModel: "",
    },
    { enabled: false, ready: false, numSpeakers: null },
    null,
    { requestId: "upload-7" }
  );

  assert.equal(received.requestId, "upload-7");
});
