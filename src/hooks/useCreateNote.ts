import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { NoteItem } from "../types/electron";
import {
  revealContainer,
  setActiveContext,
  setActiveNoteId,
  useActiveContext,
} from "../stores/noteStore";
import { startRecording, useMeetingRecordingStore } from "../stores/meetingRecordingStore";
import { isExplicitSpeakerCount, resolveExpectedSpeakerCount } from "../utils/participants";
import { isMeetingAutoEndEligible } from "../helpers/meetingRecordingSession";

/** Start a meeting recording seeded with the note's transcript and speaker setup. */
export function startRecordingForNote(
  note: NoteItem | null,
  startSource: string,
  canAutoStart?: () => boolean
): ReturnType<typeof startRecording> {
  return startRecording({
    noteId: note?.id ?? null,
    noteTitle: note?.title ?? null,
    folderId: note?.folder_id ?? null,
    noteTranscript: note?.transcript ?? null,
    diarizationEnabled: note?.diarization_enabled == null ? null : note.diarization_enabled === 1,
    expectedCount: resolveExpectedSpeakerCount(note),
    expectedCountIsExplicit: isExplicitSpeakerCount(note?.expected_speaker_count),
    autoEndEligible: isMeetingAutoEndEligible(note),
    startSource,
    canAutoStart,
  });
}

/**
 * Creates a note, opens it, and starts recording into it. A null space resolves
 * to the private space in the database, so this works before the Notes tree loads.
 */
export function useCreateNote(canAutoStart?: () => boolean) {
  const { t } = useTranslation();
  const activeContext = useActiveContext();
  const isRecording = useMeetingRecordingStore((s) => s.isRecording);

  const createNoteIn = useCallback(
    async (spaceId: number | null, folderId: number | null) => {
      const result = await window.electronAPI.saveNote(
        t("notes.list.untitledNote"),
        "",
        "personal",
        null,
        null,
        folderId,
        spaceId
      );
      if (!result.success || !result.note) return;
      setActiveContext(result.note.space_id, result.note.folder_id);
      revealContainer(result.note.space_id, result.note.folder_id);
      setActiveNoteId(result.note.id);
      // A new note is a recording waiting to happen: start it unless one is already live.
      if (!isRecording && (canAutoStart?.() ?? true)) {
        void startRecordingForNote(result.note, "new-note", canAutoStart);
      }
    },
    [t, isRecording, canAutoStart]
  );

  const createNote = useCallback(
    () => createNoteIn(activeContext?.spaceId ?? null, activeContext?.folderId ?? null),
    [activeContext, createNoteIn]
  );

  return { createNote, createNoteIn };
}
