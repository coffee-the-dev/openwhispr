import type { ReasoningConfig } from "../BaseReasoningService";
import type { InferenceMode } from "../../types/electron";
import { getLocalModel } from "../../models/ModelRegistry";
import { suppressThinking, type ThinkingDialect } from "./thinkingSuppressionDialects";

/**
 * Whether Settings offers "Disable thinking output" for this runtime: a
 * self-hosted server may honour it for any model, an on-device model only
 * when it can think on request.
 */
export function offersThinkingToggle(mode: InferenceMode, model: string): boolean {
  return mode === "self-hosted" || !!getLocalModel(model)?.supportsThinking;
}

export function isThinkingSuppressed(model: string, config: ReasoningConfig): boolean {
  if (config.disableThinking !== true) return false;

  // A catalog model that cannot think needs no suppression; a self-hosted id
  // is unknown, so it always gets the switch.
  const localModel = getLocalModel(model);
  return !localModel || !!localModel.supportsThinking;
}

/** Returns whether it suppressed thinking. */
export function applyThinkingSuppression(
  requestBody: Record<string, unknown>,
  model: string,
  dialect: ThinkingDialect,
  config: ReasoningConfig
): boolean {
  if (!isThinkingSuppressed(model, config)) return false;
  suppressThinking(requestBody, dialect, model);
  return true;
}
