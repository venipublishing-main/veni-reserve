import { readFileSync } from "node:fs";
import process from "node:process";
import { bookingTransport } from "./public-booking.mjs";

// Test-only worker. The capability arrives on stdin and is never printed.
const writer = bookingTransport(process.argv[2]);
try {
  const { site, key, secret } = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(await writer.recover(site, key, secret)));
} finally {
  await writer.close();
}
