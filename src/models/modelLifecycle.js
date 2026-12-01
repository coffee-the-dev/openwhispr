import { getRegistryData, getRetiredModel } from "./registryData.js";

// Follows named replacements to the first one still offered, since someone who skipped
// several publications can be more than one retirement behind. Null if none is.
export function offeredReplacement(section, providerId, modelId, isOffered) {
  const seen = new Set([modelId]);
  let next = getRetiredModel(section, providerId, modelId)?.replacement;
  while (next && !seen.has(next)) {
    if (isOffered(next)) return next;
    seen.add(next);
    next = getRetiredModel(section, providerId, next)?.replacement;
  }
  return null;
}

// The model a retired selection moves to: its named replacement while one is still
// offered, otherwise the provider's default. Null when the selection is not retired.
export function retiredReplacement(section, providerId, modelId, providers) {
  if (!getRetiredModel(section, providerId, modelId)) return null;
  const provider = (providers ?? getRegistryData()[section]).find((p) => p.id === providerId);
  const models = provider?.models ?? [];
  const isOffered = (id) => models.some((model) => model.id === id);
  return (
    offeredReplacement(section, providerId, modelId, isOffered) ??
    (models.find((model) => model.id === provider?.defaultModel) ?? models[0])?.id ??
    null
  );
}

// A model that transcribes every language the retired one did, so a move never takes a
// multilingual user onto an English-only model. Entries without a list (Whisper) cover all.
function coversLanguages(model, retired) {
  if (!model.supportedLanguages || !retired.supportedLanguages) return true;
  return retired.supportedLanguages.every((code) => model.supportedLanguages.includes(code));
}

// The local speech model a retired selection moves to, on its own engine, since Whisper,
// transducer and Cohere selections live in separate settings; null to stay. In order: the
// named replacement already on disk; the retired file itself while it is on disk, since it
// keeps running (getRunnableSpeechModel) and was the user's choice; another downloaded model
// covering its languages; otherwise the named replacement or the recommended model, to
// download. `isAllowed` (org policy) ranks allowed models first, and a retired file the
// policy blocks is never kept.
export function retiredLocalSpeechReplacement(
  section,
  modelId,
  isDownloaded = () => false,
  isAllowed = () => true
) {
  const retired = getRetiredModel(section, "", modelId);
  if (!retired) return null;
  const models = getRegistryData()[section];
  const engine = (model) => model.modelType === "cohere-transcribe";
  const offered = Object.keys(models)
    .filter((id) => engine(models[id]) === engine(retired))
    .sort(
      (a, b) => Number(Boolean(models[b].recommended)) - Number(Boolean(models[a].recommended))
    );
  const named = offeredReplacement(section, "", modelId, (id) => offered.includes(id));
  if (named && isDownloaded(named) && isAllowed(named)) return named;
  if (isDownloaded(modelId) && isAllowed(modelId)) return null;
  const compatible = offered.filter((id) => coversLanguages(models[id], retired));
  const onDisk = compatible.find((id) => isDownloaded(id) && isAllowed(id));
  if (onDisk) return onDisk;
  const candidates = [named, ...compatible, ...offered].filter(Boolean);
  return candidates.find(isAllowed) ?? candidates[0] ?? null;
}
