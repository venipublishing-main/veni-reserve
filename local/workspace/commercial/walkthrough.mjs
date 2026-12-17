import process from "node:process";
import { createInterface } from "node:readline/promises";
import assert from "node:assert/strict";

export async function walkThrough(browser) {
  assert.ok(
    process.stdin.isTTY,
    "An independent person must control this walkthrough",
  );
  const [owner] = await Promise.all(
    Array.from({ length: 3 }, () => browser.discoveryPage()),
  );
  await owner.bringToFront();
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    process.stdout.write(
      "Three isolated browsers are ready for the owner and reception employees. The owner window is in front.\n",
    );
    const arm = await prompt.question(
      "At the owner verification form, type 'interrupt' to drop its next saved response. Enter skips this fault: ",
    );
    if (arm === "interrupt") {
      await owner.route("**/api/workspace/tenants/*/setup", async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const result = await route.fetch();
        await owner.unroute("**/api/workspace/tenants/*/setup");
        if (result.ok()) await route.abort("failed");
        else await route.fulfill({ response: result });
      });
    }
    await prompt.question(
      "Press Enter after the independent reviewer has recorded the result to close this preview: ",
    );
  } finally {
    prompt.close();
  }
}
