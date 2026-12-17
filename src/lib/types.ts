export type ListenMode = "hold" | "open";
export type SessionPhase = "offline" | "connecting" | "ready" | "listening" | "thinking" | "error";

export interface AudioChunk {
  data: string;
  sampleRate: number;
  numChannels: number;
  samplesPerChannel: number | null;
  itemId: string | null;
}

export interface TranscriptEntry {
  id: string;
  role: string;
  text: string;
  final: boolean;
}

export type DiagnosticValue = string | number | boolean | null;

export type ClientMessage =
  | { type: "session:start"; sdp: string; threadId?: string; voice?: string }
  | { type: "session:new"; sdp: string; voice?: string }
  | { type: "session:stop" }
  | { type: "audio"; chunk: AudioChunk }
  | { type: "audio:commit" }
  | { type: "text"; text: string }
  | { type: "voice:set"; voice: string }
  | { type: "diagnostic"; stage: string; data?: Record<string, DiagnosticValue> };

export type ServerMessage =
  | {
      type: "state";
      phase: SessionPhase;
      threadId: string | null;
      voice: string;
      detail?: string;
      ownsAudio: boolean;
    }
  | { type: "voices"; voices: string[]; defaultVoice: string }
  | { type: "sdp"; sdp: string }
  | { type: "session:released" }
  | { type: "session:stopped" }
  | { type: "audio"; chunk: AudioChunk }
  | { type: "transcript:delta"; role: string; delta: string }
  | { type: "transcript:done"; role: string; text: string }
  | { type: "error"; message: string };
