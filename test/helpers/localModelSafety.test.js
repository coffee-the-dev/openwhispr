const test = require("node:test");
const assert = require("node:assert/strict");

test("archive entries with Windows-reserved names are refused, and names compare without case", () => {
  const { assertSafeModelArchiveEntry } = require("../../src/helpers/modelArchiveIntegrity");
  const file = (entryPath) => ({ path: entryPath, type: "File" });
  for (const bad of ["root/aux.onnx", "root/CON", "root/sub/lpt1.txt", "root/nul"])
    assert.throws(() => assertSafeModelArchiveEntry(file(bad), "root"), /Unsafe/, bad);
  assert.equal(assertSafeModelArchiveEntry(file("root/Encoder.ONNX"), "root"), "root/encoder.onnx");
  assert.equal(
    assertSafeModelArchiveEntry({ path: "root/sub/", type: "Directory" }, "root"),
    "root/sub"
  );
});

test("an unsupported language falls back to the model's own language", () => {
  const store = require("../../src/models/registryData.js");
  const { resolveModelLanguage } = require("../../src/helpers/parakeetModelInfo");
  const [cohereId] = Object.keys(store.registryData.parakeetModels).filter(
    (id) => store.registryData.parakeetModels[id].modelType === "cohere-transcribe"
  );
  assert.equal(resolveModelLanguage(cohereId, "xx"), "en");
  assert.equal(resolveModelLanguage(cohereId, "fr-CA"), "fr");
});
