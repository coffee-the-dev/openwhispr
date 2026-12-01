import { create } from "zustand";
import { getSettings, selectResolvedMeetingTranscription } from "./settingsStore";
import { resolveMeetingTranscriptionOptions } from "../helpers/meetingTranscriptionRouting";
import { followsSystemDefaultMic } from "../helpers/micSelectionRecovery";
import { resolvePreferredMicrophone } from "../helpers/microphoneSelection";
import { ActiveMicRecoveryController } from "../helpers/activeMicRecovery";
import { getBaseLanguageCode } from "../utils/languageSupport";
import {
  resolveInitialSpeakerCountOverride,
  resolveParticipantSpeakerCountSync,
} from "../utils/participants";
import type {
  MeetingSystemAudioInterruption,
  NoteItem,
  SystemAudioAccessResult,
  SystemAudioStrategy,
} from "../types/electron";
import type { CalendarAttendee } from "../types/calendar";
import {
  DEFAULT_SYSTEM_AUDIO_ACCESS,
  getDisplayCaptureModeForStrategy,
  getFallbackSystemAudioAccess,
  isRendererSystemAudioStrategy,
} from "../utils/systemAudioAccess";
import { DEFAULT_EXPECTED_SPEAKER_COUNT } from "../constants/speakerDetection.json";
import logger from "../utils/logger";
import {
  nameTranscriptSpeaker,
  normalizeTranscriptSegment,
  serializeTranscriptSegments,
  type TranscriptSpeakerLockSource,
  type TranscriptSpeakerStatus,
} from "../utils/transcriptSpeakerState";
import { parseSeedSegments } from "../utils/parseTranscriptSegments";
import {
  mergeSessionDiarization,
  resolveDiarizationTarget,
  selectBaseSegments,
} from "../utils/diarizationCompletion";
import { createSerialQueue } from "../utils/serialQueue";
import { reduceMeetingSegmentEvent, type MeetingSegmentEvent } from "./meetingSegmentReducer";
import {
  pickSpeakerForRange,
  pickIdentificationForPoint,
  pruneIdentifications,
  rangeOverlapMs,
  rangedLabelChanges,
  isWithinSpeech,
  retroactiveMayMoveRangedRow,
  takesRowFromOtherSpeaker,
} from "../helpers/speakerRangeMatch";
import {
  canStopMeetingRecordingSession,
  createMeetingRecordingStartCoordinator,
  createMeetingRecordingStopBarrier,
  createMeetingRecordingSessionId,
  teardownFailedMeetingRecordingSetup,
} from "../helpers/meetingRecordingSession";
import { persistFinalTranscriptAroundStop } from "../helpers/meetingTranscriptPersistence";

export interface TranscriptSegment {
  id: string;
  text: string;
  source: "mic" | "system";
  timestamp?: number;
  recordingStartTimestamp?: number;
  endTimestamp?: number;
  speaker?: string;
  speakerName?: string;
  speakerIsPlaceholder?: boolean;
  suggestedName?: string;
  suggestedProfileId?: number;
  speakerStatus?: TranscriptSpeakerStatus;
  speakerLocked?: boolean;
  speakerLockSource?: TranscriptSpeakerLockSource;
  /** A user named the current speaker, but later audio may still reassign the row. */
  speakerNameFromUser?: boolean;
}

export const SIDE_PANEL_BREAKPOINT_PX = 1024;

interface SpeakerIdentification {
  speakerId: string;
  displayName?: string | null;
  startTime: number;
  endTime: number;
  /** The window without its padding: the speaker's own audio. */
  speechStartTime?: number;
  speechEndTime?: number;
  /** An earlier window of a voice main just confirmed; it relabels rows but isn't the current speaker. */
  retroactive?: boolean;
  retainFromTime?: number;
  tentative?: boolean;
  rejudged?: boolean;
}

interface RecentSystemSpeaker {
  speakerId: string;
  speakerName: string | null;
  speakerIsPlaceholder: boolean;
  updatedAt: number;
}

interface MeetingRecordingState {
  isRecording: boolean;
  isTranscribing: boolean;
  recordingNoteId: number | null;
  recordingNoteTitle: string | null;
  recordingFolderId: number | null;
  /** Wall-clock start of the live recording. The note header's timer derives its
   * elapsed seconds from this, so switching notes — which remounts the editor —
   * keeps the real duration. Meaningful only while `isRecording`. */
  recordingStartedAt: number | null;
  segments: TranscriptSegment[];
  transcript: string;
  micPartial: string;
  systemPartial: string;
  systemPartialSpeakerId: string | null;
  systemPartialSpeakerName: string | null;
  diarizationSessionId: string | null;
  /** Latest diarization result published for UI mirroring; consumed (nulled) by the editor that applies it. */
  completedDiarization: { noteId: number; segments: TranscriptSegment[] } | null;
  /** A stopped session still detecting speakers, until its result is handled. */
  diarizing: { sessionId: string; noteId: number } | null;
  sessionDiarizationEnabled: boolean;
  sessionExpectedCount: number;
  userTouchedStepper: boolean;
  /** A live identification has arrived on this session's system stream. */
  liveSpeakerDetectionActive: boolean;
  error: string | null;
  /** Bumped on every error report so identical repeated errors still re-notify. */
  errorNonce: number;
  /** Latched once per recording when main reports the system-audio tap has produced only silence. */
  systemAudioSilentWarning: boolean;
  /** Most recent interruption; quiet warnings clear when audible system audio resumes. */
  systemAudioInterrupted: { recovering: boolean; reason: string } | null;
  /** Bumped on every interruption report so a repeated one still re-notifies. */
  systemAudioInterruptedNonce: number;
  systemAudioInterruptedDeliveredNonce: number;
  currentMicLevel: number;
  micCaptureStatus: "inactive" | "active" | "reconnecting" | "unavailable";
  /** The user muted the microphone for this recording; system audio keeps going. */
  micMuted: boolean;
  windowWidth: number;
}

const MEETING_AUDIO_BUFFER_SIZE = 800;
const MEETING_STOP_FLUSH_TIMEOUT_MS = 50;
const MEETING_MIC_PRIMARY_AUDIO_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
} as const;

const SYSTEM_SPEAKER_CARRY_FORWARD_MS = 8_000;

const buildTranscriptText = (segments: TranscriptSegment[]) =>
  segments
    .map((segment) => segment.text)
    .join(" ")
    .trim();

// Seeds come from synced transcript JSON, so an index past safe integers is ignored.
const getSpeakerNumericIndex = (speakerId?: string): number | null => {
  if (!speakerId) return null;
  const match = /^speaker_(\d+)$/.exec(speakerId);
  const index = match ? Number(match[1]) : null;
  return index != null && Number.isSafeInteger(index) ? index : null;
};

const isSegmentWithinIdentificationWindow = (
  segment: TranscriptSegment,
  identification: SpeakerIdentification
) => {
  if (segment.source !== "system" || segment.timestamp == null) return false;
  return (
    segment.timestamp >= identification.startTime && segment.timestamp <= identification.endTime
  );
};

const getMeetingTranscriptionOptions = () => {
  const state = getSettings();
  const resolved = selectResolvedMeetingTranscription(state);
  const language = getBaseLanguageCode(state.preferredLanguage);

  return resolveMeetingTranscriptionOptions({
    transcriptionMode: resolved.transcriptionMode,
    language,
    localProvider: resolved.localTranscriptionProvider,
    whisperModel: resolved.whisperModel,
    parakeetModel: resolved.parakeetModel,
    cohereModel: resolved.cohereModel,
    remoteTranscriptionUrl: resolved.remoteTranscriptionUrl,
    remoteTranscriptionModel: resolved.remoteTranscriptionModel,
  });
};

const stopMediaStream = (stream: MediaStream | null) => {
  try {
    stream?.getTracks().forEach((track) => track.stop());
  } catch {}
};

const getDisplayCaptureOptions = (mode: "loopback" | "portal") => {
  if (mode === "loopback") {
    return { video: true, audio: true };
  }

  return {
    video: true,
    audio: true,
    systemAudio: "include",
    windowAudio: "system",
    selfBrowserSurface: "exclude",
  } as DisplayMediaStreamOptions & {
    systemAudio?: "include";
    windowAudio?: "system";
    selfBrowserSurface?: "exclude";
  };
};

const requestSystemAudioDisplayStream = async (mode: "loopback" | "portal") => {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia(getDisplayCaptureOptions(mode));
    const audioTrack = stream.getAudioTracks()[0];

    if (!audioTrack) {
      stopMediaStream(stream);
      return { stream: null, error: new Error("No system-audio track was returned.") };
    }

    stream.getVideoTracks().forEach((track) => track.stop());
    return { stream, error: null };
  } catch (error) {
    return { stream: null, error: error as Error };
  }
};

const prepareMeetingSystemAudioCapture = (
  initialSystemAudioAccess: SystemAudioAccessResult,
  beginCapture: () => boolean
) => {
  const initialSystemAudioStrategy = initialSystemAudioAccess.strategy ?? "unsupported";
  const initialDisplayCaptureStrategy = isRendererSystemAudioStrategy(initialSystemAudioStrategy)
    ? initialSystemAudioStrategy
    : null;
  const systemCapturePromise =
    initialDisplayCaptureStrategy && beginCapture()
      ? requestSystemAudioDisplayStream(
          getDisplayCaptureModeForStrategy(initialDisplayCaptureStrategy)
        )
      : Promise.resolve({ stream: null, error: null });

  return {
    initialSystemAudioStrategy,
    initialDisplayCaptureStrategy,
    systemCapturePromise,
  };
};

const ensureRendererSystemAudioCapture = async ({
  initialDisplayCaptureStrategy,
  systemAudioStrategy,
  systemCaptureResult,
}: {
  initialDisplayCaptureStrategy: "loopback" | null;
  systemAudioStrategy: SystemAudioStrategy;
  systemCaptureResult: { stream: MediaStream | null; error: Error | null };
}) => {
  if (
    systemCaptureResult.stream ||
    systemCaptureResult.error ||
    !isRendererSystemAudioStrategy(systemAudioStrategy) ||
    initialDisplayCaptureStrategy
  ) {
    return systemCaptureResult;
  }

  return requestSystemAudioDisplayStream(getDisplayCaptureModeForStrategy(systemAudioStrategy));
};

