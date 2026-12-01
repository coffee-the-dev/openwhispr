const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const {
  fragmentFilterLanguages,
  isWrongScriptFragment,
} = require("../../src/helpers/meetingFragmentFilter");
const { localBufferEntry, describeLocalChunk } = require("../../src/helpers/meetingLocalChunk");

test("a short fragment in a script the meeting language doesn't use is dropped", () => {
  for (const fragment of ["어.", "Да.", "うん。", "是啊。", "음."]) {
    assert.equal(isWrongScriptFragment(fragment, ["en"]), true, fragment);
  }
});

test("a fragment in the meeting language's own script is kept", () => {
  assert.equal(isWrongScriptFragment("Да.", ["ru"]), false);
  assert.equal(isWrongScriptFragment("うん。", ["ja"]), false);
  assert.equal(isWrongScriptFragment("是啊。", ["zh"]), false);
  assert.equal(isWrongScriptFragment("네.", ["ko"]), false);
});

test("Japanese responses with a shared-script vowel mark are kept only in an expected script", () => {
  for (const text of ["えー。", "はーい", "ノー。", "オーケー"]) {
    assert.equal(isWrongScriptFragment(text, ["ja"]), false, text);
    assert.equal(isWrongScriptFragment(text, ["en"]), true, text);
  }
});

test("Latin text is never treated as a wrong script", () => {
  assert.equal(isWrongScriptFragment("Ja.", ["en"]), false);
  assert.equal(isWrongScriptFragment("OK", ["ja"]), false);
});

test("rows longer than four characters are kept whatever their script", () => {
  assert.equal(isWrongScriptFragment("어어어.", ["en"]), true);
  assert.equal(isWrongScriptFragment("어어어어.", ["en"]), false);
  assert.equal(isWrongScriptFragment("Это длинная фраза", ["en"]), false);
});

test("rows without letters are kept", () => {
  assert.equal(isWrongScriptFragment("…", ["en"]), false);
  assert.equal(isWrongScriptFragment("1.", ["en"]), false);
});

test("any of the user's languages makes its script expected", () => {
  assert.equal(isWrongScriptFragment("Да.", ["en", "ru"]), false);
  assert.equal(isWrongScriptFragment("어.", ["en", "ru"]), true);
});

test("region codes count as their base language", () => {
  assert.equal(isWrongScriptFragment("어.", ["en-GB"]), true);
  assert.equal(isWrongScriptFragment("是啊。", ["zh-TW"]), false);
});

test("nothing is dropped when the expected languages aren't known", () => {
  assert.equal(isWrongScriptFragment("어.", []), false);
  assert.equal(isWrongScriptFragment("어.", ["xx"]), false);
  assert.equal(isWrongScriptFragment("어.", ["en", "xx"]), false);
});

test("the meeting language wins, and spoken languages stand in for auto", () => {
  assert.deepEqual(fragmentFilterLanguages({ language: "en", spokenLanguages: ["ru"] }), ["en"]);
  assert.deepEqual(fragmentFilterLanguages({ spokenLanguages: ["en", "ru"] }), ["en", "ru"]);
  assert.deepEqual(fragmentFilterLanguages({ language: "auto", spokenLanguages: ["de"] }), ["de"]);
  assert.deepEqual(fragmentFilterLanguages({}), []);
  assert.deepEqual(fragmentFilterLanguages(null), []);
});

// collaborators stubbed, so the wiring is tested and not just the helper.
const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
const sliceBetween = (startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} not found in ipcHandlers.js`);
  return source.slice(start, end);
};

// Runs the real local chunk transcriber with a stubbed engine returning `text`.
function localHarness({ language, text }) {
  const finals = [];
  const context = {
    self: {
      _resolveWhisperVadOptions: () => ({}),
      whisperManager: { transcribeLocalWhisper: async () => ({ success: true, text }) },
    },
    meetingConnectionOptions: { language },
    fragmentFilterLanguages,
    isWrongScriptFragment,
    Buffer,
    describeLocalChunk,
    meetingLocalBuffers: {
      mic: [localBufferEntry(Buffer.alloc(4800), { capturedAt: 0 })],
      system: [localBufferEntry(Buffer.alloc(4800), { capturedAt: 0 })],
    },
    shouldSuppressMicTranscriptSegment: () => ({ suppress: false }),
    shouldSkipDuplicateMicSegment: () => false,
    hasRiskyMicDuplicateProfile: () => false,
    meetingLocalProvider: "whisper",
    meetingLocalModel: "base",
    meetingLocalLanguage: language,
    downsample24kTo16k: (pcm) => pcm,
    computeChunkStats: () => ({ rms: 0.1, peak: 0.5, sampleCount: 1600 }),
    resolveMicChunkAction: () => ({ action: "send", reason: null }),
    pcm16ToWav: (pcm) => pcm,
    isSherpaLocalProvider: () => false,
    meetingRemoteTranscriber: null,
    meetingRemoteFailureReported: false,
    debugLogger: { debug() {} },
    removePendingMicFinalsFor: () => [],
    removeRacingMicEntriesFor: () => [],
    sendMeetingFinalSegment: (segment) => finals.push(segment.text),
  };
  vm.createContext(context);
  vm.runInContext(
    `(function () {
      ${sliceBetween("const transcribeLocalMeetingChunk = ", "const transcribeAllLocalBuffers =")}
      this.transcribe = transcribeLocalMeetingChunk;
    }).call(self);`,
    context
  );
  return { finals, transcribe: (source) => context.self.transcribe(source) };
}

test("a locally transcribed wrong-script fragment never reaches the transcript", async () => {
  for (const source of ["mic", "system"]) {
    const run = localHarness({ language: "en", text: " 어. " });
    await run.transcribe(source);
    assert.deepEqual(run.finals, [], source);
  }
});

test("a locally transcribed row in an expected script is kept", async () => {
  const run = localHarness({ language: "en", text: "OK." });
  await run.transcribe("system");
  assert.deepEqual(run.finals, ["OK."]);
});
