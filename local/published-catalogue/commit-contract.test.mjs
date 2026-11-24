import { describe, it, expect, vi } from "vitest";
import { reconcileSubmission } from "./proposals.mjs";
import { fixedOffer, resultCode } from "./public-booking.mjs";
import {
  confirmPage,
  repeatToken,
  expiredPage,
  recoveryCookie,
  recoveryCredential,
  submissionNonce,
} from "./commit-page.mjs";
const secret = "0".repeat(64),
  key = "00000000-0000-4000-8000-000000000001";
describe("local public booking boundary", () => {
  it("allows self bookings with fixed terms", () =>
    expect(
      fixedOffer({
        people: { mode: "self" },
        terms: { minutes: 60, price: { display: "AMOUNT" } },
      }),
    ).toBe(true));
  it.each([
    ["other", "AMOUNT"],
    ["self", "ON_REQUEST"],
    ["self", "FROM"],
  ])("requires revised terms or authority for %s/%s", (mode, display) =>
    expect(
      fixedOffer({
        people: { mode },
        terms: { minutes: 30, price: { display } },
      }),
    ).toBe(false),
  );
  it("binds the reconciliation cookie and independent submission nonce", () => {
    expect(
      recoveryCredential(recoveryCookie("alder-clay", key, secret)),
    ).toEqual({ key, secret });
    expect(recoveryCredential("reserve_recovery=VR-12345678")).toBeNull();
    expect(submissionNonce(secret)).not.toBe(secret);
  });
  it("renders only committed public fields with escaped labels", () => {
    const html = confirmPage({
      reference: "VR-TEST",
      business: "<Studio>",
      service: "Introduction",
      location: "River",
      staff: "No preference",
      start: 1797231600000,
      terms: {
        zone: "UTC",
        minutes: 30,
        price: { display: "AMOUNT", minor: 100, currency: "USD" },
      },
      locale: "en",
      internal: "private-marker",
    });
    expect(html).toContain("Appointment booked");
    expect(html).toContain("&lt;Studio&gt;");
    expect(html).not.toContain("private-marker");
  });
  it("hides raw database diagnostics", () =>
    expect(resultCode({ code: "XX000", message: "private-marker" })).toBe(
      "transaction_failed",
    ));
});

describe("reviewed submission lifecycle", () => {
  it.each(["discarded", "replaced", "edited", "new ticket", "expired"])(
    "rechecks a %s draft after reconciliation before starting the writer",
    async (change) => {
      const prepared = { key, secret };
      const draft = { id: "draft", prepared, step: "review", until: 10 };
      const sessions = new Map([[draft.id, draft]]);
      const lookup = Promise.withResolvers();
      const writer = { recover: vi.fn(() => lookup.promise), commit: vi.fn() };
      let clock = 9;
      const result = reconcileSubmission(
        writer,
        "studio",
        draft,
        prepared,
        sessions,
        () => clock,
      );
      expect(writer.recover).toHaveBeenCalledOnce();
      if (change === "discarded") sessions.delete(draft.id);
      if (change === "replaced") sessions.set(draft.id, { ...draft });
      if (change === "edited") draft.step = "details";
      if (change === "new ticket") draft.prepared = { ...prepared };
      if (change === "expired") clock = draft.until;
      lookup.resolve(null);
      await expect(result).resolves.toEqual({
        ok: false,
        reason: "draft_unavailable",
      });
      expect(writer.commit).not.toHaveBeenCalled();
    },
  );
});
describe("repeat booking authority", () => {
  it("separates the confirmation form, cookie permit, expired proof and Book nonce", () => {
    expect(
      new Set([
        submissionNonce(secret),
        ...["form", "permit", "expired"].map((p) =>
          repeatToken(secret, "studio", p),
        ),
      ]).size,
    ).toBe(4);
    expect(repeatToken(secret, "studio", "form")).not.toBe(
      repeatToken(secret, "other", "form"),
    );
  });
  it("keeps the recovery secret out of the expired draft form", () => {
    const html = expiredPage("studio", { secret, key });
    expect(html).toContain("Proposal expired");
    expect(html).toContain(repeatToken(secret, "studio", "form"));
    expect(html).not.toContain(secret);
  });
});