const getMeetingWorkletBlobUrl = (() => {
  let blobUrl: string | null = null;

  return () => {
    if (blobUrl) return blobUrl;

    const code = `
const BUFFER_SIZE = ${MEETING_AUDIO_BUFFER_SIZE};
class MeetingPCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(BUFFER_SIZE);
    this._offset = 0;
    this._stopped = false;
    this.port.onmessage = (event) => {
      if (event.data === "stop") {
        if (this._offset > 0) {
          const partial = this._buffer.slice(0, this._offset);
          this.port.postMessage(partial.buffer, [partial.buffer]);
          this._buffer = new Int16Array(BUFFER_SIZE);
          this._offset = 0;
        }
        this._stopped = true;
      }
    };
  }
  process(inputs) {
    if (this._stopped) return false;
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      this._buffer[this._offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this._offset >= BUFFER_SIZE) {
        this.port.postMessage(this._buffer.buffer, [this._buffer.buffer]);
        this._buffer = new Int16Array(BUFFER_SIZE);
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("meeting-pcm-processor", MeetingPCMProcessor);
`;

    blobUrl = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
    return blobUrl;
  };
})();

export const primeMeetingWorklet = () => {
  getMeetingWorkletBlobUrl();
};

const getMeetingMicConstraints = async (
  refreshSystemDefault = false
): Promise<MediaStreamConstraints> => {
  try {
    const resolution = await resolvePreferredMicrophone({
      settings: getSettings(),
      refreshSystemDefault,
    });
    if (resolution.device?.deviceId) {
      logger.debug(
        "Resolved meeting microphone input",
        { mode: resolution.mode, status: resolution.status, label: resolution.device.label },
        "meeting"
      );
      return {
        audio: {
          deviceId: { exact: resolution.device.deviceId },
          ...MEETING_MIC_PRIMARY_AUDIO_CONSTRAINTS,
        },
      };
    }
  } catch (err) {
    logger.debug(
      "Failed to resolve microphone for meeting transcription",
      { error: (err as Error).message },
      "meeting"
    );
  }

  return { audio: MEETING_MIC_PRIMARY_AUDIO_CONSTRAINTS };
};

const createAudioPipeline = async ({
  stream,
  context,
  onChunk,
}: {
  stream: MediaStream;
  context: AudioContext;
  onChunk: (chunk: ArrayBuffer) => void;
}) => {
  if (context.state === "suspended") {
    await context.resume();
  }

  await context.audioWorklet.addModule(getMeetingWorkletBlobUrl());

  const source = context.createMediaStreamSource(stream);
  const processor = new AudioWorkletNode(context, "meeting-pcm-processor");
  const silentGain = context.createGain();
  silentGain.gain.value = 0;

  processor.port.onmessage = (event) => {
    const chunk = event.data;
    if (!(chunk instanceof ArrayBuffer)) return;
    onChunk(chunk);
  };

  source.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(context.destination);

  return { source, processor };
};

// Detach the AudioContext from hardware output — when BT headphones switch to
// HFP, the default-output context can stall on the sample-rate mismatch.
const detachFromOutputDevice = async (ctx: AudioContext) => {
  if ("setSinkId" in ctx) {
    try {
      await (ctx as unknown as { setSinkId: (cfg: { type: string }) => Promise<void> }).setSinkId({
        type: "none",
      });
    } catch {}
  }
};

const flushAndDisconnectProcessor = async (processor: AudioWorkletNode | null) => {
  if (!processor) return;

  try {
    processor.port.postMessage("stop");
    await new Promise((resolve) => {
      window.setTimeout(resolve, MEETING_STOP_FLUSH_TIMEOUT_MS);
    });
  } catch {}

  processor.port.onmessage = null;
  processor.disconnect();
};

let segmentCounter = 0;

// Pipeline lives in module scope — not on React refs — so it survives
// view changes and re-mounts of the consumer view.
let micContext: AudioContext | null = null;
let micSource: MediaStreamAudioSourceNode | null = null;
let micProcessor: AudioWorkletNode | null = null;
let micStream: MediaStream | null = null;
let micAnalyser: AnalyserNode | null = null;
let micRecovery: ActiveMicRecoveryController | null = null;
let systemContext: AudioContext | null = null;
let systemSource: MediaStreamAudioSourceNode | null = null;
let systemProcessor: AudioWorkletNode | null = null;
let systemStream: MediaStream | null = null;
let isRecordingFlag = false;
let isStartingFlag = false;
let activeRecordingSessionId: string | null = null;
const meetingRecordingStartCoordinator = createMeetingRecordingStartCoordinator();
const meetingRecordingStopBarrier = createMeetingRecordingStopBarrier();
let segmentsRefValue: TranscriptSegment[] = [];
// A resumed note seeds the recording with its earlier transcript, but that
// session's diarization covers only its own audio, so its result must not be
// matched against the seeded rows. Keyed by diarization session at stop.
let sessionSeedLength = 0;
let recordingSequence = 0;
let lastStoppingSequence = 0;
interface DiarizationSeed {
  noteId: number | null;
  sequence: number;
  seedLength: number;
  savedRowCount: number | null;
  fallbackTranscript: string;
}
const seedByDiarizationSession = new Map<string, DiarizationSeed>();
const enqueueDiarizationCompletion = createSerialQueue();
let ipcCleanups: Array<() => void> = [];
let speakerIdentifications: SpeakerIdentification[] = [];
// Local-model rows arrive after the identifications that heard them, so each one
// keeps the end of its audio range (it starts at the row's timestamp) and is picked
// again from the kept identifications whenever a new one hears part of it.
const segmentRangeEnds = new Map<string, number>();
// A point label based on padding or a tentative window can still move after naming.
const unsettledPointRows = new Set<string>();
let nextPlaceholderSpeakerIndex = 0;
// First speaker index this session owns; a resumed note's earlier sessions keep the
// ids below it. Main may raise it (see _resolveMeetingSpeakerIndexBase).
let sessionSpeakerIndexBase = 0;
let systemPartialSpeakerIdValue: string | null = null;
let recentSystemSpeaker: RecentSystemSpeaker | null = null;
let speakerLocks: Map<string, string> = new Map();
let pushConfigTimeout: ReturnType<typeof setTimeout> | null = null;
let sessionSystemAudioActive = false;
// True while the recording's own note is deleted mid-recording, so a live save
// never writes the transcript back onto its tombstone.
let recordingNoteDeleted = false;

export const useMeetingRecordingStore = create<MeetingRecordingState>()(() => ({
  isRecording: false,
  isTranscribing: false,
  recordingNoteId: null,
  recordingNoteTitle: null,
  recordingFolderId: null,
  recordingStartedAt: null,
  segments: [],
  transcript: "",
  micPartial: "",
  systemPartial: "",
  systemPartialSpeakerId: null,
  systemPartialSpeakerName: null,
  diarizationSessionId: null,
  completedDiarization: null,
  diarizing: null,
  sessionDiarizationEnabled:
    (getSettings() as { speakerDiarizationEnabled?: boolean }).speakerDiarizationEnabled ?? true,
  sessionExpectedCount: DEFAULT_EXPECTED_SPEAKER_COUNT,
  userTouchedStepper: false,
  liveSpeakerDetectionActive: false,
  error: null,
  errorNonce: 0,
  systemAudioSilentWarning: false,
  systemAudioInterrupted: null,
  systemAudioInterruptedNonce: 0,
  systemAudioInterruptedDeliveredNonce: 0,
  currentMicLevel: 0,
  micCaptureStatus: "inactive",
  micMuted: false,
  windowWidth: typeof window !== "undefined" ? window.innerWidth : SIDE_PANEL_BREAKPOINT_PX,
}));

function setSessionSystemAudioActive(active: boolean): void {
  sessionSystemAudioActive = active;
  if (!active && useMeetingRecordingStore.getState().liveSpeakerDetectionActive) {
    useMeetingRecordingStore.setState({ liveSpeakerDetectionActive: false });
  }
}

function reportMeetingError(error: string, extra: Partial<MeetingRecordingState> = {}): void {
  useMeetingRecordingStore.setState((state) => ({
    ...extra,
    error,
    errorNonce: state.errorNonce + 1,
  }));
}

export const getMicAnalyser = (): AnalyserNode | null => micAnalyser;

// A disabled track keeps delivering silent frames on the same clock, so the
// provider socket, the audio timeline and the mic gate all carry on as if the
// user had simply stopped talking. The meeting app's own mic is untouched.
const applyMicMuted = (stream: MediaStream | null, muted: boolean): void => {
  stream?.getAudioTracks().forEach((track) => {
    track.enabled = !muted;
  });
};

export function setMicMuted(muted: boolean): void {
  if (!isRecordingFlag) return;
  if (useMeetingRecordingStore.getState().micMuted === muted) return;
  applyMicMuted(micStream, muted);
  useMeetingRecordingStore.setState(
    muted ? { micMuted: true, micPartial: "", currentMicLevel: 0 } : { micMuted: false }
  );
  logger.debug("Meeting microphone mute changed", { muted }, "meeting");
  // Main's auto-end can't hear the room through a muted mic. A start still
  // connecting resends this once its session is live.
  if (activeRecordingSessionId) {
    void window.electronAPI
      ?.meetingTranscriptionSetMicMuted?.(activeRecordingSessionId, muted)
      .catch(() => undefined);
  }
}

export const getActiveRecordingSessionId = (): string | null => activeRecordingSessionId;

function pushConfig(enabled: boolean, expectedCount: number, countIsExplicit: boolean) {
  if (pushConfigTimeout) clearTimeout(pushConfigTimeout);
  pushConfigTimeout = setTimeout(() => {
    (
      window.electronAPI as unknown as {
        setMeetingSessionSpeakerConfig?: (config: {
          enabled: boolean;
          expectedCount: number;
          countIsExplicit: boolean;
        }) => void;
      }
    )?.setMeetingSessionSpeakerConfig?.({ enabled, expectedCount, countIsExplicit });
  }, 150);
}

export function setSessionDiarizationEnabled(enabled: boolean): void {
  useMeetingRecordingStore.setState({ sessionDiarizationEnabled: enabled });
  // The toggle only carries the count along — it is explicit solely when the
  // user has actually touched the stepper, so roster refreshes stay possible.
  const state = useMeetingRecordingStore.getState();
  pushConfig(enabled, state.sessionExpectedCount, state.userTouchedStepper);
  const noteId = useMeetingRecordingStore.getState().recordingNoteId;
  if (noteId != null) {
    window.electronAPI?.updateNote?.(noteId, { diarization_enabled: enabled ? 1 : 0 });
  }
}

export function setSessionExpectedCount(count: number): void {
  // The user's own count has no upper bound.
  const clamped = Math.max(1, Math.trunc(count));
  useMeetingRecordingStore.setState({
    sessionExpectedCount: clamped,
    userTouchedStepper: true,
  });
  pushConfig(useMeetingRecordingStore.getState().sessionDiarizationEnabled, clamped, true);
  const noteId = useMeetingRecordingStore.getState().recordingNoteId;
  if (noteId != null) {
    window.electronAPI?.updateNote?.(noteId, { expected_speaker_count: clamped });
  }
}

