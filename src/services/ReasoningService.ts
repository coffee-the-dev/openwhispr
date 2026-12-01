import { BaseReasoningService, ReasoningConfig } from "./BaseReasoningService";
import { withRetry, createApiRetryStrategy, httpError } from "../utils/retry";
import { TOKEN_LIMITS, buildApiUrl } from "../config/constants";
import logger from "../utils/logger";
import { assertValidCleanupOutput } from "../utils/cleanupOutput";
import { getSettings } from "../stores/settingsStore";
import { wrapCleanupTranscript } from "../config/prompts";
import { stripThinkingTags } from "../helpers/stripThinking.js";
import {
  getLlmRequestTimeoutSeconds,
  getLlmStreamingFirstByteTimeoutSeconds,
  llmRequestTimeoutError,
} from "../helpers/llmRequestTimeout.js";
import { streamText, stepCountIs } from "ai";
import { compactTranscriptHistory } from "./ai/transcriptHistory";
import { localServerFetch, startLocalServer } from "./ai/localServerFetch";
import { abortOnCancel, isRequestCancelled, requestCancelledError } from "./ai/requestCancellation";
import { getAIModel } from "./ai/providers";
import { PROVIDER_REGISTRY, type ProviderContext } from "./ai/inferenceProviders";
import { resolveSelfHostedOpenAIBase } from "./ai/openaiBase";
import {
  applyChatCompletionsParams,
  chosenReasoningEffort,
  emptyResponseError,
  fetchWithParamFallback,
  isTruncatedFinishReason,
  truncatedOutputError,
  type ParamFallbackDetails,
} from "./ai/chatRequestBody";
import { createStreamingThinkFilter } from "./ai/streamingThinkFilter";
import { extractApiErrorMessage } from "./ai/apiErrorMessage";
import {
  PROVIDER_ERROR_CODES,
  asProviderError,
  providerError,
  providerHttpError,
  redactProviderBody,
} from "../helpers/providerHttpErrors.js";
import { resolveChatRoute } from "../helpers/chatRouting";
import { buildUserContent, hasImageContent, toOpenAIChatMessages } from "./ai/imageContent";
import { resolveSelfHostedModel } from "./ai/selfHostedDefaultModel";
import i18n from "../i18n";

export type ToolMetadata = Record<string, unknown> | Array<Record<string, unknown>>;

export type AgentStreamChunk =
  | { type: "content"; text: string }
  | { type: "tool_calls"; calls: Array<{ id: string; name: string; arguments: string }> }
  | {
      type: "tool_result";
      callId: string;
      toolName: string;
      displayText: string;
      metadata?: ToolMetadata;
      /** The tool failed (a thrown error or a failed result), not merely reported a status. */
      isError?: boolean;
    }
  | { type: "done"; finishReason?: string };

function logParamFallback(logEvent: string) {
  return (details: ParamFallbackDetails) => logger.logReasoning(logEvent, details);
}

// Either the on-device llama.cpp server or the user's self-hosted server, as
// the Chat Completions endpoint and key a streaming request should use.
interface StreamingTarget {
  kind: "local" | "self-hosted";
  baseURL: string;
  apiKey: string;
}

class ReasoningService extends BaseReasoningService {
  private static readonly MAX_TOOL_STEPS = 20;
  private streamAbortController: AbortController | null = null;
  private activeRequestControllers = new Set<AbortController>();
  private requestCancellationGeneration = 0;

  private readonly providerContext: ProviderContext;

  constructor() {
    super();
    this.providerContext = {
      getSystemPrompt: this.getSystemPrompt.bind(this),
      callChatCompletionsApi: this.callChatCompletionsApi.bind(this),
    };

    if (typeof window !== "undefined") {
      window.addEventListener("beforeunload", () => this.destroy());
    }
  }

