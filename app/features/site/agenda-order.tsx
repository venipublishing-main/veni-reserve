import { fields, selectOrder, type Order } from "../../lib/agenda-order";

const labels = {
  time: "Time",
  customer: "Customer",
  service: "Service",
  practitioner: "Practitioner",
  status: "Status",
};

// These are lists, not table headers. Use grouped toggle buttons and an
// announcement rather than aria-sort on elements without a columnheader role.
export function AgendaOrder({ order, change }: { order: Order; change: (order: Order) => void }) {
  const selected = fields.find((f) => order.startsWith(f + "."))!;
  const up = order.endsWith(".asc");
  return (
    <div className="agenda-order" role="group" aria-label="Sort all appointments">
      <span>Sort by</span>
      {fields.map((field) => {
        const active = selected === field;
        return (
          <button
            type="button"
            key={field}
            aria-label={labels[field] + (active ? (up ? ", ascending" : ", descending") : "")}
            aria-pressed={active}
            onClick={() => change(selectOrder(order, field))}
          >
            {labels[field]}
            {active && <span aria-hidden="true">{up ? " ↑" : " ↓"}</span>}
          </button>
        );
      })}
      <span className="sr-only" aria-live="polite">
        {labels[selected]} {up ? "ascending" : "descending"}
      </span>
      {selected === "customer" && (
        <small>Only visible names are sorted. Visits without a visible name follow in time order.</small>
      )}
    </div>
  );
}
