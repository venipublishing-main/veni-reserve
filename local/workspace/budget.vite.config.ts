// Test-only upstream routing for the disposable Worker. The real workspaceRpc
// still constructs the request, supplies the authenticated token and enforces its timer.
import base from "../../vite.config";
import { defineConfig, mergeConfig } from "vite";
import process from "node:process";

export default defineConfig(
  mergeConfig(base, {
    plugins: [
      {
        name: "loopback-assisted-transport",
        enforce: "pre",
        apply: "serve",
        transform(code: string, id: string) {
          const provider = process.env.RESERVE_REQUEST_PROVIDER;
          const origin = process.env.RESERVE_REQUEST_ORIGIN;
          if (
            provider &&
            (!/^http:\/\/127\.0\.0\.1:\d+$/.test(provider) ||
              !origin ||
              !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
          )
            throw Error("Invalid test loopback pair");
          if (
            provider &&
            origin &&
            /\/app\/lib\/(veni-oauth|business-settings)\.server\.ts$/.test(
              id.replaceAll("\\", "/"),
            )
          )
            return code
              .replaceAll("http://127.0.0.1:5193", origin)
              .replaceAll("http://127.0.0.1:56321", provider);
          if (
            !id
              .replaceAll("\\", "/")
              .endsWith("/app/lib/workspace-context.server.ts")
          )
            return;
          const port = Number(process.env.RESERVE_TEST_PROXY_PORT);
          if (!Number.isInteger(port) || port < 1024 || port > 65535)
            throw Error("Missing loopback test proxy");

          const path =
            "/rest/v1/rpc/" +
            (provider
              ? "reserve_request_decision"
              : "reserve_commit_assisted_creation");
          return (
            `const fetch=(url,init)=>globalThis.fetch(url===${JSON.stringify((provider ?? "http://127.0.0.1:56321") + path)}
      ?${JSON.stringify("http://127.0.0.1:" + port + path)}:url,init);\n` + code
          );
        },
      },
    ],
  }),
);
