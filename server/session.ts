import type WebSocket from "ws";
import { audioChunk, trailingSilence } from "./audio";
import { CodexAppServer } from "./codex-app-server";

type Phase = "offline" | "connecting" | "ready" | "listening" | "thinking" | "error";

interface BrowserAudioChunk {
  data: string;
  sampleRate: number;
  numChannels: number;
  samplesPerChannel: number | null;
  itemId: string | null;
}

export class RealtimeSession {
  private sockets = new Set<WebSocket>();
  private threadId: string | null = null;
  private phase: Phase = "offline";
  private detail = "";
  private voice = "cove";
  private voices: string[] = ["cove"];
  private ownerSocket: WebSocket | null = null;
  private serial = Promise.resolve();
  private diagnostics: Array<{
    at: string;
    stage: string;
    data: Record<string, unknown>;
    owner: boolean;
  }> = [];

  constructor(
    private readonly codex: CodexAppServer,
    private readonly cwd: string
  ) {
    this.codex.onNotification((notification) => this.handleNotification(notification));
  }

  addSocket(socket: WebSocket, userAgent = "") {
    this.sockets.add(socket);
    this.recordDiagnostic(socket, "socket-connected", {
      userAgent: userAgent.slice(0, 240)
    });
    this.send(socket, this.stateMessage(socket));
    this.send(socket, {
      type: "voices",
      voices: this.voices,
      defaultVoice: this.voice
    });
    socket.once("close", () => {
      this.recordDiagnostic(socket, "socket-closed");
      this.sockets.delete(socket);
      this.releaseSocket(socket).catch(() => undefined);
    });
  }

  async prepare() {
    try {
      const result = await this.codex.listVoices();
      this.voices = result.voices.v1;
      this.voice = result.voices.defaultV1;
      this.broadcast({
        type: "voices",
        voices: this.voices,
        defaultVoice: this.voice
      });
    } catch (error) {
      this.fail(error);
    }
  }

  start(
    options: { threadId?: string; voice?: string; fresh?: boolean; sdp: string },
    ownerSocket: WebSocket
  ) {
    return this.enqueue(async () => {
      if (this.ownerSocket && this.ownerSocket !== ownerSocket) {
        this.send(this.ownerSocket, { type: "session:released" });
      }
      this.ownerSocket = ownerSocket;
      this.setPhase("connecting", "opening realtime channel");
      if (this.threadId) {
        await this.codex.stopRealtime(this.threadId).catch(() => undefined);
        this.threadId = null;
      }
      this.voice = this.validVoice(options.voice);

      let response;
      if (options.threadId && !options.fresh) {
        try {
          response = await this.codex.resumeThread(options.threadId);
        } catch {
          response = await this.codex.startThread(this.cwd);
        }
      } else {
        response = await this.codex.startThread(this.cwd);
      }

      this.threadId = response.thread.id;
      await this.codex.startRealtime(this.threadId, this.voice, options.sdp);
      return this.threadId;
    });
  }

  stop(ownerSocket?: WebSocket) {
    return this.enqueue(async () => {
      if (!ownerSocket || this.ownerSocket === ownerSocket) {
        this.ownerSocket = null;
        await this.stopCurrent();
      }
      if (ownerSocket) this.send(ownerSocket, { type: "session:stopped" });
    });
  }

  appendAudio(chunk: BrowserAudioChunk) {
    if (!this.threadId) return Promise.reject(new Error("Start the voice channel first."));
    if (this.phase === "ready") this.setPhase("listening", "receiving voice");
    return this.codex.appendAudio(this.threadId, chunk);
  }

  async commitAudio() {
    if (!this.threadId) throw new Error("Start the voice channel first.");
    for (const frame of trailingSilence()) {
      await this.codex.appendAudio(this.threadId, audioChunk(frame));
    }
    this.setPhase("thinking", "turn complete");
  }

  async appendText(text: string) {
    if (!this.threadId) throw Object.assign(new Error("Open Cotalkie before sending a transcript."), { statusCode: 409 });
    const trimmed = text.trim();
    if (!trimmed) throw Object.assign(new Error("Transcript cannot be empty."), { statusCode: 400 });
    this.broadcast({ type: "transcript:done", role: "user", text: trimmed.slice(0, 120) });
    this.setPhase("thinking", "text input");
    await this.codex.appendText(this.threadId, trimmed);
  }

