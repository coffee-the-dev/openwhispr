import bundled from "./modelRegistryData.json" with { type: "json" };

// The catalog this build ships. It is the only catalog: nothing fetches or replaces it at
// runtime, so it holds the same data in main and the renderer for the life of the app.
const PROVIDER_SECTIONS = ["localProviders"];
const MAP_SECTIONS = ["whisperModels", "parakeetModels"];

function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

const retiredKey = (section, providerId, modelId) => `${section}\0${providerId}\0${modelId}`;

// Retired models leave the catalog every picker and route reads, so nothing can offer or
// select them; the index keeps what lifecycle code needs to move selections on.
function splitRetired(catalog) {
  const visible = structuredClone(catalog);
  const retired = new Map();
  // Nothing a catalog holds may stop the app from starting, and every reader expects lists
  // and maps. Registry CI and model-registry:verify stop these shapes reaching a release.
  for (const section of PROVIDER_SECTIONS) {
    if (!Object.hasOwn(visible, section)) continue;
    const providers = Array.isArray(visible[section]) ? visible[section].filter(Boolean) : [];
    for (const provider of providers) {
      const models = Array.isArray(provider.models) ? provider.models : [];
      for (const model of models)
        if (model.retired) retired.set(retiredKey(section, provider.id, model.id), model);
      provider.models = models.filter((model) => !model.retired);
    }
    visible[section] = providers;
  }
  for (const section of MAP_SECTIONS) {
    if (!Object.hasOwn(visible, section)) continue;
    if (!visible[section] || typeof visible[section] !== "object") visible[section] = {};
    for (const [id, model] of Object.entries(visible[section]))
      if (model?.retired) {
        retired.set(retiredKey(section, "", id), model);
        delete visible[section][id];
      }
  }
  return { visible, retired };
}

const { visible, retired } = splitRetired(bundled);
export const registryData = freeze(visible);
export const getRegistryData = () => registryData;
export const getRetiredModel = (section, providerId, modelId) =>
  retired.get(retiredKey(section, providerId ?? "", modelId));
export const listRetiredModels = () =>
  [...retired].map(([key, model]) => {
    const [section, providerId, id] = key.split("\0");
    return { section, providerId, id, model };
  });
// Retiring a local model stops new downloads and selections, never a file already on
// disk: a selection with nothing else to move to keeps running it, and so does work
// that started before the retirement landed.
export const getRunnableSpeechModel = (section, modelId) =>
  (Object.hasOwn(registryData[section], modelId) ? registryData[section][modelId] : null) ??
  getRetiredModel(section, "", modelId) ??
  null;
// Every local model of a section this app can run, offered or retired, as [id, model].
export const listRunnableLocalModels = (section) => [
  ...(section === "localProviders"
    ? registryData.localProviders.flatMap((provider) =>
        provider.models.map((model) => [model.id, model])
      )
    : Object.entries(registryData[section])),
  ...listRetiredModels()
    .filter((entry) => entry.section === section)
    .map((entry) => [entry.id, entry.model]),
];
