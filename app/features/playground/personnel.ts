import type { CSSProperties } from "react";
import { palette, validColour } from "../booking/colour-token";
import { practitionerTheme } from "../booking/practitioner-colour";
import type { Configuration, TeamPerson } from "./session";
const hash = (id: string) => [...id].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 0);
export function personColour(person: TeamPerson, snapshot?: string) {
  return validColour(person.colour) ?? validColour(snapshot) ?? palette[hash(person.id) % palette.length];
}
export function personEmail(person: TeamPerson) {
  const slug = person.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 35) || "person";
  return person.email?.trim() || `${slug}-${hash(person.id).toString(36)}@example.test`;
}
export function staffTheme(c: Configuration, staffId: string, snapshot?: string): CSSProperties {
  const person = c.people.find(p => p.id === staffId) ?? { id: staffId, name: "", roles: [] };
  return practitionerTheme(personColour(person, snapshot));
}
/** Local role simulation only; production must authorize the authenticated operator server-side. */
export function canOverrideBuffer(c: Configuration, actorId: string | undefined, staffId: string) {
  const actor = c.people.find(p => p.id === actorId);
  return !!actor && c.staff.some(p => p.id === staffId) && (actor.roles.some(r => ["Owner", "Admin", "Reception"].includes(r)) || (actor.id === staffId && actor.roles.includes("Staff")));
}
export function canMoveAppointment(c: Configuration, actorId: string | undefined, sourceStaffId: string, targetStaffId: string) {
  const actor = c.people.find(p => p.id === actorId);
  if (!actor) return false;
  if (actor.roles.some(r => ["Owner", "Admin", "Reception"].includes(r))) return true;
  return actor.roles.includes("Staff") && actor.id === sourceStaffId && actor.id === targetStaffId;
}

/** Approved soft overlap remains visible; it is not a hard service/busy collision. */
export function approvedBufferOverlap(state: import("./session").SessionState,
  a: { kind: string; appointmentId?: string }, b: { kind: string; appointmentId?: string }) {
  return [ [a, b], [b, a] ].some(([buffer, other]) => buffer.kind === "buffer" && !!buffer.appointmentId &&
    state.appointments.some(p => p.id === other.appointmentId && p.bufferOverride?.appointmentIds.includes(buffer.appointmentId!)));
}
