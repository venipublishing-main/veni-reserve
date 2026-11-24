import { describe, it, expect } from "vitest";
import { fixedOffer, resultCode } from "./public-booking.mjs";
import {
  confirmPage,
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
