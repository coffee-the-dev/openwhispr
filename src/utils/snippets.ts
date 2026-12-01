export interface Snippet {
  trigger: string;
  replacement: string;
}

// Mirrors the cap database.js enforces when it stores snippets.
export const MAX_SNIPPET_TRIGGER_LENGTH = 100;

interface SnippetMatcher {
  regex: RegExp;
  replacements: Map<string, string>;
}

export interface SnippetTriggerRange {
  /** Index of the trigger's first character. */
  start: number;
  /** Index one past the trigger's last character. */
  end: number;
}

let cachedSnippets: Snippet[] | null = null;
let cachedMatcher: SnippetMatcher | null = null;

// The regex /i flag can't case-fold Turkish İ (U+0130) or dotless ı
// (U+0131), and İ's toLowerCase() form is two code units ("i" + U+0307), so
// triggers like "İmza" never matched. Folding İ to a plain "i" gives Map
// keys a canonical form, and matching İ/ı explicitly in the pattern lets the
// regex find them in the transcript.
function foldCapitalIDot(value: string): string {
  return value.replace(/İ/g, "i");
}

function buildMatcher(snippets: Snippet[]): SnippetMatcher | null {
  const replacements = new Map<string, string>();
  for (const { trigger, replacement } of snippets) {
    const folded = foldCapitalIDot(trigger.trim().normalize("NFC"));
    const key = folded.toLowerCase();
    if (!key) continue;
    replacements.set(key, replacement);
    // An uppercase I in the trigger may mean Turkish ı as well as English i,
    // so register both readings; an explicit trigger wins over a variant.
    const dotlessKey = folded.replace(/I/g, "ı").toLowerCase();
    if (!replacements.has(dotlessKey)) replacements.set(dotlessKey, replacement);
  }
  if (replacements.size === 0) return null;

  // Longest-first so "investor ask" wins over a shorter "ask" trigger.
  const escaped = [...replacements.keys()]
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .map((t) => t.replace(/i/g, "[iİ]").replace(/ı/g, "[ıI]"));
  // Unicode-aware word boundaries — triggers never match inside a word.
  const regex = new RegExp(
    `(?<=^|[\\s\\p{P}\\p{S}])(?:${escaped.join("|")})(?=$|[\\s\\p{P}\\p{S}])`,
    "giu"
  );
  return { regex, replacements };
}

// Memoized against the snippets array reference (the settings store replaces
// the array on every change).
function getMatcher(snippets?: Snippet[] | null): SnippetMatcher | null {
  if (!Array.isArray(snippets) || snippets.length === 0) return null;
  if (snippets !== cachedSnippets) {
    cachedSnippets = snippets;
    cachedMatcher = buildMatcher(snippets);
  }
  return cachedMatcher;
}

// The pattern case-folds the Unicode way (/iu) while the keys are toLowerCase'd,
// so a match is not proof of a replacement: "[ıI]mza" matches a plain "imza",
// which is no key at all. Both callers resolve through here, so a reported range
// always means an expansion — wake-word suppression depends on it.
function resolveReplacement(match: string, replacements: Map<string, string>): string | undefined {
  const folded = foldCapitalIDot(match);
  return (
    replacements.get(folded.toLowerCase()) ??
    // An uppercase I can be capital dotless ı as well as English i.
    replacements.get(folded.replace(/I/g, "ı").toLowerCase())
  );
}

/**
 * Character ranges of every trigger occurrence, matched against `text` exactly
 * as given so the offsets index that same string. Wake-word detection uses
 * these to ignore an agent name that only appears because it opens a trigger
 * the user chose, such as "openwhispr review" (see `agentDetection`).
 */
export function findSnippetTriggerRanges(
  text: string,
  snippets?: Snippet[] | null
): SnippetTriggerRange[] {
  if (!text) return [];
  const matcher = getMatcher(snippets);
  if (!matcher) return [];
  return [...text.matchAll(matcher.regex)]
    .filter((match) => resolveReplacement(match[0], matcher.replacements) !== undefined)
    .map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
    }));
}

/** Variable names a snippet replacement may hold as `{{name}}`. */
export const SNIPPET_VARIABLE_NAMES = ["date", "time", "datetime", "locale"] as const;

export interface SnippetVariableContext {
  now?: Date;
  /** BCP 47 locale the date and time are written in; see `snippetLocale`. */
  locale?: string;
}

function runtimeLocale(): string | undefined {
  return typeof navigator !== "undefined" ? navigator.language : undefined;
}

/**
 * The locale snippet dates are written in. The app's UI language decides it;
 * the runtime locale (Chromium's, from the OS) only adds its region when the
 * UI language names none and both share a language, so an English UI on a
 * British system writes 18/11/2026 rather than 11/18/2026.
 */
