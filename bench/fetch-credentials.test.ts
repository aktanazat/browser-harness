import { afterAll } from "bun:test";
import { benchRows } from "./bench.ts";

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname === "/echo") return new Response(request.headers.get("authorization") ?? "none");
    return new Response(`<!doctype html><p id="state">Loading</p><script>
      fetch('/echo', {headers: {Authorization: 'page-fixture-only'}}).then(response => response.text())
        .then(value => document.getElementById('state').textContent = value);
    </script>`, { headers: { "content-type": "text/html" } });
  },
});
afterAll(() => server.stop(true));

benchRows("fetch credentials in WebKit", [{
  name: "fetch uses only its caller's headers, not headers previously sent by the page",
  page: server.url.href,
  steps: [
    { op: "wait", args: [null, { text: "page-fixture-only" }] },
    { op: "fetch", args: ["/echo"], answer: { value: { status: 200, text: "none" } } },
    { op: "fetch", args: ["/echo", { headers: { Authorization: "caller-fixture-only" } }], answer: { value: { status: 200, text: "caller-fixture-only" } } },
  ],
}]);