  private async callChatCompletionsApi(
    endpoint: string,
    apiKey: string,
    model: string,
    text: string,
    agentName: string | null,
    config: ReasoningConfig
  ): Promise<string> {
    // No systemPrompt override means the default cleanup path: a deterministic
    // transform, so zero temperature and a delimited transcript.
    const isCleanup = !config.systemPrompt;
    const systemPrompt = config.systemPrompt || this.getSystemPrompt(agentName, config);
    const userPrompt = isCleanup ? wrapCleanupTranscript(text) : text;

    // A screenshot reaches this call only when the scope's model is marked
    // image-capable (resolveAgentImageTarget); it is sent, never logged.
    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: buildUserContent(userPrompt, config.screenContext) },
    ];

    // No model at all (a self-hosted server that lists none): omit the field
    // and let the server answer with whatever it serves.
    const requestBody: Record<string, unknown> = model ? { model, messages } : { messages };
    applyChatCompletionsParams(requestBody, {
      model,
      dialect: "lan",
      config,
      maxTokens:
        config.maxTokens ||
        Math.max(
          4096,
          this.calculateMaxTokens(
            text.length,
            TOKEN_LIMITS.MIN_TOKENS,
            TOKEN_LIMITS.MAX_TOKENS,
            TOKEN_LIMITS.TOKEN_MULTIPLIER
          )
        ),
    });

    logger.logReasoning("LAN_REQUEST", {
      endpoint,
      model,
      hasApiKey: !!apiKey,
      hasScreenContext: !!config.screenContext,
      systemPromptLength: systemPrompt.length,
      userPromptLength: userPrompt.length,
    });

    // The self-hosted server's errors read as "Your server".
    const errorContext = { selfHosted: true, model, surface: "llm" };

    const requestGeneration = this.requestCancellationGeneration;
    const response = await withRetry(async () => {
      if (requestGeneration !== this.requestCancellationGeneration) {
        throw httpError("Request cancelled", 499);
      }
      const controller = new AbortController();
      this.activeRequestControllers.add(controller);
      const timeoutSeconds = getLlmRequestTimeoutSeconds({ scope: config.inferenceScope });
      const timeoutId = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
      const unlinkCancel = abortOnCancel(config.requestId, controller);
      try {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (apiKey) {
          headers["Authorization"] = `Bearer ${apiKey}`;
        }

        const res = await fetchWithParamFallback(
          endpoint,
          () =>
            fetch(endpoint, {
              method: "POST",
              headers,
              body: JSON.stringify(requestBody),
              signal: controller.signal,
            }),
          requestBody,
          logParamFallback("LAN_PARAM_FALLBACK")
        );

        if (!res.ok) {
          const errorText = await res.text();
          let errorData: unknown = { error: res.statusText };

          try {
            errorData = JSON.parse(errorText);
          } catch {
            errorData = { error: errorText || res.statusText };
          }

          // Servers echo the rejected key back, so every logged field is redacted.
          logger.logReasoning("LAN_API_ERROR_DETAIL", {
            status: res.status,
            statusText: res.statusText,
            error: redactProviderBody(errorData),
            errorMessage: redactProviderBody(
              extractApiErrorMessage(errorData, `API error: ${res.status}`)
            ),
            fullResponse: redactProviderBody(errorText),
          });
          throw providerHttpError({
            ...errorContext,
            status: res.status,
            body: errorText,
            headers: res.headers,
          });
        }

        const jsonResponse = await res.json();

        logger.logReasoning("LAN_RAW_RESPONSE", {
          hasResponse: !!jsonResponse,
          responseKeys: jsonResponse ? Object.keys(jsonResponse) : [],
          hasChoices: !!jsonResponse?.choices,
          choicesLength: jsonResponse?.choices?.length || 0,
          fullResponse: JSON.stringify(jsonResponse).substring(0, 500),
        });

        return jsonResponse;
      } catch (error) {
        if ((error as Error).name === "AbortError") {
          if (requestGeneration !== this.requestCancellationGeneration) {
            throw httpError("Request cancelled", 499);
          }
          if (isRequestCancelled(config.requestId)) throw requestCancelledError();
          throw llmRequestTimeoutError(timeoutSeconds);
        }
        throw error;
      } finally {
        clearTimeout(timeoutId);
        unlinkCancel();
        this.activeRequestControllers.delete(controller);
      }
    }, createApiRetryStrategy()).catch((error) => {
      // Classified only once it has left withRetry, so the deadline is still
      // attempted exactly once.
      throw asProviderError(error, errorContext);
    });

    if (!response.choices || !response.choices[0]) {
      logger.logReasoning("LAN_RESPONSE_ERROR", {
        model,
        response: JSON.stringify(response).substring(0, 500),
        hasChoices: !!response.choices,
        choicesCount: response.choices?.length || 0,
      });
      throw new Error("Invalid response structure from the self-hosted server");
    }

    const choice = response.choices[0];
    if (config.requireCompleteOutput && isTruncatedFinishReason(choice?.finish_reason)) {
      throw truncatedOutputError();
    }
    // Reasoning models leak <think> blocks into non-streamed output; strip them
    // unless the user explicitly enabled thinking (same default as streaming).
    const rawContent = choice.message?.content?.trim() || "";
    const responseText =
      config.disableThinking !== false ? stripThinkingTags(rawContent) : rawContent;

    if (!responseText) {
      logger.logReasoning("LAN_EMPTY_RESPONSE", {
        model,
        finishReason: choice.finish_reason,
        hasMessage: !!choice.message,
        response: JSON.stringify(choice).substring(0, 500),
      });
      throw (
        emptyResponseError(
          "Self-hosted server",
          config,
          isTruncatedFinishReason(choice.finish_reason)
        ) ?? new Error("Self-hosted server returned an empty response")
      );
    }

    logger.logReasoning("LAN_RESPONSE", {
      model,
      responseLength: responseText.length,
      tokensUsed: response.usage?.total_tokens || 0,
      success: true,
    });

    return responseText;
  }

  async processText(
    text: string,
    model: string = "",
    agentName: string | null = null,
    config: ReasoningConfig = {},
    onScriptHandled?: () => void
  ): Promise<string> {
    config = { ...config, inferenceScope: config.inferenceScope || "dictationCleanup" };
    const trimmedModel = model?.trim?.() || "";
    const settings = getSettings();
    const validateCleanup =
      config.inferenceScope === "dictationCleanup" &&
      !config.systemPrompt &&
      !config.requiresAgent &&
      !settings.customPrompts.cleanup;
    // A call with no route of its own runs on the Dictation Cleanup scope.
    const isImplicitCleanup = config.provider === undefined && config.lanUrl === undefined;
    const dispatchConfig: ReasoningConfig = isImplicitCleanup
      ? { ...config, provider: settings.cleanupMode === "self-hosted" ? "lan" : "local" }
      : config;
    // Catalog family ids (qwen, gemma, …) all run on the one local runtime.
    const providerId =
      dispatchConfig.lanUrl || dispatchConfig.provider === "lan"
        ? "lan"
        : dispatchConfig.provider
          ? "local"
          : "";
    if (!providerId) {
      throw new Error("No reasoning provider selected");
    }

    if (!trimmedModel && providerId === "local") {
      throw new Error("No reasoning model selected");
    }

    logger.logReasoning("PROVIDER_SELECTION", {
      provider: providerId,
      model: trimmedModel,
      agentName,
      textLength: text.length,
    });

    const handler = PROVIDER_REGISTRY[providerId];
    const startTime = Date.now();
    try {
      const result = await handler.call({
        text,
        model: trimmedModel,
        agentName,
        config: dispatchConfig,
        ctx: this.providerContext,
      });

      if (isRequestCancelled(dispatchConfig.requestId)) throw requestCancelledError();
      if (validateCleanup) assertValidCleanupOutput(text, result);
      // The model applied the requested Chinese script, so the caller's own conversion can skip.
      if (dispatchConfig.cleanupScript && result.trim()) onScriptHandled?.();

      logger.logReasoning("PROVIDER_SUCCESS", {
        provider: providerId,
        model: trimmedModel,
        processingTimeMs: Date.now() - startTime,
        resultLength: result.length,
      });

      return result;
    } catch (error) {
      logger.logReasoning("PROVIDER_ERROR", {
        provider: providerId,
        model: trimmedModel,
        error: (error as Error).message,
      });
      throw error;
    }
  }

  // Starts the local llama-server when needed, so a cancel during setup is
  // honored before any request goes out.
  private async resolveStreamingTarget(
    model: string,
    provider: string,
    config: Pick<ReasoningConfig, "lanUrl" | "customApiKey">,
    signal: AbortSignal
  ): Promise<StreamingTarget | null> {
    const route = resolveChatRoute({
      provider,
      lanUrl: config.lanUrl,
      customApiKey: config.customApiKey,
    });
    if (route.kind === "self-hosted") {
      if (!route.baseUrl) throw new Error(i18n.t("reasoning.custom.enterEndpoint"));
      return {
        kind: "self-hosted",
        baseURL: resolveSelfHostedOpenAIBase(route.baseUrl),
        apiKey: route.apiKey,
      };
    }
    let port: number;
    try {
      port = await startLocalServer(model, signal);
    } catch (error) {
      // Null when the turn was cancelled while main waited out another model's answer.
      if (signal.aborted) return null;
      throw error;
    }
    return { kind: "local", baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "" };
  }

  // An empty self-hosted model means the server's default: its first listed id.
  private resolveTargetModel(target: StreamingTarget, model: string): Promise<string> {
    return target.kind === "self-hosted"
      ? resolveSelfHostedModel(target.baseURL, target.apiKey, model)
      : Promise.resolve(model);
  }

  async *processTextStreaming(
    messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>,
    model: string,
    provider: string,
    config: ReasoningConfig & { systemPrompt: string }
  ): AsyncGenerator<string, void, unknown> {
    const abortController = new AbortController();
    this.streamAbortController = abortController;
    try {
      yield* this.processTextStreamingRaw(messages, model, provider, config, abortController);
    } finally {
      if (this.streamAbortController === abortController) {
        this.streamAbortController = null;
      }
    }
  }

  private async *processTextStreamingRaw(
    messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>,
    model: string,
    provider: string,
    config: ReasoningConfig & { systemPrompt: string },
    abortController: AbortController
  ): AsyncGenerator<string, void, unknown> {
    const target = await this.resolveStreamingTarget(
      model,
      provider,
      config,
      abortController.signal
    );
    if (!target) return;
    const endpoint = buildApiUrl(target.baseURL, "/chat/completions");
    model = await this.resolveTargetModel(target, model);

    if (abortController.signal.aborted) return;

    // Image parts arrive in AI SDK shape (text + image); the wire format is
    // OpenAI's image_url with a data URL.
    const requestBody: Record<string, unknown> = {
      ...(model ? { model } : {}),
      messages: toOpenAIChatMessages(messages),
      stream: true,
    };

    applyChatCompletionsParams(requestBody, {
      model,
      dialect: target.kind === "self-hosted" ? "lan" : "local",
      config,
      maxTokens: config.maxTokens || Math.max(4096, TOKEN_LIMITS.MAX_TOKENS),
    });

    logger.logReasoning("AGENT_STREAM_REQUEST", {
      endpoint,
      model,
      kind: target.kind,
      messageCount: messages.length,
      hasScreenContext: hasImageContent(messages),
    });

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (target.apiKey) {
      headers["Authorization"] = `Bearer ${target.apiKey}`;
    }

    const timeoutSeconds = getLlmRequestTimeoutSeconds({ streaming: true });
    let timeoutTriggered = false;
    let timeoutId: ReturnType<typeof setTimeout>;
    const resetTimeout = (seconds: number) => {
      clearTimeout(timeoutId);
      if (abortController.signal.aborted) return;
      timeoutId = setTimeout(() => {
        if (abortController.signal.aborted) return;
        timeoutTriggered = true;
        abortController.abort();
      }, seconds * 1000);
    };
    // Both runtimes are the user's own hardware, which may load the model first.
    resetTimeout(getLlmStreamingFirstByteTimeoutSeconds({ selfHosted: true }));

    const selfHostedErrorContext = {
      selfHosted: true,
      model,
      surface: "llm",
    };
    let response: Response;
    try {
      response = await fetchWithParamFallback(
        endpoint,
        () =>
          fetch(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(requestBody),
            signal: abortController.signal,
          }),
        requestBody,
        logParamFallback("AGENT_STREAM_PARAM_FALLBACK")
      );
    } catch (error) {
      clearTimeout(timeoutId);
      if ((error as Error).name === "AbortError" && abortController.signal.aborted) {
        if (!timeoutTriggered) return;
        throw target.kind === "self-hosted"
          ? providerError(PROVIDER_ERROR_CODES.TIMEOUT, selfHostedErrorContext)
          : new Error("Streaming request timed out");
      }
      // A stopped LAN server rejects the fetch before any response.
      throw target.kind === "self-hosted" ? asProviderError(error, selfHostedErrorContext) : error;
    }

    if (!response.ok) {
      // Keep the deadline running while the error body arrives, or a stalled body hangs.
      let errorText: string;
      try {
        errorText = await response.text();
      } catch (error) {
        if (!abortController.signal.aborted) throw error;
        if (!timeoutTriggered) return;
        throw target.kind === "self-hosted"
          ? providerError(PROVIDER_ERROR_CODES.TIMEOUT, selfHostedErrorContext)
          : new Error("Streaming request timed out");
      } finally {
        clearTimeout(timeoutId);
      }
      logger.logReasoning("AGENT_STREAM_ERROR", {
        status: response.status,
        body: redactProviderBody(errorText),
      });
      if (target.kind === "self-hosted") {
        throw providerHttpError({
          ...selfHostedErrorContext,
          status: response.status,
          body: errorText,
          headers: response.headers,
        });
      }
      let errorMessage: string;
      try {
        errorMessage = extractApiErrorMessage(
          JSON.parse(errorText),
          `API error: ${response.status}`
        );
      } catch {
        errorMessage = errorText || `API error: ${response.status}`;
      }
      throw new Error(errorMessage);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      clearTimeout(timeoutId);
      throw new Error("No response body");
    }

    const decoder = new TextDecoder();
    let buffer = "";
    const filterThinkTags = config.disableThinking !== false ? createStreamingThinkFilter() : null;

    try {
      while (true) {
        const { done, value } = await reader.read();

        // Reset on bytes, including keepalives, partial SSE frames and hidden
        // reasoning. A reply may stream for much longer than the idle timeout.
        if (!done && value.byteLength > 0) resetTimeout(timeoutSeconds);

        // The last event may arrive without a trailing newline, so the final read flushes it.
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = done ? "" : lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith("data: ")) continue;

          const data = trimmed.slice(6);
          if (data === "[DONE]") {
            const trailing = filterThinkTags?.finish();
            if (trailing) yield trailing;
            return;
          }

          try {
            const parsed = JSON.parse(data);
            let content = parsed.choices?.[0]?.delta?.content;
            if (!content) continue;

            if (filterThinkTags) {
              content = filterThinkTags(content);
              if (!content) continue;
            }

            yield content;
          } catch {
            // skip malformed SSE chunks
          }
        }
        if (done) break;
      }

      const trailing = filterThinkTags?.finish();
      if (trailing) yield trailing;
    } catch (error) {
      if ((error as Error).name === "AbortError" && abortController.signal.aborted) {
        if (!timeoutTriggered) return;
        throw target.kind === "self-hosted"
          ? providerError(PROVIDER_ERROR_CODES.TIMEOUT, selfHostedErrorContext)
          : new Error("Streaming request timed out");
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async *processTextStreamingAI(
    // Content is a string, or text+image parts when a screenshot rides along
    // (image-capable providers only — the caller drops it elsewhere).
    messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>,
    model: string,
    provider: string,
    config: ReasoningConfig & { systemPrompt: string },
    tools?: Record<string, import("ai").Tool>
  ): AsyncGenerator<AgentStreamChunk, void, unknown> {
    config = { ...config, inferenceScope: config.inferenceScope || "chatIntelligence" };
    // Both streaming transports share this owner so cancellation survives
    // asynchronous server and model setup.
    const abortController = new AbortController();
    this.streamAbortController = abortController;

    if (!tools) {
      try {
        const contentGen = this.processTextStreamingRaw(
          messages,
          model,
          provider,
          config,
          abortController
        );
        for await (const text of contentGen) {
          yield { type: "content", text };
        }
        yield { type: "done", finishReason: "stop" };
      } catch (error) {
        if (abortController.signal.aborted && (error as Error).name === "AbortError") return;
        throw error;
      } finally {
        if (this.streamAbortController === abortController) {
          this.streamAbortController = null;
        }
      }
      return;
    }

    const filterThinkTags = config.disableThinking !== false ? createStreamingThinkFilter() : null;
    const target = await this.resolveStreamingTarget(
      model,
      provider,
      config,
      abortController.signal
    );
    if (!target) {
      yield { type: "done", finishReason: "stop" };
      return;
    }
    model = await this.resolveTargetModel(target, model);
    const aiModel = getAIModel(
      model,
      target.apiKey,
      target.baseURL,
      // A tool step can outlast a model swap, so each request re-asks main for its server.
      target.kind === "local" ? localServerFetch(model) : undefined
    );
    const reasoningEffort = chosenReasoningEffort(
      target.kind === "self-hosted" ? "lan" : "local",
      model,
      config
    );

    if (abortController.signal.aborted) {
      yield { type: "done", finishReason: "stop" };
      return;
    }

    logger.logReasoning("AGENT_AI_SDK_STREAM_REQUEST", {
      model,
      kind: target.kind,
      hasTools: !!tools,
      toolCount: Object.keys(tools).length,
      messageCount: messages.length,
      hasScreenContext: hasImageContent(messages),
    });

    const result = streamText({
      model: aiModel,
      messages: messages.map((m) => ({
        role: m.role as "system" | "user" | "assistant",
        content: m.content,
      })) as import("ai").ModelMessage[],
      tools,
      stopWhen: stepCountIs(ReasoningService.MAX_TOOL_STEPS),
      prepareStep: ({ messages }) => ({ messages: compactTranscriptHistory(messages) }),
      abortSignal: abortController.signal,
      temperature: config.temperature ?? 0.3,
      maxOutputTokens: config.maxTokens || 4096,
      ...(reasoningEffort ? { providerOptions: { openai: { reasoningEffort } } } : {}),
    });

    let canFlushFilteredText = true;
    const finishFilteredText = (): string => {
      const trailing = filterThinkTags?.finish() ?? "";
      return canFlushFilteredText ? trailing : "";
    };

    try {
      for await (const chunk of result.fullStream) {
        if (chunk.type === "text-delta") {
          const text = filterThinkTags ? filterThinkTags(chunk.text) : chunk.text;
          if (text) yield { type: "content", text };
        } else if (chunk.type === "text-end" || chunk.type === "finish-step") {
          const trailing = finishFilteredText();
          if (trailing) yield { type: "content", text: trailing };
        } else if (chunk.type === "tool-call") {
          yield {
            type: "tool_calls",
            calls: [
              {
                id: chunk.toolCallId,
                name: chunk.toolName,
                arguments: JSON.stringify(chunk.input),
              },
            ],
          };
        } else if (chunk.type === "tool-result") {
          const output = chunk.output;
          const displayText =
            typeof output === "string" ? output : output?.error ? String(output.error) : "Done";
          // Successful object outputs become metadata so tool-result cards
          // (note cards) render. Only the registry's bare { error } wrapper is
          // a failure: a result carrying a status beside `error` reports its own.
          const isToolFailure =
            output && typeof output === "object" && "error" in output && !("status" in output);
          const metadata =
            output && typeof output === "object" && !isToolFailure
              ? (output as ToolMetadata)
              : undefined;
          yield {
            type: "tool_result",
            callId: chunk.toolCallId,
            toolName: chunk.toolName,
            displayText,
            ...(metadata ? { metadata } : {}),
            ...(isToolFailure ? { isError: true } : {}),
          };
        } else if (chunk.type === "tool-error") {
          // A call the SDK rejected (unknown tool, invalid input) never ran; without
          // a result it would read as cut off mid-send in the chat and its history.
          const cause = chunk.error;
          yield {
            type: "tool_result",
            callId: chunk.toolCallId,
            toolName: chunk.toolName,
            displayText: `Error: ${cause instanceof Error ? cause.message : String(cause)}`,
            isError: true,
          };
        } else if (chunk.type === "abort") {
          canFlushFilteredText = false;
          finishFilteredText();
        } else if (chunk.type === "error") {
          // streamText reports provider failures as error parts and then ends
          // the stream; swallowing them leaves callers with an empty reply and
          // no terminal signal. Re-throw unless we aborted on purpose.
          canFlushFilteredText = false;
          finishFilteredText();
          if (!abortController.signal.aborted) {
            const cause = (chunk as { error?: unknown }).error;
            throw cause instanceof Error ? cause : new Error(String(cause ?? "Stream failed"));
          }
        } else if (chunk.type === "finish") {
          const trailing = finishFilteredText();
          if (trailing) yield { type: "content", text: trailing };
          yield { type: "done", finishReason: chunk.finishReason };
        }
      }
    } catch (error) {
      canFlushFilteredText = false;
      finishFilteredText();
      if (abortController.signal.aborted) {
        yield { type: "done", finishReason: "stop" };
        return;
      }
      // Self-hosted failures arrive as AI SDK errors; local errors have their own keys.
      if (target.kind === "self-hosted") {
        const classified = asProviderError(error, { selfHosted: true, model, surface: "llm" });
        // The classified details already hold the status and the redacted body.
        const details = classified.technicalDetails;
        logger.warn(
          "Self-hosted chat stream failed",
          { status: details?.status, body: details?.underlyingError },
          "reasoning"
        );
        throw classified;
      }
      throw error;
    } finally {
      if (this.streamAbortController === abortController) {
        this.streamAbortController = null;
      }
    }
  }

  /** Aborts the chat/agent stream only (panel Esc, chat surface unmount). */
  cancelActiveStream(): void {
    this.streamAbortController?.abort();
    this.streamAbortController = null;
  }

  /**
   * Aborts everything in flight in this renderer: the chat stream plus every
   * single-shot request (cleanup, selection edit, titles). Used by the
   * dictation cancel path, never by chat lifecycle — a note or tab switch must
   * not kill unrelated reasoning work.
   */
  cancelAllRequests(): void {
    this.requestCancellationGeneration += 1;
    for (const controller of this.activeRequestControllers) controller.abort();
    this.activeRequestControllers.clear();
    this.cancelActiveStream();
  }

  async isAvailable(): Promise<boolean> {
    try {
      const settings = getSettings();
      if (settings.cleanupMode === "self-hosted") {
        const configured = !!settings.cleanupRemoteUrl?.trim();
        logger.logReasoning("AVAILABILITY_CHECK", { selfHosted: true, configured });
        return configured;
      }

      const localAvailable = !!(await window.electronAPI?.checkLocalReasoningAvailable?.());
      logger.logReasoning("AVAILABILITY_CHECK", { local: true, localAvailable });
      return localAvailable;
    } catch (error) {
      logger.logReasoning("AVAILABILITY_CHECK_ERROR", {
        error: (error as Error).message,
        stack: (error as Error).stack,
        name: (error as Error).name,
      });
      return false;
    }
  }

  destroy(): void {
    this.cancelAllRequests();
  }
}

export default new ReasoningService();
