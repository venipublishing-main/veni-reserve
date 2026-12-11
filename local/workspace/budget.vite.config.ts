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
            (!/^http:\/\/(?:127\.0\.0\.1:\d+|127\.0\.0\.2:(?:56821|57021|57121))$/.test(provider) ||
              !origin ||
              !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
          )
            throw Error("Invalid test loopback pair");
          const secondary = process.env.RESERVE_TEST_WINDOWS_LOOPBACK === "secondary";
          if (secondary && !/^http:\/\/127\.0\.0\.1:(56821|57021|57121)$/.test(provider ?? ""))
            throw Error("Expected a disposable Windows transport endpoint");
          const connect = secondary
            ? `const viaLoopback=(url,init)=>{const u=new URL(url);if(u.origin===${JSON.stringify(provider)})u.hostname="127.0.0.2";return globalThis.fetch(u,init)};\n`
            : "const viaLoopback=globalThis.fetch.bind(globalThis);\n";
          if (
            provider &&
            origin &&
            /\/app\/lib\/(veni-oauth|business-settings)\.server\.ts$/.test(
              id.replaceAll("\\", "/"),
            )
          )
            return connect + "const fetch=viaLoopback;\n" + code
              .replaceAll("http://127.0.0.1:5193", origin)
              .replaceAll("http://127.0.0.1:56321", provider);
          if (
            !id
              .replaceAll("\\", "/")
              .endsWith("/app/lib/workspace-context.server.ts")
          )
            return;
          // Direct workerd fetch. No qualification bridge, pg login or request rewriting.
          if (process.env.RESERVE_DIRECT_WORKER === "1" && provider && origin)
            return connect + "const fetch=viaLoopback;\n" + code;
          const port = Number(process.env.RESERVE_TEST_PROXY_PORT);
          if (!Number.isInteger(port) || port < 1024 || port > 65535)
            throw Error("Missing loopback test proxy");

          if (process.env.RESERVE_SHIFT_BRIDGE === "1" && provider) {
            const proxy = "http://127.0.0.1:" + port;
            return connect + `const fetch=(url,init)=>viaLoopback(url.startsWith(${JSON.stringify(provider + "/rest/v1/rpc/reserve_")}) ? url.replace(${JSON.stringify(provider)},${JSON.stringify(proxy)}) : url,init);\n` + code;
          }
          const path =
            "/rest/v1/rpc/" +
            (provider
              ? "reserve_request_decision"
              : "reserve_commit_assisted_creation");
          return (
            connect + `const fetch=(url,init)=>viaLoopback(url===${JSON.stringify((provider ?? "http://127.0.0.1:56321") + path)}
      ?${JSON.stringify("http://127.0.0.1:" + port + path)}:url,init);\n` + code
          );
        },
      },
    ],
  }),
);
