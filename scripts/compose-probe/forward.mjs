// Probe: forwards 0.0.0.0:14300 in the shared namespace to the API's loopback 127.0.0.1:4300.
// TCP only; the browser's Host header passes through unchanged (publish as host port 4300).
import { createConnection, createServer } from "node:net";
createServer((c) => {
  const u = createConnection({ host: "127.0.0.1", port: 4300 });
  c.pipe(u).pipe(c);
  const end = () => { c.destroy(); u.destroy(); };
  c.on("error", end); u.on("error", end);
}).listen(14300, "0.0.0.0", () => console.error("forward 0.0.0.0:14300 -> 127.0.0.1:4300"));
