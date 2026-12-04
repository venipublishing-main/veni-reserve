import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";

// The random identity and its expiry are authenticated for one publication.
// Recovery credentials are generated independently by the commitment transport.
export function guestCookieIssuer(key) {
  const sign = (site, token) =>
    createHmac("sha256", key)
      .update(JSON.stringify(["reserve-guest-cookie-v1", site, token]))
      .digest("hex");
  return (site, cookieHeader = "", now = Date.now()) => {
    const raw = cookieHeader
      .split(/;\s*/)
      .find((entry) => entry.startsWith("reserve_guest="))
      ?.slice(14);
    const match = /^([0-9a-f]{64})\.(\d{13})\.([0-9a-f]{64})$/.exec(raw ?? "");
    if (
      match &&
      Number(match[2]) > now &&
      Number(match[2]) <= now + 86_400_000
    ) {
      const expected = sign(site, match[1] + "." + match[2]);
      if (
        timingSafeEqual(
          Buffer.from(expected, "hex"),
          Buffer.from(match[3], "hex"),
        )
      ) {
        return {
          identity: match[1],
          value: raw,
          maxAge: Math.ceil((Number(match[2]) - now) / 1000),
        };
      }
    }
    const identity = randomBytes(32).toString("hex");
    const token = identity + "." + (now + 86_400_000);
    return { identity, value: token + "." + sign(site, token), maxAge: 86400 };
  };
}