export function snippetLocale(
  uiLanguage?: string | null,
  runtime: string | undefined = runtimeLocale()
): string {
  const fallback = runtime || "en";
  if (!uiLanguage) return fallback;
  if (uiLanguage.includes("-")) return uiLanguage;
  const runtimeLanguage = fallback.split("-")[0].toLowerCase();
  return runtimeLanguage === uiLanguage.toLowerCase() ? fallback : uiLanguage;
}

function snippetVariableValues(now: Date, locale: string): Map<string, string> {
  const format = (options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat(locale, options).format(now);
  const shortTime = new Intl.DateTimeFormat(locale, { timeStyle: "short" });
  // timeStyle knows whether a locale pads the hour (en-US 9:05 AM, de 09:05,
  // ja 9:05) but can't be combined with date fields, so datetime copies it
  // from how it writes 9 o'clock.
  const hourPadded =
    shortTime.formatToParts(new Date(2000, 0, 1, 9)).find((part) => part.type === "hour")?.value
      .length === 2;
  const dateParts = { year: "numeric", month: "2-digit", day: "2-digit" } as const;
  return new Map([
    ["date", format(dateParts)],
    ["time", shortTime.format(now)],
    [
      "datetime",
      format({ ...dateParts, hour: hourPadded ? "2-digit" : "numeric", minute: "2-digit" }),
    ],
    ["locale", locale],
  ]);
}

/**
 * Fill `{{date}}`, `{{time}}`, `{{datetime}}` and `{{locale}}` in a snippet's
 * saved text. Any other `{{…}}` is left as typed. There is no escape: a saved
 * snippet holding one of these exact names, from before they existed, now
 * fills it too, which is what someone typing it almost always meant.
 */
export function resolveSnippetVariables(
  text: string,
  { now = new Date(), locale = snippetLocale() }: SnippetVariableContext = {}
): string {
  if (!text.includes("{{")) return text;
  let values: Map<string, string> | undefined;
  return text.replace(/\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g, (placeholder, name: string) => {
    values ??= snippetVariableValues(now, locale);
    return values.get(name) ?? placeholder;
  });
}

/**
 * Replace every spoken trigger with its saved text in a single pass, filling
 * variables in that saved text only: a `{{date}}` the user dictated, or the
 * cleanup model wrote, is not a snippet's and stays as it is.
 */
export function expandSnippets(
  text: string,
  snippets?: Snippet[] | null,
  context: SnippetVariableContext = {}
): string {
  if (!text) return text;
  const matcher = getMatcher(snippets);
  if (!matcher) return text;
  const { regex, replacements } = matcher;
  // One clock for every replacement, so two stamps in one dictation agree.
  const variables = { now: context.now ?? new Date(), locale: context.locale ?? snippetLocale() };
  // NFC so a decomposed "I" + U+0307 in the transcript recombines into İ.
  return text.normalize("NFC").replace(regex, (match) => {
    const replacement = resolveReplacement(match, replacements);
    return replacement === undefined ? match : resolveSnippetVariables(replacement, variables);
  });
}

// Cleanup can change the surrounding prose and casing, but it must preserve
// the saved text each spoken trigger will insert, in order and with repeats.
export function preservesSnippetExpansions(
  spoken: string,
  rewritten: string,
  snippets?: Snippet[] | null
): boolean {
  const matcher = getMatcher(snippets);
  if (!matcher) return true;
  const replacementsIn = (text: string): string[] =>
    Array.from(text.normalize("NFC").matchAll(matcher.regex), ([match]) =>
      resolveReplacement(match, matcher.replacements)
    ).filter((replacement) => replacement !== undefined);
  const original = replacementsIn(spoken);
  const candidate = replacementsIn(rewritten);
  return (
    original.length === candidate.length &&
    original.every((replacement, index) => replacement === candidate[index])
  );
}

/**
 * Dictionary words plus snippet triggers — the hint list fed to the STT
 * prompt and cleanup-model dictionary suffix so triggers survive both.
 */
export function getDictionaryHintWords(
  settings?: {
    customDictionary?: string[] | null;
    snippets?: Snippet[] | null;
  } | null
): string[] {
  const dictionary = Array.isArray(settings?.customDictionary) ? settings.customDictionary : [];
  const snippets = Array.isArray(settings?.snippets) ? settings.snippets : [];
  if (snippets.length === 0) return [...dictionary];

  const triggers = snippets
    .map((s) => s?.trigger)
    .filter((t): t is string => typeof t === "string" && t.length > 0);
  return [...dictionary, ...triggers];
}

/**
 * Dictionary words for LLM prompts (cleanup, agent, translation, chat, notes):
 * every dictionary word, plus snippet triggers when asked for.
 */
export function getLlmDictionaryWords(
  settings: { customDictionary?: string[] | null; snippets?: Snippet[] | null } | null | undefined,
  { includeTriggers }: { includeTriggers: boolean }
): string[] {
  return includeTriggers
    ? getDictionaryHintWords(settings)
    : Array.isArray(settings?.customDictionary)
      ? [...settings.customDictionary]
      : [];
}
