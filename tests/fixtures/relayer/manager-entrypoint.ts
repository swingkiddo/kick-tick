import http from "http";

if (process.env.RELAYER_MANAGER_FIXTURE_MODE === "crash") {
  console.error("intentional relayer fixture crash");
  process.exitCode = 37;
} else {
  const port = Number(process.env.WS_PORT);
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("ready");
  });
  server.listen(port, "127.0.0.1", () => console.log(`relayer fixture listening on ${port}`));
  const stop = () => server.close(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
