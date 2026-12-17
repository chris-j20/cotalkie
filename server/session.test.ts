import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type WebSocket from "ws";
import { CodexAppServer } from "./codex-app-server";
import { RealtimeSession } from "./session";

function fixture() {
  const codex = new CodexAppServer();
  let notify!: Parameters<CodexAppServer["onNotification"]>[0];
  codex.onNotification = (listener) => {
    notify = listener;
    return () => true;
  };
  const stopped: string[] = [];
  codex.startThread = async () => ({ thread: { id: "saved" } });
  codex.resumeThread = async (id) => ({ thread: { id } });
  codex.startRealtime = async () => ({});
  codex.stopRealtime = async (id) => { stopped.push(id); };
  const session = new RealtimeSession(codex, "/test");
  const connect = () => {
    const messages: Array<{ type: string }> = [];
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1, OPEN: 1,
      send: (body: string) => messages.push(JSON.parse(body))
    }) as unknown as WebSocket;
    session.addSocket(socket);
    return { socket, messages };
  };
  return { session, connect, stopped, notify };
}

test("ending a call detaches the thread and ignores late realtime notifications", async () => {
  const { session, connect, stopped, notify } = fixture();
  const { socket, messages } = connect();
  await session.start({ sdp: "offer" }, socket);
  notify({ method: "thread/realtime/sdp", params: { threadId: "saved", sdp: "answer" } });
  assert.equal(session.getState().phase, "ready");
  await session.stop(socket);
  assert.deepEqual(stopped, ["saved"]);
  const count = messages.length;
  notify({ method: "thread/realtime/transcript/done", params: { threadId: "saved", role: "assistant", text: "late" } });
  assert.equal(messages.length, count);
  assert.equal(messages.at(-1)?.type, "session:stopped");
  assert.equal(session.getState().phase, "offline");
  assert.equal(session.getState().threadId, null);
  await session.start({ sdp: "next", threadId: "saved" }, socket);
  assert.equal(session.getState().threadId, "saved");
});

test("only the owner can hang up, including when the offer is still opening", async () => {
  const { session, connect, stopped } = fixture();
  const owner = connect();
  const other = connect();
  const start = session.start({ sdp: "offer" }, owner.socket);
  await session.stop(other.socket);
  assert.deepEqual(stopped, []);
  assert.equal(other.messages.at(-1)?.type, "session:stopped");
  await Promise.all([start, session.stop(owner.socket), session.stop(owner.socket)]);
  assert.deepEqual(stopped, ["saved"]);
  assert.equal(session.getState().threadId, null);
});
