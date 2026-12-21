import type { DemoAppointment } from "../demo/booking";

export type ReceptionAppointment = DemoAppointment & { serviceName?: string; staffName?: string; staffColour?: string };
export const agendaColumns = {
  time: "Time", visitor: "Sample visitor", service: "Service", practitioner: "Practitioner", status: "Status",
};
type Column = keyof typeof agendaColumns;
export type AgendaSort = { column: Column; direction: "ascending" | "descending" };

export function selectColumn(sort: AgendaSort, column: Column): AgendaSort {
  return { column, direction: column === sort.column && sort.direction === "ascending" ? "descending" : "ascending" };
}

const names = new Intl.Collator("en", { numeric: true, sensitivity: "accent" });

/** Resolve labels once so sorting and display agree even for retained bookings. */
export function agendaRows(entries: readonly ReceptionAppointment[], staff: Record<string, string>,
  services: Record<string, string>, { column, direction }: AgendaSort) {
  return entries.map(appointment => ({
    appointment,
    time: appointment.startMinute,
    visitor: appointment.customerLabel,
    practitioner: appointment.staffName ?? staff[appointment.staffId] ?? appointment.staffId,
    service: appointment.serviceName ?? services[appointment.serviceId] ?? appointment.serviceId,
    status: appointment.status === "checked_in" ? "Checked in" : "Scheduled",
  })).sort((a, b) => {
    const primary = column === "time" ? a.time - b.time : names.compare(a[column], b[column]);
    return (direction === "ascending" ? primary : -primary) ||
      a.time - b.time || names.compare(a.practitioner, b.practitioner) ||
      (a.appointment.id < b.appointment.id ? -1 : a.appointment.id > b.appointment.id ? 1 : 0);
  });
}
