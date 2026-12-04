import { describe, it, expect } from "vitest";
import { guestCookieIssuer } from "./guest-cookie.mjs";

describe("tenant guest submission cookie", () => {
  const issue = guestCookieIssuer("synthetic fixture key"),
    now = 1800000000000;
  const initial = issue("a", "", now),
    header = "reserve_guest=" + initial.value;
  it("survives worker restart for the original site", () => {
    expect(
      guestCookieIssuer("synthetic fixture key")("a", header, now + 1).identity,
    ).toBe(initial.identity);
  });
  it("rejects a foreign publication, unsigned value and forged expiry", () => {
    expect(issue("b", header, now).identity).not.toBe(initial.identity);
    expect(
      issue("a", "reserve_guest=" + initial.identity, now).identity,
    ).not.toBe(initial.identity);
    expect(
      issue("a", header.replace(/\.\d+\./, "." + now + "."), now - 1).identity,
    ).not.toBe(initial.identity);
  });
  it("expires at the exact deadline", () => {
    expect(issue("a", header, now + 86_400_000).identity).not.toBe(
      initial.identity,
    );
  });
});