  async setVoice(voice: string) {
    const nextVoice = this.validVoice(voice);
    this.voice = nextVoice;
    this.broadcastState();
  }

  getState() {
    return this.stateMessage();
  }

  getDiagnostics() {
    return this.diagnostics;
  }

  recordDiagnostic(
    socket: WebSocket,
    stage: string,
    data: Record<string, unknown> = {}
  ) {
    this.diagnostics = [
      ...this.diagnostics,
      {
        at: new Date().toISOString(),
        stage: stage.slice(0, 80),
        data,
        owner: socket === this.ownerSocket
      }
    ].slice(-120);
    console.log(`[cotalkie · client] ${stage}`, JSON.stringify(data));
  }

  private validVoice(voice?: string) {
    return voice && this.voices.includes(voice) ? voice : this.voice;
  }

  private handleNotification(notification: { method: string; params?: Record<string, unknown> }) {
    const params = notification.params ?? {};
    if (!this.threadId || (typeof params.threadId === "string" && params.threadId !== this.threadId)) return;

    switch (notification.method) {
      case "thread/realtime/started":
        this.setPhase("connecting", "negotiating audio");
        break;
      case "thread/realtime/sdp":
        if (typeof params.sdp === "string") {
          this.sendOwner({ type: "sdp", sdp: params.sdp });
          this.setPhase("ready", "channel open");
        }
        break;
      case "thread/realtime/transcript/delta":
        this.broadcast({
          type: "transcript:delta",
          role: String(params.role ?? "unknown"),
          delta: String(params.delta ?? "")
        });
        break;
      case "thread/realtime/transcript/done":
        this.broadcast({
          type: "transcript:done",
          role: String(params.role ?? "unknown"),
          text: String(params.text ?? "")
        });
        if (params.role === "user") {
          this.setPhase("thinking", "working");
        } else if (params.role === "assistant") {
          this.setPhase("ready", "channel open");
        }
        break;
      case "thread/realtime/outputAudio/delta":
        this.sendOwner({ type: "audio", chunk: params.audio });
        break;
      case "thread/realtime/error":
        this.fail(new Error(String(params.message ?? "Realtime voice failed.")));
        break;
      case "thread/realtime/closed":
        if (this.phase !== "connecting" && this.threadId) {
          this.setPhase("offline", String(params.reason ?? "channel closed"));
        }
        break;
      default:
        break;
    }
  }

  private enqueue<T>(operation: () => Promise<T>) {
    const run = this.serial.then(operation, operation);
    this.serial = run.then(
      () => undefined,
      () => undefined
    );
    return run.catch((error) => {
      this.fail(error);
      throw error;
    });
  }

  private releaseSocket(socket: WebSocket) {
    return this.enqueue(async () => {
      if (this.ownerSocket !== socket) return;
      this.recordDiagnostic(socket, "owner-released", {
        threadId: this.threadId
      });
      this.ownerSocket = null;
      await this.stopCurrent();
    });
  }

  private async stopCurrent() {
    const threadId = this.threadId;
    this.threadId = null;
    if (threadId) await this.codex.stopRealtime(threadId).catch(() => undefined);
    this.setPhase("offline", "channel closed");
  }

  private fail(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    this.setPhase("error", message);
    this.broadcast({ type: "error", message });
  }

  private setPhase(phase: Phase, detail = "") {
    this.phase = phase;
    this.detail = detail;
    this.broadcastState();
  }

  private stateMessage(socket?: WebSocket) {
    return {
      type: "state",
      phase: this.phase,
      threadId: this.threadId,
      voice: this.voice,
      detail: this.detail,
      ownsAudio: Boolean(socket && socket === this.ownerSocket)
    };
  }

  private broadcastState() {
    for (const socket of this.sockets) this.send(socket, this.stateMessage(socket));
  }

  private sendOwner(message: unknown) {
    if (this.ownerSocket) this.send(this.ownerSocket, message);
  }

  private broadcast(message: unknown) {
    for (const socket of this.sockets) this.send(socket, message);
  }

  private send(socket: WebSocket, message: unknown) {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  }
}
