import type { Message, ToolCallInfo } from "./types";
import { buildAgentRequestText } from "../../utils/agentSelectionContext";
import { estimateNoteTokens } from "../../helpers/noteChunking";

export interface HistoryMessage {
  role: string;
  content: string | Array<Record<string, unknown>>;
}

/**
 * How earlier turns' tool use reaches the model: as tool-call and tool-result
 * parts, as a [Tools used: …] note on the reply (servers whose chat templates
 * may not take tool messages), or not at all (no tools).
 */
export type ToolHistory = "parts" | "text" | "none";

// History is the newest whole messages within both limits. Tool messages
// count too: each replayed call adds two. A local or LAN server's context is
// small (llama-server starts at 16k, for the system prompt, tools, open note
// and answer too), so the history gets a small share of it.
const HISTORY_MAX_ENTRIES = 40;
export const HISTORY_MAX_TOKENS = 4_000;
const TRACE_ARG_MAX_CHARS = 80;
// Providers differ on call ids: some take only letters, digits, _ and -, and
// OpenAI-compatible servers at most 40 characters.
const CALL_ID_MAX_CHARS = 36;
const TRACE_OPENING = "[Tools used:";
const ECHOED_TRACE = /^\s*\[Tools used:[^\]\n]*\]\s*/;

// The one argument a trace may show per tool: a search query or a title.
// Anything else (note content, dictionary edits) is the user's drafted content
// and is never replayed.
const TRACE_ARGUMENT: Record<string, string> = {
  web_search: "query",
  search_notes: "query",
  create_note: "title",
};

const LEFT_OUT_NOTE = "Earlier messages in this conversation were left out to save space.";
const CUT_NOTE = "(The rest of this message was cut to save space.)";

// An older message cut to a third of the history, so one oversized paste or
// reply can't leave the request alone.
function cutToShare(m: Message, maxTokens: number): Message {
  const tokens = estimateNoteTokens(m.content);
  if (tokens <= maxTokens / 3) return m;
  const chars = Array.from(m.content);
  const kept = chars.slice(0, Math.floor((chars.length * maxTokens) / 3 / tokens)).join("");
  return { ...m, content: `${kept}\n${CUT_NOTE}` };
}

function traceArgument(call: ToolCallInfo): string | null {
  const field = TRACE_ARGUMENT[call.name];
  if (!field) return null;
  let args: unknown;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    return null;
  }
  return traceText((args as Record<string, unknown> | null)?.[field]);
}

/**
 * A call cut off before its result arrived may still have had its side effect
 * (a note write commits in main after Esc), unless the stop recorded that it
 * never ran.
 */
function cutOff(call: ToolCallInfo): boolean {
  return call.status === "executing" || call.status === "stopped";
}

function traceText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value
    .replace(/[\r\n"[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;
  // By code point, so a cut never leaves half a surrogate pair in every later request.
  const chars = Array.from(clean);
  return chars.length > TRACE_ARG_MAX_CHARS
    ? `${chars.slice(0, TRACE_ARG_MAX_CHARS).join("")}…`
    : clean;
}

/** Whether this turn offers the tool. */
type IsOffered = (toolName: string) => boolean;

// Older versions stored built-in help evidence as a synthetic tool call. It
// was never a model tool and must not teach future turns to invoke it.
function replayedCalls(toolCalls: ReadonlyArray<ToolCallInfo> | undefined): ToolCallInfo[] {
  return (toolCalls ?? []).filter((call) => call.name !== "grounded_product_help");
}

// Only a call to a tool this turn offers replays as tool messages: a provider
// may refuse a call to one it doesn't (web search turned off since). The rest
// stay as a trace note.
function splitByOffered(
  calls: ToolCallInfo[],
  isOffered: IsOffered
): { asParts: ToolCallInfo[]; noted: ToolCallInfo[] } {
  const asParts = calls.filter((call) => isOffered(call.name));
  return { asParts, noted: calls.filter((call) => !asParts.includes(call)) };
}

/**
 * A short record of the tools a turn called, so the model sees its own
 * precedent. Never results: query items and web results are other people's
 * text.
 */
export function toolTrace(toolCalls: ReadonlyArray<ToolCallInfo> | undefined): string {
  const entries = replayedCalls(toolCalls).map((call) => {
    const arg = traceArgument(call);
    return `${call.name}${arg ? ` ("${arg}")` : ""}${cutOff(call) ? " (outcome not recorded)" : ""}`;
  });
  return entries.length ? `${TRACE_OPENING} ${entries.join(", ")}]` : "";
}

function replayCallId(id: string, used: Set<string>): string {
  const base = id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, CALL_ID_MAX_CHARS) || "call";
  let replayed = base;
  for (let n = 2; used.has(replayed); n++) replayed = `${base}_${n}`;
  used.add(replayed);
  return replayed;
}

/**
 * One earlier call as the provider's own tool-call and tool-result messages,
 * carrying what the text trace does: the argument it may show, and its
 * outcome. A call with no recorded outcome is "done" or "failed", never its
 * result.
 */
function toolCallParts(call: ToolCallInfo, toolCallId: string): HistoryMessage[] {
  const field = TRACE_ARGUMENT[call.name];
  const arg = traceArgument(call);
  const status = cutOff(call)
    ? "outcome not recorded"
    : call.status === "error"
      ? "failed"
      : "done";
  const { name: toolName } = call;
  return [
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId, toolName, input: field && arg ? { [field]: arg } : {} },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId,
          toolName,
          output: { type: "text", value: JSON.stringify({ status }) },
        },
      ],
    },
  ];
}