// Instant stepper feedback when the roster changes mid-recording. The
// authoritative cap update happens in main (db-update-note →
// _refreshMeetingSpeakerConfigFromNote), which broadcasts
// meeting-session-speaker-config-updated back to this store — so no pushConfig
// here, or the config would be marked as an explicit stepper choice.
export function syncSessionExpectedCountFromParticipants(
  noteId: number,
  participants: readonly CalendarAttendee[]
): void {
  const state = useMeetingRecordingStore.getState();
  const expectedCount = resolveParticipantSpeakerCountSync({
    recordingNoteId: state.recordingNoteId,
    noteId,
    userTouchedStepper: state.userTouchedStepper,
    currentExpectedCount: state.sessionExpectedCount,
    participants,
  });
  if (expectedCount == null) return;

  const clamped = Math.max(1, expectedCount);
  if (clamped === state.sessionExpectedCount) return;

  useMeetingRecordingStore.setState({ sessionExpectedCount: clamped });
}

function setSystemPartialSpeakerIdentity(speakerId: string | null, speakerName: string | null) {
  systemPartialSpeakerIdValue = speakerId;
  useMeetingRecordingStore.setState({
    systemPartialSpeakerId: speakerId,
    systemPartialSpeakerName: speakerName,
  });
}

interface HeardSpeaker {
  speakerId: string;
  displayName: string | null;
  overlapMs: number;
}

function labelRangedSegment(segment: TranscriptSegment, heard: HeardSpeaker): TranscriptSegment {
  // Another speaker's name must never stay on a row that turned out to be someone else.
  const keptName = segment.speaker === heard.speakerId ? segment.speakerName : undefined;
  return normalizeTranscriptSegment({
    ...segment,
    speaker: heard.speakerId,
    speakerName: heard.displayName ?? keptName,
    speakerIsPlaceholder: false,
    speakerStatus: "confirmed",
  });
}

function labelSegmentByRange(
  segment: TranscriptSegment,
  start: number,
  end: number
): TranscriptSegment {
  segmentRangeEnds.set(segment.id, end);
  const heard: HeardSpeaker | null = pickSpeakerForRange(speakerIdentifications, start, end);
  return heard ? labelRangedSegment(segment, heard) : segment;
}

function relabelRangedSegment(
  segment: TranscriptSegment,
  end: number,
  identification: SpeakerIdentification
): TranscriptSegment {
  const start = segment.timestamp;
  // Only rows in this identification's audio can change; re-picking the rest would
  // let a label flip as old identifications age out.
  if (
    start == null ||
    rangeOverlapMs(start, end, identification.startTime, identification.endTime) <= 0 ||
    !retroactiveMayMoveRangedRow(segment, start, end, identification, speakerIdentifications)
  ) {
    return segment;
  }
  const heard: HeardSpeaker | null = pickSpeakerForRange(speakerIdentifications, start, end);
  return heard && rangedLabelChanges(segment, heard) ? labelRangedSegment(segment, heard) : segment;
}

function applySpeakerIdentification(
  segment: TranscriptSegment,
  identification: SpeakerIdentification
): TranscriptSegment {
  if (segment.source !== "system" || segment.speakerLocked) return segment;

  const rangeEnd = segmentRangeEnds.get(segment.id);
  if (rangeEnd != null) return relabelRangedSegment(segment, rangeEnd, identification);

  if (!isSegmentWithinIdentificationWindow(segment, identification)) return segment;

  const timestamp = segment.timestamp as number;
  const inSpeech = isWithinSpeech(identification, timestamp);
  const isConfirmed =
    segment.speaker && !segment.speakerIsPlaceholder && segment.speakerStatus !== "provisional";
  if (isConfirmed && !takesRowFromOtherSpeaker(segment, timestamp, identification)) {
    if (inSpeech && !identification.tentative) unsettledPointRows.delete(segment.id);
    return segment;
  }

  // An identification without a speech range is taken at its word.
  if (!identification.tentative && (inSpeech || identification.speechStartTime == null)) {
    unsettledPointRows.delete(segment.id);
  } else {
    unsettledPointRows.add(segment.id);
  }

  // A provisional row can carry the previous speaker's name; it stays with that speaker.
  const keptName = segment.speaker === identification.speakerId ? segment.speakerName : undefined;
  return normalizeTranscriptSegment({
    ...segment,
    speaker: identification.speakerId,
    speakerName: identification.displayName ?? keptName,
    speakerIsPlaceholder: false,
    speakerStatus: "confirmed",
  });
}

// A system row this session hasn't confirmed was only carried onto its speaker,
// so it shows the user's name for them but stays movable until an identification
// confirms it. So does a row given a tentative label or heard through padding alone, until
// its speaker is heard in the row's own audio. A local-model row is never locked either, even once confirmed: it
// is picked from whichever identifications overlap it so far, and a new voice
// answering inside the previous speaker's window is picked for them until its own
// (retroactive) window arrives; the re-pick keeps or drops the name. Other
// confirmed and already locked system rows, an earlier session's rows (nothing can
// confirm them now), and mic rows are locked under the name.
function nameSpeakerRow(segment: TranscriptSegment, name: string): TranscriptSegment {
  const patch = {
    speakerName: name,
    speakerIsPlaceholder: false,
    suggestedName: undefined,
    suggestedProfileId: undefined,
  };
  if (
    segment.source === "system" &&
    !segment.speakerLocked &&
    (segment.speakerStatus !== "confirmed" ||
      segmentRangeEnds.has(segment.id) ||
      unsettledPointRows.has(segment.id)) &&
    !isEarlierSessionSpeaker(segment.speaker)
  ) {
    return normalizeTranscriptSegment({ ...segment, ...patch, speakerNameFromUser: true });
  }
  return nameTranscriptSpeaker(segment, patch);
}

function applyUserSpeakerName(segment: TranscriptSegment): TranscriptSegment {
  if (segment.speakerLocked || !segment.speaker) return segment;
  const lockedName = speakerLocks.get(segment.speaker);
  if (lockedName) return nameSpeakerRow(segment, lockedName);
  return segment.speakerNameFromUser ? { ...segment, speakerNameFromUser: undefined } : segment;
}

function rememberSystemSpeaker(
  speakerId: string | null,
  speakerName: string | null,
  speakerIsPlaceholder: boolean,
  updatedAt = Date.now()
) {
  recentSystemSpeaker = speakerId
    ? {
        speakerId,
        speakerName,
        speakerIsPlaceholder,
        updatedAt,
      }
    : null;
}

function getRecentSystemSpeaker(nowMs: number) {
  if (!recentSystemSpeaker) return null;
  return nowMs - recentSystemSpeaker.updatedAt <= SYSTEM_SPEAKER_CARRY_FORWARD_MS
    ? recentSystemSpeaker
    : null;
}

function reserveSpeakerIndex(speakerId?: string) {
  const idx = getSpeakerNumericIndex(speakerId);
  if (idx == null) return;
  nextPlaceholderSpeakerIndex = Math.max(nextPlaceholderSpeakerIndex, idx + 1);
}

function isEarlierSessionSpeaker(speakerId?: string): boolean {
  const idx = getSpeakerNumericIndex(speakerId);
  return idx != null && idx < sessionSpeakerIndexBase;
}

function adoptSpeakerIndexBase(base: number | undefined): void {
  if (base == null || base <= sessionSpeakerIndexBase) return;
  sessionSpeakerIndexBase = base;
  nextPlaceholderSpeakerIndex = Math.max(nextPlaceholderSpeakerIndex, base);
}

// Other-speaker cap is expectedCount - 1 (the mic track is "you"), so live labels
// can't climb past the count on the stepper. With no count set the stepper follows
// main's confirmed speakers, so the cap only reaches ids main already confirmed.
// The cap counts this session's speakers, so it starts at the session's base.
function mintPlaceholderSpeakerId(): string {
  const expected = useMeetingRecordingStore.getState().sessionExpectedCount;
  const cap = Math.max(1, expected - 1);
  const index = Math.min(nextPlaceholderSpeakerIndex, sessionSpeakerIndexBase + cap - 1);
  nextPlaceholderSpeakerIndex = Math.max(nextPlaceholderSpeakerIndex, index + 1);
  return `speaker_${index}`;
}

function assignProvisionalSpeaker(segment: TranscriptSegment): TranscriptSegment {
  if (segment.source !== "system" || segment.speaker) return segment;

  const nowMs = segment.timestamp ?? Date.now();
  if (systemPartialSpeakerIdValue) {
    reserveSpeakerIndex(systemPartialSpeakerIdValue);
    return normalizeTranscriptSegment({
      ...segment,
      speaker: systemPartialSpeakerIdValue,
      speakerIsPlaceholder: true,
      speakerStatus: "provisional",
    });
  }

  const recent = getRecentSystemSpeaker(nowMs);
  if (recent?.speakerId) {
    reserveSpeakerIndex(recent.speakerId);
    return normalizeTranscriptSegment({
      ...segment,
      speaker: recent.speakerId,
      speakerName: recent.speakerName ?? undefined,
      speakerIsPlaceholder: recent.speakerIsPlaceholder,
      speakerStatus: "provisional",
    });
  }

  const previousSystemSegment = [...segmentsRefValue].reverse().find(
    (candidate) =>
      candidate.source === "system" &&
      candidate.speaker &&
      // A seeded row from a session that just ended is not this session's voice.
      !isEarlierSessionSpeaker(candidate.speaker) &&
      candidate.timestamp != null &&
      nowMs - candidate.timestamp <= SYSTEM_SPEAKER_CARRY_FORWARD_MS
  );

  if (previousSystemSegment?.speaker) {
    reserveSpeakerIndex(previousSystemSegment.speaker);
    return normalizeTranscriptSegment({
      ...segment,
      speaker: previousSystemSegment.speaker,
      speakerName: previousSystemSegment.speakerName,
      speakerIsPlaceholder: true,
      speakerStatus: "provisional",
    });
  }

  const speakerId = mintPlaceholderSpeakerId();

  return normalizeTranscriptSegment({
    ...segment,
    speaker: speakerId,
    speakerIsPlaceholder: true,
    speakerStatus: "provisional",
  });
}

async function releaseSystemAudioCapture(): Promise<void> {
  await flushAndDisconnectProcessor(systemProcessor);
  systemProcessor = null;

  systemSource?.disconnect();
  systemSource = null;

  stopMediaStream(systemStream);
  systemStream = null;

  try {
    await systemContext?.close();
  } catch {}
  systemContext = null;
}

