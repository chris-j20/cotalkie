import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import express from "express";
import { WebSocketServer } from "ws";
import { CodexAppServer } from "./codex-app-server";
import { browserOriginCheck, readTailnetOrigin } from "./origin";
import { RealtimeSession } from "./session";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const host = process.env.HOST?.trim() || "127.0.0.1";
const port = Number(process.env.PORT || 4342);
const codex = new CodexAppServer();
const session = new RealtimeSession(codex, rootDir);
const app = express();
const server = createServer(app);
const sockets = new WebSocketServer({ noServer: true });
const acceptsOrigin = browserOriginCheck(port, process.env.NODE_ENV === "development", readTailnetOrigin());
const screenGuardPid =
  process.env.COTALKIE_SCREEN_GUARD === "1" ? readParentPid(process.ppid) : null;

app.get("/api/health", async (_request, response) => {
  response.json({
    ok: true,
    codexExecutable: codex.executable,
    codexVersion: await codex.version(),
    session: session.getState()
  });
});

app.get("/api/diagnostics", (_request, response) => {
  response.json({
    session: session.getState(),
    events: session.getDiagnostics()
  });
});

server.on("upgrade", (request, socket, head) => {
  if (request.url?.split("?", 1)[0] !== "/ws") {
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return;
  }
  if (!acceptsOrigin(request.headers)) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  sockets.handleUpgrade(request, socket, head, (websocket) => {
    sockets.emit("connection", websocket, request);
  });
});

sockets.on("connection", (socket, request) => {
  session.addSocket(socket, request.headers["user-agent"] ?? "");
  socket.on("message", async (raw) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(String(raw)) as Record<string, unknown>;
    } catch {
      socket.send(JSON.stringify({ type: "error", message: "Invalid control message." }));
      return;
    }

    try {
      switch (message.type) {
        case "session:start":
          if (typeof message.sdp !== "string" || !message.sdp.trim()) {
            throw new Error("A WebRTC audio offer is required.");
          }
          await session.start({
            threadId: typeof message.threadId === "string" ? message.threadId : undefined,
            voice: typeof message.voice === "string" ? message.voice : undefined,
            sdp: message.sdp
          }, socket);
          break;
        case "session:new":
          if (typeof message.sdp !== "string" || !message.sdp.trim()) {
            throw new Error("A WebRTC audio offer is required.");
          }
          await session.start({
            fresh: true,
            voice: typeof message.voice === "string" ? message.voice : undefined,
            sdp: message.sdp
          }, socket);
          break;
        case "session:stop":
          await session.stop(socket);
          break;
        case "audio":
          await session.appendAudio(message.chunk as never);
          break;
        case "audio:commit":
          await session.commitAudio();
          break;
        case "text":
          await session.appendText(String(message.text ?? ""));
          break;
        case "voice:set":
          await session.setVoice(String(message.voice ?? ""));
          break;
        case "diagnostic":
          session.recordDiagnostic(
            socket,
            String(message.stage ?? "unknown"),
            typeof message.data === "object" && message.data !== null
              ? (message.data as Record<string, unknown>)
              : {}
          );
          break;
        default:
          throw new Error("Unknown control message.");
      }
    } catch (error) {
      socket.send(
        JSON.stringify({
          type: "error",
          message: error instanceof Error ? error.message : String(error)
        })
      );
    }
  });
});

app.use(["/api", "/ws"], (_request, response) => {
  response.status(404).json({ ok: false, error: "Not found." });
});

if (process.env.NODE_ENV === "production") {
  app.use(express.static(path.join(rootDir, "dist")));
  app.get("/{*path}", (_request, response) => response.sendFile(path.join(rootDir, "dist", "index.html")));
}

server.listen(port, host, () => {
  console.log(`Cotalkie · http://${host}:${port}`);
  session.prepare().catch(() => undefined);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const forcedExit = setTimeout(() => process.exit(0), 2_000);
  forcedExit.unref();
  for (const socket of sockets.clients) socket.close(1001, "Cotalkie stopping");
  await session.stop().catch(() => undefined);
  await codex.shutdown();
  server.closeAllConnections();
  server.close(() => {
    clearTimeout(forcedExit);
    process.exit(0);
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
process.once("SIGHUP", shutdown);

if (screenGuardPid && screenGuardPid > 1) {
  const guard = setInterval(() => {
    try {
      process.kill(screenGuardPid, 0);
    } catch {
      clearInterval(guard);
      shutdown();
    }
  }, 750);
  guard.unref();
}

function readParentPid(pid: number) {
  const result = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], {
    encoding: "utf8"
  });
  const parentPid = Number(result.stdout.trim());
  return Number.isInteger(parentPid) ? parentPid : null;
}