/**
 * A reply as the user sees it: a model imitating the notes in its history must
 * not show, save or paste one. While streaming, a reply that is still only the
 * start of a note stays hidden until it can tell.
 */
export function withoutEchoedToolTrace(content: string): string {
  const opening = content.trimStart();
  if (!opening) return content;
  if (TRACE_OPENING.startsWith(opening)) return "";
  if (opening.startsWith(TRACE_OPENING) && !/[\]\n]/.test(opening)) return "";
  return content.replace(ECHOED_TRACE, "");
}

/**
 * The last messages as the model sees them, with earlier tool use on assistant
 * turns (see ToolHistory) and the selected text a request was about kept with
 * it. A reply with nothing left in it is left out (a card-only turn whose tool
 * isn't offered now, a stopped or failed one): some providers refuse an empty
 * assistant message. It starts with a user message: some providers refuse one
 * that starts with a reply or its tool calls, which a cut window can.
 */
export function toHistoryMessages(
  allMessages: ReadonlyArray<Message>,
  {
    toolHistory,
    isOffered = () => true,
    maxTokens = HISTORY_MAX_TOKENS,
  }: { toolHistory: ToolHistory; isOffered?: IsOffered; maxTokens?: number }
): HistoryMessage[] {
  // The request, the newest user message, always stays, however long it is.
  let request = allMessages.length - 1;
  while (request >= 0 && allMessages[request].role !== "user") request--;
  if (request < 0) return [];
  let messages = allMessages;
  const keptFrom = (): number => {
    let first = messages.length;
    for (let entries = 0, tokens = 0; first > 0; first--) {
      const replay = replayed(messages[first - 1], toolHistory, new Set(), isOffered);
      entries += replay.length;
      tokens += estimateNoteTokens(JSON.stringify(replay));
      const full = entries > HISTORY_MAX_ENTRIES || tokens > maxTokens;
      if (full && first - 1 < request) break;
    }
    while (messages[first].role !== "user") first++;
    return first;
  };
  let first = keptFrom();
  // Only the request fits: cut the older messages to share the room, so one
  // oversized paste or reply doesn't take every other message with it.
  if (first === request && request > 0) {
    messages = allMessages.map((m, i) => (i < request ? cutToShare(m, maxTokens) : m));
    first = keptFrom();
  }
  const callIds = new Set<string>();
  const kept = withoutEmptyReplies(messages.slice(first), (m) =>
    replayed(m, toolHistory, callIds, isOffered)
  );
  // A chat may open with a greeting, which the history skips anyway.
  const leftOut = first > allMessages.findIndex((m) => m.role === "user");
  if (leftOut && kept.length === 1) {
    return [{ ...kept[0], content: `${LEFT_OUT_NOTE}\n\n${kept[0].content}` }];
  }
  return kept;
}

// What a request left without a reply came to, between it and the next one.
const NO_REPLY: Partial<Record<string, string>> = {
  stopped: "(Stopped before a reply.)",
  interrupted: "(Stopped before a reply.)",
  error: "(The reply failed.)",
};

// A reply with nothing left in it is left out, and the requests on either side
// of it go as one message, with what became of the first: chat templates that
// need alternating roles (Mistral's, Gemma's) refuse two user messages in a row.
function withoutEmptyReplies(
  messages: ReadonlyArray<Message>,
  replay: (m: Message) => HistoryMessage[]
): HistoryMessage[] {
  const kept: HistoryMessage[] = [];
  let emptyReply: Message | null = null;
  for (const m of messages) {
    const [head, ...rest] = replay(m);
    if (!head) {
      emptyReply = m;
      continue;
    }
    const previous = kept.at(-1);
    if (
      emptyReply &&
      previous?.role === "user" &&
      head.role === "user" &&
      typeof previous.content === "string" &&
      typeof head.content === "string"
    ) {
      const outcome = NO_REPLY[emptyReply.turn?.status ?? ""];
      const joined = [previous.content, outcome, head.content].filter(Boolean).join("\n\n");
      kept[kept.length - 1] = { ...previous, content: joined };
    } else {
      kept.push(head);
    }
    kept.push(...rest);
    emptyReply = null;
  }
  return kept;
}

/** One message as the model sees it (see toHistoryMessages). */
function replayed(
  m: Message,
  toolHistory: ToolHistory,
  callIds: Set<string>,
  isOffered: IsOffered
): HistoryMessage[] {
  if (m.role === "user" && m.selectedContext) {
    return [
      {
        role: m.role,
        content: buildAgentRequestText(m.content, {
          text: m.selectedContext,
          sourceMessageId: "",
          source: m.selectedContextSource,
        }),
      },
    ];
  }
  const calls = m.role === "assistant" && toolHistory !== "none" ? replayedCalls(m.toolCalls) : [];
  const { asParts, noted } =
    toolHistory === "parts" ? splitByOffered(calls, isOffered) : { asParts: [], noted: calls };
  const content = [toolTrace(noted), m.content].filter((text) => text.trim()).join("\n\n");
  return [
    ...asParts.flatMap((call) => toolCallParts(call, replayCallId(call.id, callIds))),
    ...(content || m.role === "user" ? [{ role: m.role, content }] : []),
  ];
}
