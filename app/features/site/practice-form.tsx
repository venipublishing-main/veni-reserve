import { useRef, useState } from "react";
type Item = { id: string; kind: string; wording: string; required: boolean };
type Config = { revision: number; destination: string | null; items: Item[] };
type Call = <T>(op: string, args: object) => Promise<T>;
const kinds: Record<string, string> = {
  short_text: "Short answer",
  booking_terms: "Booking terms",
  privacy_notice: "Privacy notice",
  cancellation: "Cancellation policy",
};
export function PracticeForm({
  service,
  call,
}: {
  service: string;
  call: Call;
}) {
  const [config, setConfig] = useState<Config | null>(null),
    [item, setItem] = useState<Item>({
      id: "",
      kind: "short_text",
      wording: "",
      required: false,
    });
  const [destination, setDestination] = useState(""),
    [msg, setMsg] = useState(""),
    [busy, setBusy] = useState(false),
    [archiving, setArchiving] = useState(false);
  const key = useRef(crypto.randomUUID()),
    lock = useRef(false);
  async function load() {
    const c = await call<Config>("form", {
      service,
      item: null,
      expected: null,
      operation_id: null,
      definition: null,
    });
    setConfig(c);
    setDestination(c.destination ?? "");
    setArchiving(false);
    setItem({ id: "", kind: "short_text", wording: "", required: false });
    key.current = crypto.randomUUID();
  }
  async function run(fn: () => Promise<string>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      setMsg(await fn());
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function save(archive: boolean) {
    if (!config || !item.wording.trim() || !destination)
      throw Error("Enter the wording and choose the booking contact format.");
    await call("form", {
      service,
      item: item.id || null,
      expected: config.revision,
      operation_id: key.current,
      definition: {
        kind: item.kind,
        wording: item.wording,
        required: item.required,
        archive,
        destination,
      },
    });
    await load();
    return archive
      ? "Wording archived. Existing responses are retained."
      : "Wording saved.";
  }
  return (
    <section className="my-4 grid gap-2 rounded border p-4">
      <h3>Assisted booking wording</h3>
      <fieldset disabled={busy} className="grid gap-2">
        <button
          type="button"
          onClick={() =>
            run(async () => {
              await load();
              return "Wording loaded.";
            })
          }
        >
          Load internal service wording
        </button>
        {config && (
          <>
            <label>
              Booking item
              <select
                value={item.id}
                onChange={(e) => {
                  setItem(
                    config.items.find((i) => i.id === e.target.value) ?? {
                      id: "",
                      kind: "short_text",
                      wording: "",
                      required: false,
                    },
                  );
                  setArchiving(false);
                }}
              >
                <option value="">New item</option>
                {config.items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.wording}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Item type
              <select
                disabled={!!item.id}
                value={item.kind}
                onChange={(e) => setItem({ ...item, kind: e.target.value })}
              >
                {Object.entries(kinds).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Wording for the customer
              <textarea
                  className="block min-h-20 w-full rounded border border-slate-400 bg-white p-2"
                value={item.wording}
                maxLength={1200}
                onChange={(e) => setItem({ ...item, wording: e.target.value })}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={item.required}
                onChange={(e) =>
                  setItem({ ...item, required: e.target.checked })
                }
              />{" "}
              Response required
            </label>
            <label>
              Practice booking contact format
              <select
                disabled={!!config.destination}
                value={destination}
                onChange={(e) => setDestination(e.target.value)}
              >
                <option value="">Choose format</option>
                <option value="telephone">Telephone</option>
                <option value="email">Email</option>
              </select>
            </label>
            <button onClick={() => run(() => save(false))}>Save wording</button>
            {item.id &&
              (archiving ? (
                <button onClick={() => run(() => save(true))}>
                  Confirm archive
                </button>
              ) : (
                <button onClick={() => setArchiving(true)}>
                  Review archive
                </button>
              ))}
          </>
        )}
      </fieldset>
      <p role="status">{msg}</p>
    </section>
  );
}
