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
          if (
            !id
              .replaceAll("\\", "/")
              .endsWith("/app/lib/workspace-context.server.ts")
          )
            return;
          const port = Number(process.env.RESERVE_TEST_PROXY_PORT);
          if (!Number.isInteger(port) || port < 1024 || port > 65535)
            throw Error("Missing loopback test proxy");
          return (
            `const fetch=(url,init)=>globalThis.fetch(url==="http://127.0.0.1:56321/rest/v1/rpc/reserve_commit_assisted_creation"
      ?"http://127.0.0.1:${port}/rest/v1/rpc/reserve_commit_assisted_creation":url,init);\n` +
            code
          );
        },
      },
    ],
  }),
);
