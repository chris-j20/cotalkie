import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface, type Interface } from "node:readline";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type Notification = { method: string; params?: Record<string, unknown> };
const REALTIME_VOICE_PROMPT =
  "Speak at a brisk but natural pace, approximately 1.2 times normal conversational speed. Keep the voice pitch and expression natural.";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

interface ThreadResponse {
  thread: {
    id: string;
  };
}

interface VoicesResponse {
  voices: {
    v1: string[];
    v2: string[];
    defaultV1: string;
    defaultV2: string;
  };
}

export class CodexAppServer {
  private child: ChildProcessWithoutNullStreams | null = null;
  private reader: Interface | null = null;
  private initialized: Promise<void> | null = null;
  private requestId = 1;
  private pending = new Map<number, PendingRequest>();
  private listeners = new Set<(notification: Notification) => void>();

  constructor(readonly executable = resolveCodexExecutable()) {}

  onNotification(listener: (notification: Notification) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async startThread(cwd: string) {
    return this.request<ThreadResponse>("thread/start", {
      cwd,
      threadSource: "cotalkie",
      sessionStartSource: "startup"
    });
  }

  async resumeThread(threadId: string) {
    return this.request<ThreadResponse>("thread/resume", { threadId });
  }

  async startRealtime(threadId: string, voice: string, sdp: string) {
    return this.request("thread/realtime/start", {
      threadId,
      outputModality: "audio",
      voice,
      version: "v3",
      includeStartupContext: false,
      flushTranscriptTailOnSessionEnd: true,
      prompt: REALTIME_VOICE_PROMPT,
      transport: {
        type: "webrtc",
        sdp
      }
    });
  }

  async stopRealtime(threadId: string) {
    return this.request("thread/realtime/stop", { threadId });
  }

  async appendAudio(
    threadId: string,
    audio: {
      data: string;
      sampleRate: number;
      numChannels: number;
      samplesPerChannel: number | null;
      itemId: string | null;
    }
  ) {
    return this.request("thread/realtime/appendAudio", { threadId, audio });
  }

  async appendText(threadId: string, text: string) {
    return this.request("thread/realtime/appendText", { threadId, text, role: "user" });
  }

  async listVoices() {
    return this.request<VoicesResponse>("thread/realtime/listVoices", {});
  }

  async version() {
    return new Promise<string>((resolve) => {
      const child = spawn(this.executable, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += String(chunk);
      });
      child.once("exit", () => resolve(output.trim() || "unknown"));
      child.once("error", () => resolve("unknown"));
    });
  }

  async shutdown() {
    if (this.child && !this.child.killed) this.child.kill("SIGTERM");
    this.reset(new Error("Codex app-server stopped."));
  }

  private async request<T = unknown>(method: string, params: JsonValue): Promise<T> {
    await this.ensureStarted();
    return this.send<T>(method, params);
  }

  private async ensureStarted() {
    if (this.initialized) return this.initialized;

    this.child = spawn(
      this.executable,
      ["app-server", "--enable", "realtime_conversation", "--listen", "stdio://"],
      {
        stdio: ["pipe", "pipe", "pipe"]
      }
    );
    this.reader = createInterface({ input: this.child.stdout });
    this.reader.on("line", (line) => this.handleLine(line));
    this.child.stderr.on("data", (chunk) => {
      const line = String(chunk).trim();
      if (line) console.warn("[cotalkie · codex]", line);
    });
    this.child.once("error", (error) => this.reset(error));
    this.child.once("exit", (code) => this.reset(new Error(`Codex app-server exited (${code ?? "signal"}).`)));

    this.initialized = this.send("initialize", {
      clientInfo: {
        name: "cotalkie",
        title: "Cotalkie",
        version: "0.1.0"
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false
      }
    })
      .then(() => {
        this.write({ method: "initialized", params: {} });
      })
      .catch((error) => {
        this.reset(error);
        throw error;
      });

    return this.initialized;
  }

  private send<T>(method: string, params: JsonValue): Promise<T> {
    if (!this.child) return Promise.reject(new Error("Codex app-server is not running."));
    const id = this.requestId++;

    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server timed out: ${method}`));
      }, 45_000);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timeout
      });
      this.write({ id, method, params }, (error) => {
        if (!error) return;
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  private write(message: Record<string, unknown>, callback?: (error?: Error | null) => void) {
    this.child?.stdin.write(`${JSON.stringify(message)}\n`, callback);
  }

  private handleLine(line: string) {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timeout);
      this.pending.delete(message.id);
      if (message.error && typeof message.error === "object") {
        const error = message.error as { code?: number; message?: string };
        pending.reject(new Error(error.message ?? `Codex app-server error ${error.code ?? ""}`.trim()));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (typeof message.method === "string") {
      const notification = message as Notification;
      for (const listener of this.listeners) listener(notification);
    }
  }

  private reset(error: Error) {
    this.reader?.close();
    this.reader = null;
    this.child = null;
    this.initialized = null;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timeout);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

export function resolveCodexExecutable() {
  const configured = process.env.CODEX_BIN?.trim();
  if (configured) return configured;
  const bundled = [
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    "/Applications/Codex.app/Contents/Resources/codex"
  ].find(existsSync);
  return bundled ?? "codex";
}
