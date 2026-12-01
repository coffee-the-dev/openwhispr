import type { CalendarAttendee, CalendarEvent } from "../types/calendar";
import { parseNoteParticipants } from "./noteAttendees";

export function parseAttendees(event: CalendarEvent): CalendarAttendee[] {
  return parseNoteParticipants(event.attendees);
}
