// Linux CI only. A second disposable PostgREST process with one connection
// makes saturation deterministic without exhausting the shared application pool.
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import process from "node:process";
import { localProvider } from "../../practitioner-schedules/fixture.mjs";
export async function isolatedPool() {
  assert.equal(localProvider.origin, "http://127.0.0.1:59421");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const docker = (args, env = process.env) =>
    execFileSync("docker", args, {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const [rest] = JSON.parse(
    docker(["inspect", "supabase_rest_reserve_m32_local"]),
  );
  const network = "supabase_network_reserve_m32_local";
  assert.ok(rest.NetworkSettings.Networks[network]);
  const settings = {};
  for (const entry of rest.Config.Env) {
    const at = entry.indexOf("="),
      key = entry.slice(0, at);
    if (/^PGRST_/.test(key)) settings[key] = entry.slice(at + 1);
  }
  settings.PGRST_DB_POOL = "1";
  settings.PGRST_DB_POOL_ACQUISITION_TIMEOUT = "1";
  // Pass only environment variable names on the command line. Never log environment values.
  const id = docker(
    [
      "run",
      "-d",
      "--rm",
      "--network",
      network,
      "-p",
      "127.0.0.1::3000",
      ...Object.keys(settings).flatMap((k) => ["-e", k]),
      rest.Image,
    ],
    { ...process.env, ...settings },
  );
  assert.match(id, /^[a-f0-9]{64}$/);
  const close = () => docker(["stop", "-t", "2", id]);
  try {
    const [copy] = JSON.parse(docker(["inspect", id]));
    const address = copy.NetworkSettings.Networks[network].IPAddress;
    const mapped = copy.NetworkSettings.Ports["3000/tcp"][0];
    assert.equal(mapped.HostIp, "127.0.0.1");
    const origin = "http://127.0.0.1:" + mapped.HostPort;
    for (let i = 0; i < 60; i++) {
      const health = await globalThis
        .fetch(origin + "/", { redirect: "manual" })
        .catch(() => null);
      if (health?.ok) {
        await health.arrayBuffer();
        return { origin, address, close };
      }
      await delay(250);
    }
    throw Error("Isolated PostgREST did not become ready");
  } catch (error) {
    close();
    throw error;
  }
}