async function cleanup(): Promise<void> {
  micRecovery?.stop();
  micRecovery = null;
  await flushAndDisconnectProcessor(micProcessor);
  micProcessor = null;

  micSource?.disconnect();
  micSource = null;

  micAnalyser?.disconnect();
  micAnalyser = null;

  try {
    micStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  micStream = null;
  useMeetingRecordingStore.setState({ micCaptureStatus: "inactive" });

  try {
    await micContext?.close();
  } catch {}
  micContext = null;

  await releaseSystemAudioCapture();

  ipcCleanups.forEach((fn) => fn());
  ipcCleanups = [];
  // A debounced config push firing after stop would repopulate the session
  // config main just cleared, leaking this session's count into the next one.
  if (pushConfigTimeout) {
    clearTimeout(pushConfigTimeout);
    pushConfigTimeout = null;
  }
  isRecordingFlag = false;
  isStartingFlag = false;
  setSessionSystemAudioActive(false);
}

export interface StartRecordingArgs {
  noteId: number | null;
  noteTitle: string | null;
  folderId: number | null;
  seedSegments?: TranscriptSegment[];
  noteTranscript?: string | null;
  diarizationEnabled?: boolean | null;
  expectedCount?: number | null;
  expectedCountIsExplicit?: boolean;
  autoEndEligible: boolean;
  startSource?: string;
  canAutoStart?: () => boolean;
}

export type StartRecordingResult = boolean | "cancelled";

// Resolves false only when an automatic start loses its consent or the note it
// resumes is gone. An automatic start cancelled before main setup reports
// "cancelled" so its note session can be released without restoring the layout.
// Setup failures remain accepted and are reported through the store.
export async function startRecording(args: StartRecordingArgs): Promise<StartRecordingResult> {
  if (isRecordingFlag && !isStartingFlag) return true;
  // An automatic request must observe a pending start's outcome before its own
  // note session can be released. Live recordings and explicit starts stay accepted.
  if (isStartingFlag && !args.canAutoStart) return true;
  if (args.canAutoStart && !args.canAutoStart()) return false;
  const sessionId = createMeetingRecordingSessionId();
  const refreshResumeSeed =
    args.noteId != null &&
    args.seedSegments === undefined &&
    args.noteTranscript !== undefined &&
    (useMeetingRecordingStore.getState().recordingNoteId === args.noteId ||
      Array.from(seedByDiarizationSession.values()).some(
        (pending) => pending.noteId === args.noteId
      ));
  let automaticStartSuppressed = false;
  let automaticStartCancelled = false;
  let startRefused = false;
  const setup = meetingRecordingStartCoordinator.runStart(sessionId, async (startOperation) => {
    if (isRecordingFlag || isStartingFlag) return;

    await meetingRecordingStopBarrier.waitForPendingStop();
    if (!startOperation.isCurrent()) {
      automaticStartCancelled = Boolean(args.canAutoStart);
      return;
    }
    if (isRecordingFlag || isStartingFlag) return;
    if (args.canAutoStart && !args.canAutoStart()) {
      automaticStartSuppressed = true;
      return;
    }
    const api = window.electronAPI;
    const adoptSeed = (seed: TranscriptSegment[]): boolean => {
      if (!startOperation.isCurrent()) return false;
      if (args.canAutoStart && !args.canAutoStart()) {
        automaticStartSuppressed = true;
        return false;
      }
      isStartingFlag = true;
      activeRecordingSessionId = sessionId;
      const initialEnabled =
        args.diarizationEnabled ??
        (getSettings() as { speakerDiarizationEnabled?: boolean }).speakerDiarizationEnabled ??
        true;
      const initialCount = Math.max(1, args.expectedCount ?? DEFAULT_EXPECTED_SPEAKER_COUNT);

      logger.info("Meeting transcription starting...", {}, "meeting");
      for (const pending of seedByDiarizationSession.values()) {
        if (pending.noteId === args.noteId && pending.savedRowCount === null) {
          // A failed stop write may have left only the last periodic save on
          // disk. This is the actual boundary before the resumed recording adds rows.
          pending.savedRowCount = Math.max(0, seed.length - pending.seedLength);
        }
      }
      const locks = new Map<string, string>();
      let maxSpeakerIndex = -1;
      for (const s of seed) {
        const idx = getSpeakerNumericIndex(s.speaker);
        if (idx != null && idx > maxSpeakerIndex) maxSpeakerIndex = idx;
        // Named speakers carry their name as confirmed (older notes: locked).
        const named = s.speakerLocked || s.speakerStatus === "confirmed";
        if (named && s.speaker && s.speakerName && !s.speakerIsPlaceholder) {
          locks.set(s.speaker, s.speakerName);
        }
      }

      segmentsRefValue = seed;
      recordingSequence++;
      sessionSeedLength = seed.length;
      speakerIdentifications = [];
      segmentRangeEnds.clear();
      unsettledPointRows.clear();
      sessionSpeakerIndexBase = maxSpeakerIndex + 1;
      nextPlaceholderSpeakerIndex = sessionSpeakerIndexBase;
      recentSystemSpeaker = null;
      speakerLocks = locks;
      systemPartialSpeakerIdValue = null;
      setSessionSystemAudioActive(false);
      recordingNoteDeleted = false;

      useMeetingRecordingStore.setState({
        isRecording: true,
        isTranscribing: true,
        recordingNoteId: args.noteId,
        recordingNoteTitle: args.noteTitle,
        recordingFolderId: args.folderId,
        recordingStartedAt: Date.now(),
        sessionDiarizationEnabled: initialEnabled,
        sessionExpectedCount: initialCount,
        userTouchedStepper: resolveInitialSpeakerCountOverride(
          args.expectedCount,
          args.expectedCountIsExplicit
        ),
        segments: seed,
        transcript: buildTranscriptText(seed),
        micPartial: "",
        systemPartial: "",
        systemPartialSpeakerId: null,
        systemPartialSpeakerName: null,
        diarizationSessionId: null,
        completedDiarization: null,
        error: null,
        systemAudioSilentWarning: false,
        systemAudioInterrupted: null,
        micCaptureStatus: "inactive",
        micMuted: false,
      });

      isRecordingFlag = true;
      return true;
    };

    let adopted = false;
    if (refreshResumeSeed && args.noteId != null && api?.getNote) {
      const noteId = args.noteId;
      const cancelled = new Promise<false>((resolve) =>
        startOperation.onCancel(() => resolve(false))
      );
      try {
        // A prior completion may save late words while the note is read. Read and
        // adopt the seed in its queue so a later completion sees the resumed capture.
        const resume = enqueueDiarizationCompletion(async () => {
          if (!startOperation.isCurrent()) return false;
          const note = await Promise.race([api.getNote(noteId), cancelled]);
          if (!startOperation.isCurrent()) return false;
          if (!note) {
            automaticStartCancelled = Boolean(args.canAutoStart);
            if (!args.canAutoStart) reportMeetingError("noteUnavailable");
            startRefused = true;
            return false;
          }
          return adoptSeed(parseSeedSegments(note.transcript));
        });
        adopted = await Promise.race([resume, cancelled]);
      } catch (error) {
        if (startOperation.isCurrent()) {
          reportMeetingError((error as Error).message);
          startRefused = true;
        }
      }
    } else {
      adopted = adoptSeed(args.seedSegments ?? parseSeedSegments(args.noteTranscript));
    }
    if (!adopted) {
      if (!startOperation.isCurrent()) automaticStartCancelled = Boolean(args.canAutoStart);
      return;
    }

    const isCurrentStart = () =>
      startOperation.isCurrent() && activeRecordingSessionId === sessionId;
    let captureStarted = false;
    // Consent remains live until the first capture request, then stays latched
    // while the recording's other sources and connection finish starting.
    const beginCapture = (): boolean => {
      if (!captureStarted && args.canAutoStart && !args.canAutoStart())
        automaticStartSuppressed = true;
      if (automaticStartSuppressed || !isCurrentStart()) return false;
      captureStarted = true;
      return true;
    };

    let systemAudioAvailabilityResolved = false;
    let pendingSystemAudioInterruption: MeetingSystemAudioInterruption | null = null;
    const publishSystemAudioInterruption = (data: MeetingSystemAudioInterruption): void => {
      logger.warn("Meeting system audio was interrupted", data, "meeting");
      useMeetingRecordingStore.setState((state) => ({
        liveSpeakerDetectionActive: false,
        systemAudioInterrupted: {
          recovering: data.recovering === true,
          reason: data.reason,
        },
        systemAudioInterruptedNonce: state.systemAudioInterruptedNonce + 1,
      }));
    };
    let setupSystemCaptureResult: { stream: MediaStream | null; error: Error | null } = {
      stream: null,
      error: null,
    };
    const releaseSession = () => {
      if (activeRecordingSessionId === sessionId) activeRecordingSessionId = null;
    };
    // A start that is no longer current was cancelled by a stop; otherwise its setup failed.
    const stopScopedMainOnce = () =>
      startOperation.stopMainOnce(async () => {
        await window.electronAPI?.meetingTranscriptionStop?.(sessionId).catch(() => undefined);
      });
    const teardownStart = async () => {
      if (args.canAutoStart && !captureStarted && !startOperation.isCurrent())
        automaticStartCancelled = true;
      stopMediaStream(setupSystemCaptureResult.stream);
      setupSystemCaptureResult = { stream: null, error: null };
      isRecordingFlag = false;
      isStartingFlag = false;
      useMeetingRecordingStore.setState({ micMuted: false });
      await teardownFailedMeetingRecordingSetup({
        stopBarrier: meetingRecordingStopBarrier,
        cleanup,
        stopMain: stopScopedMainOnce,
        releaseSession,
      });
    };

    // Nothing was captured, so nothing of this start stays on screen.
    const endSuppressedStart = async () => {
      segmentsRefValue = [];
      useMeetingRecordingStore.setState({
        isRecording: false,
        isTranscribing: false,
        recordingNoteId: null,
        recordingNoteTitle: null,
        recordingFolderId: null,
        recordingStartedAt: null,
        segments: [],
        transcript: "",
      });
      await teardownStart();
    };

    try {
      // Main capture can fail while microphone permission is still pending.
      // Keep its latest report until setup establishes whether this session
      // actually has system audio, including a possible mic-only fallback.
      const interruptedCleanup = window.electronAPI?.onMeetingSystemAudioInterrupted?.((data) => {
        if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
        if (!systemAudioAvailabilityResolved) {
          pendingSystemAudioInterruption = data;
        } else if (sessionSystemAudioActive) {
          publishSystemAudioInterruption(data);
        }
      });
      const resumedCleanup = window.electronAPI?.onMeetingSystemAudioResumed?.(() => {
        if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
        if (pendingSystemAudioInterruption?.reason === "gone_quiet") {
          pendingSystemAudioInterruption = null;
        }
        if (useMeetingRecordingStore.getState().systemAudioInterrupted?.reason === "gone_quiet") {
          useMeetingRecordingStore.setState({ systemAudioInterrupted: null });
        }
      });
      ipcCleanups.push(() => {
        pendingSystemAudioInterruption = null;
        interruptedCleanup?.();
        resumedCleanup?.();
      });

      const startTime = performance.now();
      const initialSystemAudioAccess =
        (await (window.electronAPI?.checkSystemAudioAccess?.() ??
          Promise.resolve(DEFAULT_SYSTEM_AUDIO_ACCESS))) ?? getFallbackSystemAudioAccess();
      if (args.canAutoStart && !args.canAutoStart()) {
        automaticStartSuppressed = true;
        await endSuppressedStart();
        return;
      }
      if (!isCurrentStart()) {
        await teardownStart();
        return;
      }
      // Resolved before any capture starts: a selection that cannot transcribe must fail
      // here, not after the user has already shared a screen that would stay live.
      const meetingTranscriptionOptions = getMeetingTranscriptionOptions();
      const { initialSystemAudioStrategy, initialDisplayCaptureStrategy, systemCapturePromise } =
        prepareMeetingSystemAudioCapture(initialSystemAudioAccess, beginCapture);

      // Held until main connects; capturedAt keeps main's timeline on capture time.
      const pendingMicChunks: { chunk: ArrayBuffer; capturedAt: number }[] = [];
      const pendingSystemChunks: { chunk: ArrayBuffer; capturedAt: number }[] = [];
      let socketReady = false;

      const micCapturePromise = getMeetingMicConstraints()
        .then(async (constraints) => {
          if (!beginCapture()) return null;
          try {
            return await navigator.mediaDevices.getUserMedia(constraints);
          } catch (err) {
            const hasExactDevice =
              typeof constraints.audio === "object" &&
              constraints.audio !== null &&
              "deviceId" in constraints.audio;
            if (hasExactDevice && isCurrentStart()) {
              try {
                const fallbackStream = await navigator.mediaDevices.getUserMedia({
                  audio: MEETING_MIC_PRIMARY_AUDIO_CONSTRAINTS,
                });
                logger.info(
                  "Meeting mic capture recovered using default device",
                  { error: (err as Error).message },
                  "meeting"
                );
                return fallbackStream;
              } catch (fallbackErr) {
                logger.error(
                  "Meeting mic capture failed, continuing with system audio only",
                  { error: (fallbackErr as Error).message },
                  "meeting"
                );
                return null;
              }
            }
            logger.error(
              "Meeting mic capture failed, continuing with system audio only",
              { error: (err as Error).message, constraints },
              "meeting"
            );
            return null;
          }
        })
        .then(async (micResult) => {
          if (!micResult) return null;
          if (!isCurrentStart()) {
            stopMediaStream(micResult);
            return null;
          }
          micStream = micResult;
          applyMicMuted(micResult, useMeetingRecordingStore.getState().micMuted);
          const micTrack = micResult.getAudioTracks()[0];
          useMeetingRecordingStore.setState({
            micCaptureStatus: micTrack?.readyState === "live" ? "active" : "unavailable",
          });
          // A Stop while main is still connecting (up to its connect timeout)
          // turns the microphone off now; the rest is torn down once start settles.
          startOperation.onCancel(() => {
            if (micStream !== micResult) return;
            stopMediaStream(micResult);
            micStream = null;
            useMeetingRecordingStore.setState({ micCaptureStatus: "inactive" });
          });
          const ctx = new AudioContext({ sampleRate: 24000 });
          micContext = ctx;
          await detachFromOutputDevice(ctx);
          if (!isCurrentStart()) return null;

          await createAudioPipeline({
            stream: micResult,
            context: ctx,
            onChunk: (captured) => {
              if (!isRecordingFlag || activeRecordingSessionId !== sessionId) return;
              // Frames already in the worklet when mute lands, or from a replacement
              // track not yet disabled, must not leave the renderer either.
              const chunk = useMeetingRecordingStore.getState().micMuted
                ? new ArrayBuffer(captured.byteLength)
                : captured;
              if (socketReady) {
                window.electronAPI?.meetingTranscriptionSend?.(chunk, "mic");
                return;
              }
              pendingMicChunks.push({ chunk: chunk.slice(0), capturedAt: Date.now() });
            },
          }).then(async ({ source, processor }) => {
            if (!isCurrentStart()) {
              source.disconnect();
              await flushAndDisconnectProcessor(processor);
              return;
            }
            micSource = source;
            micProcessor = processor;

            // AnalyserNode must reach the destination for Chrome's pull-based
            // renderer to update its internal buffer; route through a muted gain.
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.4;
            const analyserSink = ctx.createGain();
            analyserSink.gain.value = 0;
            source.connect(analyser);
            analyser.connect(analyserSink);
            analyserSink.connect(ctx.destination);
            micAnalyser = analyser;

            logger.info(
              "Mic capture started for meeting transcription",
              {
                label: micTrack?.label,
                settings: micTrack?.getSettings(),
              },
              "meeting"
            );
          });
          return micResult;
        });
      const mainStartPromise = (async () => {
        // Main connects before requesting native capture. An automatic start
        // must first request mic/display capture, where consent is still live.
        if (args.canAutoStart && !captureStarted) await micCapturePromise;
        if (!beginCapture()) {
          if (args.canAutoStart && !startOperation.isCurrent()) automaticStartCancelled = true;
          return;
        }
        startOperation.markMainStartAttempted();
        return window.electronAPI?.meetingTranscriptionStart?.({
          ...meetingTranscriptionOptions,
          noteId: args.noteId ?? null,
          sessionId,
          autoEndEligible: args.autoEndEligible,
          aecEnabled: getSettings().meetingAecEnabled,
          // With "auto", the user's languages tell which scripts a short row may use.
          spokenLanguages: getSettings().spokenLanguages,
          speakerIndexBase: sessionSpeakerIndexBase,
        });
      })();
      // Observe device failures while main connects. A refusal can finish before either
      // permission prompt, and a stream granted afterward belongs to the failed session.
      const captureOutcomes = Promise.allSettled([
        micCapturePromise,
        systemCapturePromise.then((capture) => {
          if (isCurrentStart()) setupSystemCaptureResult = capture;
          else stopMediaStream(capture.stream);
        }),
      ] as const);
      const startResult = await mainStartPromise;
      if (automaticStartSuppressed) {
        await endSuppressedStart();
        return;
      }
      if (!isCurrentStart()) {
        await teardownStart();
        return;
      }
      if (!startResult?.success) {
        logger.error(
          "Meeting transcription IPC start failed",
          { error: startResult?.error },
          "meeting"
        );
        reportMeetingError(startResult?.error || "Failed to start meeting transcription", {
          isRecording: false,
          isTranscribing: false,
          micMuted: false,
        });
        releaseSession();
        stopMediaStream(setupSystemCaptureResult.stream);
        isRecordingFlag = false;
        isStartingFlag = false;
        await cleanup();
        return;
      }

      const [micOutcome, systemCaptureOutcome] = await captureOutcomes;
      if (!isCurrentStart()) {
        await teardownStart();
        return;
      }
      if (micOutcome.status === "rejected") throw micOutcome.reason;
      if (systemCaptureOutcome.status === "rejected") throw systemCaptureOutcome.reason;
      const micResult = micOutcome.value;
      let systemCaptureResult = setupSystemCaptureResult;
      const streamsMs = performance.now() - startTime;
      adoptSpeakerIndexBase(startResult.speakerIndexBase);
      const systemAudioMode = startResult.systemAudioMode || initialSystemAudioAccess.mode;
      const systemAudioStrategy = startResult.systemAudioStrategy || initialSystemAudioStrategy;
      systemCaptureResult = await ensureRendererSystemAudioCapture({
        initialDisplayCaptureStrategy,
        systemAudioStrategy,
        systemCaptureResult,
      });
      setupSystemCaptureResult = systemCaptureResult;
      if (!isCurrentStart()) {
        await teardownStart();
        return;
      }
      const systemAudioHandledInMain =
        systemAudioMode !== "unsupported" && !isRendererSystemAudioStrategy(systemAudioStrategy);
      if (systemAudioHandledInMain && systemCaptureResult.stream) {
        stopMediaStream(systemCaptureResult.stream);
        systemCaptureResult = { stream: null, error: null };
        setupSystemCaptureResult = systemCaptureResult;
      }
      const systemCaptureError = systemAudioHandledInMain ? null : systemCaptureResult.error;

      if (!micResult && (systemAudioHandledInMain || systemCaptureResult.stream)) {
        reportMeetingError("Microphone capture failed. Continuing with system audio only.");
      }

      if (!micResult && !systemCaptureResult.stream && !systemAudioHandledInMain) {
        logger.error("Meeting transcription has no available audio source", {}, "meeting");
        reportMeetingError(
          systemAudioMode === "unsupported"
            ? "No microphone is available and system audio capture is unsupported on this device."
            : systemCaptureError?.message ||
                "No microphone is available and system audio capture could not be started.",
          { isRecording: false, isTranscribing: false }
        );
        await teardownStart();
        return;
      }

      const segmentCleanup = window.electronAPI?.onMeetingTranscriptionSegment?.(
        (data: MeetingSegmentEvent) => {
          if (activeRecordingSessionId !== sessionId) return;
          const current = useMeetingRecordingStore.getState();
          const reduction = reduceMeetingSegmentEvent(
            {
              segments: current.segments,
              micPartial: current.micPartial,
              systemPartial: current.systemPartial,
            },
            data,
            {
              mintSegmentId: () => `seg-${++segmentCounter}`,
              // Must not call setState: `current.segments` was snapshotted before this runs and the
              // reduction inserts into that snapshot. Reads of segmentsRefValue (assignProvisionalSpeaker)
              // still see the previous segments, exactly as before the reducer extraction.
              decorateFinal: (rawSegment, event) => {
                let decorated = rawSegment;
                if (
                  decorated.source === "system" &&
                  decorated.timestamp != null &&
                  event.endTimestamp != null
                ) {
                  decorated = labelSegmentByRange(
                    decorated,
                    decorated.timestamp,
                    event.endTimestamp
                  );
                } else if (decorated.source === "system" && decorated.timestamp != null) {
                  const heard = pickIdentificationForPoint(
                    speakerIdentifications,
                    decorated.timestamp
                  );
                  if (heard) decorated = applySpeakerIdentification(decorated, heard);
                }
                const provisional = assignProvisionalSpeaker(decorated);
                if (
                  current.sessionExpectedCount <= 2 &&
                  provisional.speakerIsPlaceholder &&
                  provisional.speaker === `speaker_${sessionSpeakerIndexBase}` &&
                  !provisional.speakerName &&
                  startResult.oneOnOneAttendee
                ) {
                  provisional.speakerName = startResult.oneOnOneAttendee.displayName;
                }
                reserveSpeakerIndex(provisional.speaker);
                return applyUserSpeakerName(provisional);
              },
            }
          );

          if (reduction.kind === "retract") {
            segmentsRefValue = reduction.state.segments;
            useMeetingRecordingStore.setState({
              segments: reduction.state.segments,
              transcript: buildTranscriptText(reduction.state.segments),
            });
            return;
          }

          if (reduction.kind === "partial") {
            if (reduction.source === "mic") {
              useMeetingRecordingStore.setState({ micPartial: reduction.state.micPartial });
            } else {
              useMeetingRecordingStore.setState({ systemPartial: reduction.state.systemPartial });
              if (!systemPartialSpeakerIdValue) {
                // Reuse the recent system speaker before minting — the partial id is
                // cleared after every final, so always minting spawned one per utterance.
                const carried = getRecentSystemSpeaker(Date.now());
                setSystemPartialSpeakerIdentity(
                  carried?.speakerId ?? mintPlaceholderSpeakerId(),
                  carried?.speakerName ?? null
                );
              }
            }
            return;
          }

          const seg = reduction.inserted;
          segmentsRefValue = reduction.state.segments;
          // Only the cleared partial goes in the payload (spreading both partial fields would add a
          // key the pre-reducer code never wrote), so derive it from the inserted segment's source.
          const partialPatch = seg.source === "mic" ? { micPartial: "" } : { systemPartial: "" };
          useMeetingRecordingStore.setState({
            segments: reduction.state.segments,
            transcript: buildTranscriptText(reduction.state.segments),
            ...partialPatch,
          });
          if (seg.source === "system" && seg.speaker) {
            rememberSystemSpeaker(
              seg.speaker,
              seg.speakerName ?? null,
              !!seg.speakerIsPlaceholder,
              seg.timestamp ?? Date.now()
            );
          }
          if (seg.source === "system") {
            setSystemPartialSpeakerIdentity(null, null);
          }
        }
      );
      if (segmentCleanup) ipcCleanups.push(segmentCleanup);

      const speakerCleanup = window.electronAPI?.onMeetingSpeakerIdentified?.((data) => {
        if (activeRecordingSessionId !== sessionId) return;
        reserveSpeakerIndex(data.speakerId);
        if (!data.retroactive) {
          setSystemPartialSpeakerIdentity(data.speakerId, data.displayName ?? null);
          rememberSystemSpeaker(data.speakerId, data.displayName ?? null, false, data.endTime);
        }
        speakerIdentifications = [
          ...pruneIdentifications(speakerIdentifications, data.endTime, data.retainFromTime),
          data,
        ];
        const next = useMeetingRecordingStore.getState().segments.map((segment) => {
          const wasUnsettled = unsettledPointRows.has(segment.id);
          const identified = applySpeakerIdentification(segment, data);
          // A row its speaker has now been heard in can take the lock a name gives.
          const settled = wasUnsettled && !unsettledPointRows.has(segment.id);
          return identified === segment && !settled ? segment : applyUserSpeakerName(identified);
        });
        segmentsRefValue = next;
        useMeetingRecordingStore.setState({
          segments: next,
          ...(!data.retroactive && { liveSpeakerDetectionActive: true }),
        });
      });
      if (speakerCleanup) ipcCleanups.push(speakerCleanup);

      const mergeCleanup = window.electronAPI?.onMeetingSpeakersMerged?.((merges) => {
        if (activeRecordingSessionId !== sessionId) return;
        let next = useMeetingRecordingStore.getState().segments;
        for (const { keep, remove, displayName } of merges) {
          next = next.map((seg) => {
            if (seg.speaker !== remove) return seg;
            // Locked segments keep their user-set name but must still move to the
            // kept cluster: the removed id no longer exists in the identifier, so
            // later merges and renames would never reach a segment left on it.
            if (seg.speakerLocked || seg.speakerNameFromUser) {
              return normalizeTranscriptSegment({ ...seg, speaker: keep });
            }
            return normalizeTranscriptSegment({
              ...seg,
              speaker: keep,
              speakerName: displayName ?? seg.speakerName,
            });
          });
        }
        segmentsRefValue = next;
        useMeetingRecordingStore.setState({ segments: next });

        for (const { keep, remove, displayName } of merges) {
          if (recentSystemSpeaker?.speakerId === remove) {
            recentSystemSpeaker.speakerId = keep;
            if (displayName) recentSystemSpeaker.speakerName = displayName;
          }

          for (const id of speakerIdentifications) {
            if (id.speakerId === remove) id.speakerId = keep;
          }

          const lockedName = speakerLocks.get(remove);
          if (lockedName) {
            speakerLocks.set(keep, lockedName);
            speakerLocks.delete(remove);
          }
        }
      });
      if (mergeCleanup) ipcCleanups.push(mergeCleanup);

      const errorCleanup = window.electronAPI?.onMeetingTranscriptionError?.((err) => {
        if (activeRecordingSessionId !== sessionId) return;
        reportMeetingError(err);
        logger.error("Meeting transcription stream error", { error: err }, "meeting");
      });
      if (errorCleanup) ipcCleanups.push(errorCleanup);

      // One-shot from main (~45s in) when the system tap has streamed only
      // silence; main never emits it for mic-only sessions, but gate on this
      // session's own system-audio state anyway.
      const systemAudioSilentCleanup = window.electronAPI?.onMeetingSystemAudioSilent?.((data) => {
        if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
        if (!sessionSystemAudioActive) return;
        if (useMeetingRecordingStore.getState().systemAudioSilentWarning) return;
        logger.warn(
          "Meeting system audio has produced only silence",
          { systemAudioStrategy: data?.systemAudioStrategy },
          "meeting"
        );
        useMeetingRecordingStore.setState({ systemAudioSilentWarning: true });
      });
      if (systemAudioSilentCleanup) ipcCleanups.push(systemAudioSilentCleanup);

      // Main re-derives the expected count when participants are added mid-meeting,
      // and with no count set it follows the confirmed speakers. A press ends both:
      // main skips an explicit count, but its push is debounced, so an update can
      // still arrive in between.
      const speakerConfigCleanup = window.electronAPI?.onMeetingSessionSpeakerConfigUpdated?.(
        (config) => {
          if (activeRecordingSessionId !== sessionId) return;
          if (useMeetingRecordingStore.getState().userTouchedStepper) return;
          const clamped = Math.max(1, config.expectedCount);
          useMeetingRecordingStore.setState({ sessionExpectedCount: clamped });
        }
      );
      if (speakerConfigCleanup) ipcCleanups.push(speakerConfigCleanup);

      if (startResult.oneOnOneAttendee) {
        // The calendar starts a provisional identity until a voice is heard.
        const speakerId = `speaker_${sessionSpeakerIndexBase}`;
        const { displayName } = startResult.oneOnOneAttendee;
        reserveSpeakerIndex(speakerId);
        setSystemPartialSpeakerIdentity(speakerId, displayName);
        rememberSystemSpeaker(speakerId, displayName, true, Date.now());
      }

      if (micResult) {
        if (!isCurrentStart()) {
          await teardownStart();
          return;
        }
        micRecovery = new ActiveMicRecoveryController({
          mediaDevices: navigator.mediaDevices,
          acquire: async (reason) => {
            try {
              return await navigator.mediaDevices.getUserMedia(
                await getMeetingMicConstraints(
                  reason === "devicechange" || reason === "devicechange-ended"
                )
              );
            } catch {
              return navigator.mediaDevices.getUserMedia({
                audio: MEETING_MIC_PRIMARY_AUDIO_CONSTRAINTS,
              });
            }
          },
          onStatusChange: (status) => {
            if (activeRecordingSessionId !== sessionId) return;
            useMeetingRecordingStore.setState({
              micCaptureStatus: status,
              ...(status === "active" ? {} : { currentMicLevel: 0 }),
            });
          },
          onRecovered: async (replacement, previous) => {
            if (
              !isRecordingFlag ||
              activeRecordingSessionId !== sessionId ||
              !micContext ||
              !micProcessor
            ) {
              throw new Error("Meeting recording is no longer active");
            }
            applyMicMuted(replacement, useMeetingRecordingStore.getState().micMuted);
            const nextSource = micContext.createMediaStreamSource(replacement);
            nextSource.connect(micProcessor);
            if (micAnalyser) nextSource.connect(micAnalyser);
            micSource?.disconnect();
            previous?.getTracks().forEach((track) => track.stop());
            micSource = nextSource;
            micStream = replacement;
          },
          logger,
          logScope: "meeting",
        });
        await micRecovery.start(micStream, {
          followDefault: followsSystemDefaultMic(getSettings()),
        });
        if (!isCurrentStart()) {
          await teardownStart();
          return;
        }
      }

      // Builds the renderer-side capture graph for the system channel. Shared
      // by the initial start and by the mid-session takeover registered below.
      const attachRendererSystemAudio = async (stream: MediaStream) => {
        systemStream = stream;
        const ctx = new AudioContext({ sampleRate: 24000 });
        systemContext = ctx;
        await detachFromOutputDevice(ctx);
        const { source, processor } = await createAudioPipeline({
          stream,
          context: ctx,
          onChunk: (chunk) => {
            if (!isRecordingFlag || activeRecordingSessionId !== sessionId) return;
            if (socketReady) {
              window.electronAPI?.meetingTranscriptionSend?.(chunk, "system");
              return;
            }
            pendingSystemChunks.push({ chunk: chunk.slice(0), capturedAt: Date.now() });
          },
        });
        systemSource = source;
        systemProcessor = processor;
      };

      if (systemCaptureResult.stream) {
        setupSystemCaptureResult = { stream: null, error: null };
        await attachRendererSystemAudio(systemCaptureResult.stream);
        if (!isCurrentStart()) {
          await teardownStart();
          return;
        }
      } else if (systemCaptureError) {
        if (systemAudioStrategy === "loopback") {
          logger.warn(
            "System audio loopback failed, continuing with mic only",
            { error: systemCaptureError.message },
            "meeting"
          );
          if (micResult) {
            reportMeetingError("System audio capture failed. Continuing with microphone only.");
          }
        }
      }

      // Main sends this when a native helper reports it is capturing silence
      // while audio is really playing, which activation success cannot detect.
      // Main keeps the helper until this loopback hears audio the helper misses.
      if (systemAudioHandledInMain) {
        const degradedCleanup = window.electronAPI?.onMeetingSystemAudioDegraded?.(() => {
          if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
          if (systemStream) return;
          void (async () => {
            const reportTakeoverFailure = (error: Error | null) => {
              logger.warn(
                "Renderer loopback takeover failed after native system audio went silent",
                { error: error?.message },
                "meeting"
              );
              publishSystemAudioInterruption({
                systemAudioStrategy: "loopback",
                reason: "loopback_takeover_failed",
                recovering: false,
              });
              setSessionSystemAudioActive(false);
              void window.electronAPI
                ?.meetingTranscriptionSetSystemAudioAvailable?.(sessionId, false)
                .catch(() => undefined);
            };
            const takeover = await requestSystemAudioDisplayStream(
              getDisplayCaptureModeForStrategy("loopback")
            );
            if (activeRecordingSessionId !== sessionId || !isRecordingFlag || systemStream) {
              stopMediaStream(takeover.stream);
              return;
            }
            if (!takeover.stream) {
              reportTakeoverFailure(takeover.error);
              return;
            }
            try {
              await attachRendererSystemAudio(takeover.stream);
              logger.info("Renderer loopback started beside native system audio", {}, "meeting");
            } catch (error) {
              // A stop mid-attach also lands here, and its cleanup owns the graph.
              if (activeRecordingSessionId === sessionId && isRecordingFlag) {
                reportTakeoverFailure(error as Error);
                await releaseSystemAudioCapture();
              }
            }
          })();
        });
        if (degradedCleanup) ipcCleanups.push(degradedCleanup);
      }

      if (!isCurrentStart()) {
        logger.info(
          "Meeting transcription aborted during pipeline setup (stop called)",
          {},
          "meeting"
        );
        await teardownStart();
        return;
      }

      const systemAudioAvailable = systemAudioHandledInMain || systemStream !== null;
      setSessionSystemAudioActive(systemAudioAvailable);
      systemAudioAvailabilityResolved = true;
      if (systemAudioAvailable && pendingSystemAudioInterruption) {
        publishSystemAudioInterruption(pendingSystemAudioInterruption);
      }
      pendingSystemAudioInterruption = null;
      try {
        const availabilityResult =
          await window.electronAPI?.meetingTranscriptionSetSystemAudioAvailable?.(
            sessionId,
            systemAudioAvailable
          );
        if (availabilityResult && !availabilityResult.success) {
          logger.warn(
            "Meeting auto-end system-audio confirmation was rejected",
            { sessionId, reason: availabilityResult.reason },
            "meeting"
          );
        }
      } catch (error) {
        // Recording remains usable; auto-end stays disabled for this session.
        logger.warn(
          "Meeting auto-end system-audio confirmation failed",
          { sessionId, error: (error as Error).message },
          "meeting"
        );
      }

      if (!isCurrentStart()) {
        await teardownStart();
        return;
      }

      if (useMeetingRecordingStore.getState().micMuted) {
        void window.electronAPI
          ?.meetingTranscriptionSetMicMuted?.(sessionId, true)
          .catch(() => undefined);
      }

      startOperation.markCommitted();
      isStartingFlag = false;
      socketReady = true;

      for (const { chunk, capturedAt } of pendingMicChunks) {
        window.electronAPI?.meetingTranscriptionSend?.(chunk, "mic", capturedAt);
      }
      for (const { chunk, capturedAt } of pendingSystemChunks) {
        window.electronAPI?.meetingTranscriptionSend?.(chunk, "system", capturedAt);
      }

      const totalMs = performance.now() - startTime;
      logger.info(
        "Meeting transcription started successfully",
        {
          systemAudioMode,
          systemAudioStrategy,
          bufferedChunks: pendingMicChunks.length,
          bufferedSystemChunks: pendingSystemChunks.length,
          streamsMs: Math.round(streamsMs),
          totalMs: Math.round(totalMs),
        },
        "meeting"
      );
    } catch (err) {
      if (!isCurrentStart()) {
        await teardownStart();
        return;
      }
      releaseSession();
      logger.error(
        "Meeting transcription setup failed",
        { error: (err as Error).message },
        "meeting"
      );
      reportMeetingError((err as Error).message, {
        isRecording: false,
        isTranscribing: false,
      });
      isRecordingFlag = false;
      isStartingFlag = false;
      await teardownStart();
    }
  });
  await setup;
  if (automaticStartCancelled) return "cancelled";
  return !startRefused && !automaticStartSuppressed;
}

/**
 * The note being recorded, when it sits in one of these folders, so deleting them would take
 * it. Null at once when nothing is recording.
 */
export function recordingNoteInFolders(
  folderIds: ReadonlySet<number>
): Promise<NoteItem | null> | null {
  const { isRecording, recordingNoteId } = useMeetingRecordingStore.getState();
  if (!isRecording || recordingNoteId == null) return null;
  return (async () => {
    try {
      const note = await window.electronAPI?.getNote?.(recordingNoteId);
      return note && note.folder_id != null && folderIds.has(note.folder_id) ? note : null;
    } catch {
      return null;
    }
  })();
}

// The recording's note was deleted, on its own or with its folder. Saves to it
// stop at once, so a live save never writes the transcript back onto its tombstone.
function noteLeftRecording(noteId: number): void {
  if (!isRecordingFlag || noteId !== useMeetingRecordingStore.getState().recordingNoteId) return;
  recordingNoteDeleted = true;
}

// Writes the live segments to the recording's note, serialized exactly as the
// stop path writes them. Shared by the 30-second crash-safety save and the
// flush before an unload. A no-op once a stop has begun: that
// stop has already written the final transcript (or will write main's, for a
// recording with no segments), and a second write could overwrite it.
export async function persistLiveTranscript(): Promise<void> {
  const { recordingNoteId, segments } = useMeetingRecordingStore.getState();
  if (!isRecordingFlag || recordingNoteId == null) return;
  if (recordingNoteDeleted) return;
  if (segments.length === 0) return;
  try {
    // Posted before the first await: during beforeunload nothing after it is
    // guaranteed to run.
    const result = await window.electronAPI?.updateNote?.(recordingNoteId, {
      transcript: serializeTranscriptSegments(segments),
    });
    if (result && !result.success) {
      logger.error(
        "Failed to persist live meeting transcript",
        { error: result.error, noteId: recordingNoteId },
        "meeting"
      );
    }
  } catch (err) {
    logger.error(
      "Failed to persist live meeting transcript",
      { error: (err as Error).message, noteId: recordingNoteId },
      "meeting"
    );
  }
}

export interface StopRecordingResult {
  diarizationSessionId: string | null;
  // True only when this call ended a live recording — false for a no-op stop
  // (nothing recording, or a scoped stop for a session that is not active).
  stopped: boolean;
  // True when this call cancelled a start that was still in progress.
  cancelledStart?: boolean;
}

export async function stopRecording(expectedSessionId?: string): Promise<StopRecordingResult> {
  const canceledStart = meetingRecordingStartCoordinator.cancelActiveStart(expectedSessionId);
  if (canceledStart) {
    isRecordingFlag = false;
    isStartingFlag = false;
    useMeetingRecordingStore.setState({ isRecording: false, isTranscribing: false });
    await canceledStart;
    useMeetingRecordingStore.setState({
      micPartial: "",
      systemPartial: "",
      systemPartialSpeakerId: null,
      systemPartialSpeakerName: null,
      systemAudioSilentWarning: false,
      systemAudioInterrupted: null,
      currentMicLevel: 0,
      micMuted: false,
      recordingStartedAt: null,
    });
    return { diarizationSessionId: null, stopped: false, cancelledStart: true };
  }

  await meetingRecordingStopBarrier.waitForPendingStop();
  if (!canStopMeetingRecordingSession(activeRecordingSessionId, expectedSessionId)) {
    return { diarizationSessionId: null, stopped: false };
  }
  if (!isRecordingFlag) {
    return { diarizationSessionId: null, stopped: false };
  }

  return meetingRecordingStopBarrier.runStop(async () => {
    if (!canStopMeetingRecordingSession(activeRecordingSessionId, expectedSessionId)) {
      return { diarizationSessionId: null, stopped: false };
    }
    if (!isRecordingFlag) {
      return { diarizationSessionId: null, stopped: false };
    }

    const sessionId = activeRecordingSessionId;
    lastStoppingSequence = recordingSequence;
    activeRecordingSessionId = null;
    isRecordingFlag = false;
    isStartingFlag = false;
    useMeetingRecordingStore.setState({ isRecording: false, isTranscribing: false });

    // Persist here, not in a notes-view effect: an auto-end stop can fire while
    // that view is unmounted, and any view-scoped saver dies with it. (Delayed
    // diarization results are persisted by the module-level listener below.)
    const { recordingNoteId, segments: finalSegments } = useMeetingRecordingStore.getState();
    const hasNewSegments = finalSegments.length > sessionSeedLength;
    let stopTranscript = "";
    let stopWriteFailed = false;
    const persistTranscript = async (transcript: string) => {
      if (recordingNoteId == null) return;
      try {
        const result = await window.electronAPI?.updateNote?.(recordingNoteId, { transcript });
        if (result && !result.success) throw new Error(result.error || "Failed to save transcript");
        stopWriteFailed = false;
      } catch (err) {
        stopWriteFailed = true;
        logger.error(
          "Failed to persist final meeting transcript",
          { error: (err as Error).message, noteId: recordingNoteId },
          "meeting"
        );
      }
    };

    const diarizationSessionId = await persistFinalTranscriptAroundStop({
      segments: finalSegments,
      seedLength: sessionSeedLength,
      serializeSegments: serializeTranscriptSegments,
      persist: persistTranscript,
      fallbackTranscript: () =>
        stopTranscript &&
        (finalSegments.length === 0
          ? stopTranscript
          : serializeTranscriptSegments(useMeetingRecordingStore.getState().segments)),
      stop: async () => {
        const seed = {
          noteId: useMeetingRecordingStore.getState().recordingNoteId,
          sequence: recordingSequence,
          seedLength: sessionSeedLength,
          savedRowCount: useMeetingRecordingStore.getState().segments.length - sessionSeedLength,
          fallbackTranscript: "",
        };
        await cleanup();

        let stoppedDiarizationSessionId: string | null = null;
        try {
          const result = await window.electronAPI?.meetingTranscriptionStop?.(
            sessionId ?? undefined
          );
          if (result?.diarizationSessionId) {
            stoppedDiarizationSessionId = result.diarizationSessionId;
            seedByDiarizationSession.set(stoppedDiarizationSessionId, seed);
            useMeetingRecordingStore.setState({
              diarizationSessionId: stoppedDiarizationSessionId,
            });
            if (recordingNoteId != null) {
              useMeetingRecordingStore.setState({
                diarizing: { sessionId: stoppedDiarizationSessionId, noteId: recordingNoteId },
              });
            }
          }
          if (result?.success && result.transcript) {
            if (hasNewSegments) {
              useMeetingRecordingStore.setState({ transcript: result.transcript });
            } else {
              stopTranscript = result.transcript;
              seed.fallbackTranscript = result.transcript.trim();
              seed.savedRowCount = 1;
              const segments = [
                ...useMeetingRecordingStore.getState().segments,
                { id: "stop-plain", text: seed.fallbackTranscript, source: "system" as const },
              ];
              segmentsRefValue = segments;
              useMeetingRecordingStore.setState({
                segments,
                transcript: buildTranscriptText(segments),
              });
            }
          } else if (result?.error) {
            reportMeetingError(result.error);
          }
        } catch (err) {
          reportMeetingError((err as Error).message);
          logger.error(
            "Meeting transcription stop failed",
            { error: (err as Error).message },
            "meeting"
          );
        }
        return stoppedDiarizationSessionId;
      },
    });

    const seed = diarizationSessionId
      ? seedByDiarizationSession.get(diarizationSessionId)
      : undefined;
    if (seed && stopWriteFailed) seed.savedRowCount = null;

    useMeetingRecordingStore.setState({
      micPartial: "",
      systemPartial: "",
      systemPartialSpeakerId: null,
      systemPartialSpeakerName: null,
      systemAudioSilentWarning: false,
      systemAudioInterrupted: null,
      currentMicLevel: 0,
      micMuted: false,
      recordingStartedAt: null,
    });

    logger.info("Meeting transcription stopped", {}, "meeting");
    // Reaching here means this call ended a live recording and its transcript
    // was written above. A failed main-side teardown is surfaced by
    // reportMeetingError and must not be reported as a recording that never stopped.
    return { diarizationSessionId, stopped: true };
  });
}

export function lockSpeaker(speakerId: string, displayName: string): void {
  if (!speakerId || !displayName) return;
  speakerLocks.set(speakerId, displayName);
  const next = useMeetingRecordingStore
    .getState()
    .segments.map((s) => (s.speaker === speakerId ? nameSpeakerRow(s, displayName) : s));
  segmentsRefValue = next;
  useMeetingRecordingStore.setState({ segments: next });
  if (recentSystemSpeaker?.speakerId === speakerId) {
    recentSystemSpeaker = {
      ...recentSystemSpeaker,
      speakerName: displayName,
      speakerIsPlaceholder: false,
    };
  }
  if (systemPartialSpeakerIdValue === speakerId) {
    setSystemPartialSpeakerIdentity(speakerId, displayName);
  }
}

// Persists delayed diarization results to the note that owns the recording
// session (#1495). Registered once at module load so results survive the
// notes view unmounting; NoteEditor only mirrors `completedDiarization`.
if (typeof window !== "undefined") {
  // Serialized so rapid re-record completions can't interleave around the
  // getNote await and overwrite each other's speaker labels — the later
  // result merges on top of the earlier one's persisted transcript.
  window.electronAPI?.onMeetingDiarizationComplete?.((data) => {
    enqueueDiarizationCompletion(async () => {
      const targetNoteId = data?.noteId;
      if (targetNoteId == null) {
        await meetingRecordingStopBarrier.waitForPendingStop();
        if (data?.sessionId) seedByDiarizationSession.delete(data.sessionId);
        return;
      }

      // Publishing an empty result clears a waiting editor's spinner without
      // painting an overlay; anything non-empty is already persisted.
      const publish = (segments: TranscriptSegment[], completedSequence?: number): void => {
        const latest = useMeetingRecordingStore.getState();
        const { isCurrentSession } = resolveDiarizationTarget({
          payloadNoteId: targetNoteId,
          payloadSessionId: data?.sessionId,
          currentSessionId: latest.diarizationSessionId,
          activeRecordingNoteId: latest.isRecording ? latest.recordingNoteId : null,
        });
        // Refresh the newer session's overlay if it has already published.
        const latestAlreadyCompleted =
          completedSequence !== undefined &&
          recordingSequence > completedSequence &&
          latest.recordingNoteId === targetNoteId &&
          !latest.isRecording &&
          latest.diarizationSessionId &&
          !seedByDiarizationSession.has(latest.diarizationSessionId);
        if (isCurrentSession || latestAlreadyCompleted) {
          useMeetingRecordingStore.setState({
            completedDiarization: { noteId: targetNoteId, segments },
          });
        }
      };

      if (!data?.segments?.length) {
        await meetingRecordingStopBarrier.waitForPendingStop();
        if (data?.sessionId) seedByDiarizationSession.delete(data.sessionId);
        publish([]);
        return;
      }

      let persisted: NoteItem | null | undefined;
      let seed: DiarizationSeed | undefined;
      try {
        // A newer stop can post its final write while getNote's IPC reply is in
        // flight. Reread after that stop before writing over its transcript.
        let stopAtRead: number;
        do {
          stopAtRead = lastStoppingSequence;
          await meetingRecordingStopBarrier.waitForPendingStop();
          seed = data.sessionId ? seedByDiarizationSession.get(data.sessionId) : undefined;
          persisted = await window.electronAPI?.getNote?.(targetNoteId);
        } while (stopAtRead !== lastStoppingSequence);
      } catch (error) {
        logger.error(
          "Diarization completion could not read its note",
          { noteId: targetNoteId, error: (error as Error).message },
          "meeting"
        );
      }
      const seedLength = seed?.seedLength ?? 0;
      // No note (never saved, or deleted) means no safe base to merge into.
      if (!persisted) {
        if (data.sessionId && persisted === null) {
          seedByDiarizationSession.delete(data.sessionId);
        }
        publish([]);
        return;
      }

      const current = useMeetingRecordingStore.getState();
      const resumedRecording =
        seed &&
        recordingSequence > seed.sequence &&
        current.isRecording &&
        current.recordingNoteId === targetNoteId;
      const existing = resumedRecording
        ? current.segments
        : selectBaseSegments({
            persistedSegments: persisted.transcript
              ? parseSeedSegments(persisted.transcript)
              : null,
            liveSegments: current.segments,
            recordingNoteId: current.recordingNoteId,
            targetNoteId,
          });
      // The stop captured both ends of its own slice. A newer completion can
      // already have discarded its bookkeeping when this older result arrives.
      const { segments: enriched, removedCount } = mergeSessionDiarization({
        existing,
        seedLength,
        sessionEnd: seed?.savedRowCount != null ? seedLength + seed.savedRowCount : undefined,
        fallbackTranscript: seed?.fallbackTranscript,
        segments: data.segments,
        removedSegments: data.removedSegments,
        splitLiveSpeakers: data.splitLiveSpeakers,
        reconciledLiveSpeakerIds: data.reconciledLiveSpeakerIds,
      });

      // Apply to the resumed capture before yielding: its next periodic/stop
      // write uses this snapshot and may run while the database write finishes.
      if (resumedRecording) {
        sessionSeedLength -= removedCount;
        segmentsRefValue = enriched;
        useMeetingRecordingStore.setState({
          segments: enriched,
          transcript: buildTranscriptText(enriched),
        });
      }
      const laterSeeds = Array.from(seedByDiarizationSession.values()).filter(
        (pending) => seed && pending.noteId === targetNoteId && pending.sequence > seed.sequence
      );
      let saved = false;
      try {
        // Awaited so the next queued completion's getNote is guaranteed to
        // read this write — without it the ordering depends on db-update-note
        // staying synchronous ahead of its first await.
        const result = await window.electronAPI?.updateNote?.(targetNoteId, {
          transcript: serializeTranscriptSegments(enriched),
        });
        if (result && !result.success) throw new Error(result.error || "Failed to save transcript");
        saved = true;
      } catch (error) {
        publish([]);
        throw error;
      } finally {
        // A resumed recording already owns this merge and retries it on its
        // next save. Otherwise retain the old boundaries if the write failed.
        if (saved || resumedRecording) {
          if (data.sessionId) seedByDiarizationSession.delete(data.sessionId);
          for (const pending of laterSeeds) pending.seedLength -= removedCount;
        }
      }
      publish(enriched, seed?.sequence);

      if (data.speakerEmbeddings) {
        await window.electronAPI?.saveNoteSpeakerEmbeddings?.(targetNoteId, data.speakerEmbeddings);
      }
    })
      .catch((error) => {
        logger.error(
          "Diarization completion handling failed",
          { error: (error as Error).message },
          "meeting"
        );
      })
      .finally(() => {
        const sessionId = data?.sessionId;
        if (!sessionId) return;
        if (useMeetingRecordingStore.getState().diarizing?.sessionId === sessionId) {
          useMeetingRecordingStore.setState({ diarizing: null });
        }
      });
  });
}

// Registered once at module load, like the diarization listener above: the
// note can be deleted while the recording runs on, on its own or with its folder.
if (typeof window !== "undefined") {
  window.electronAPI?.onNoteDeleted?.(({ id }) => noteLeftRecording(id));
  window.electronAPI?.onFolderDeleted?.(({ noteIds }) => {
    for (const id of noteIds ?? []) noteLeftRecording(id);
  });
}

// A reload (the crash screen's Reload) replaces this
// page mid-recording: main's owner-loss teardown ends the session, and this
// module's state goes with the page before stopRecording can save what was said
// since the last 30-second save. beforeunload runs first, for location.reload()
// and main's loadURL/loadFile alike. Never cancel it or return a value: Electron
// treats either as refusing the unload, and main's load then fails.
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    void persistLiveTranscript();
  });
}

// Throttled resize listener — keeps layout reflows during drag from thrashing
// React. Registered once at module load; the store outlives any view.
if (typeof window !== "undefined") {
  let resizeTimeout: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener("resize", () => {
    if (resizeTimeout) return;
    resizeTimeout = setTimeout(() => {
      resizeTimeout = null;
      useMeetingRecordingStore.setState({ windowWidth: window.innerWidth });
    }, 60);
  });
}

export function useIsNarrowWindow(): boolean {
  const windowWidth = useMeetingRecordingStore((s) => s.windowWidth);
  return windowWidth < SIDE_PANEL_BREAKPOINT_PX;
}

export function useIsMeetingMode(): boolean {
  const isRecording = useMeetingRecordingStore((s) => s.isRecording);
  const isNarrow = useIsNarrowWindow();
  return isRecording && isNarrow;
}
