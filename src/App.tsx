import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent
} from "react";
import {
  ArrowDownToLine,
  AudioLines,
  CircleStop,
  Mic,
  Pause,
  Phone,
  PictureInPicture2,
  Play,
  Plus,
  RotateCcw,
  Square,
  Sparkles,
  Volume2,
  VolumeX
} from "lucide-react";
import { Button } from "./components/ui/button";
import { BufferedAudioPlayer, RealtimeWebRtc } from "./lib/audio";
import type {
  ClientMessage,
  ListenMode,
  ServerMessage,
  SessionPhase,
  TranscriptEntry
} from "./lib/types";

const TRACE_COLUMNS = 48;
const TRACE_ROWS = 7;
const TRACE_INTERVAL_MS = 60;
const CODEX_METER_GAIN = 2;
const CODEX_SIGNAL = "#f5e6d1";
const USER_SIGNAL = "#f47b35";
const CHANNEL_TIMEOUT_MS = 30_000;
const HOLD_GESTURE_MS = 260;

type SignalFrame = {
  user: number;
  codex: number;
  working: boolean;
  workStep: number;
};

type TranscriptStream = {
  id: string;
  role: string;
  rendered: string;
  pending: string;
  finalText: string | null;
};

type SafariVideoElement = HTMLVideoElement & {
  webkitPresentationMode?: string;
  webkitSetPresentationMode?: (mode: "inline" | "picture-in-picture") => void;
  webkitSupportsPresentationMode?: (mode: "picture-in-picture") => boolean;
};

const EMPTY_TRACE = Array.from(
  { length: TRACE_COLUMNS },
  (): SignalFrame => ({ user: 0, codex: 0, working: false, workStep: 0 })
);

function phaseLabel(phase: SessionPhase) {
  switch (phase) {
    case "connecting":
      return "LINK";
    case "listening":
      return "IN";
    case "thinking":
      return "WORK";
    case "ready":
      return "READY";
    case "error":
      return "FAULT";
    default:
      return "OFF";
  }
}

function pixelHeight(value: number) {
  return Math.round(Math.max(0, Math.min(1, value)) * TRACE_ROWS);
}

function formatElapsed(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function canvasLines(
  context: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (line && context.measureText(candidate).width > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : ["ready"];
}

function drawPictureInPictureFrame(
  canvas: HTMLCanvasElement,
  frames: SignalFrame[],
  copy: { code: string; text: string },
  working: boolean,
  workSeconds: number,
  compact: boolean,
  inputEnabled: boolean
) {
  const context = canvas.getContext("2d");
  if (!context) return;
  const bounds = canvas.getBoundingClientRect();
  const width = Math.max(1, bounds.width);
  const height = Math.max(1, bounds.height);
  const pixelRatio = canvas.width / width;
  context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  context.clearRect(0, 0, width, height);
  context.fillStyle = "#151412";
  context.fillRect(0, 0, width, height);

  context.strokeStyle = "rgba(231, 227, 211, 0.025)";
  context.lineWidth = 1;
  for (let x = 0; x <= width; x += width / 10) {
    context.beginPath();
    context.moveTo(x, 0);
    context.lineTo(x, height);
    context.stroke();
  }
  for (let y = 0; y <= height; y += height / 4) {
    context.beginPath();
    context.moveTo(0, y);
    context.lineTo(width, y);
    context.stroke();
  }

  context.textBaseline = "middle";
  if (!compact) {
    context.font = '740 15px "Albert Sans Variable", sans-serif';
    context.fillStyle = "rgba(231, 227, 211, 0.96)";
    context.fillText("cotalkie", 20, 22);
  }

  const legendY = compact ? 18 : 43;
  context.font = '780 13px "Albert Sans Variable", sans-serif';
  context.fillStyle = USER_SIGNAL;
  context.fillRect(20, legendY - 3, 6, 6);
  context.fillText("USER", 33, legendY);
  context.fillStyle = CODEX_SIGNAL;
  context.fillRect(86, legendY - 3, 6, 6);
  context.fillText("CODEX", 99, legendY);

  if (working) {
    context.font = '740 13px "Albert Sans Variable", sans-serif';
    context.fillStyle = CODEX_SIGNAL;
    context.textAlign = "right";
    context.fillText(`WORKING ${formatElapsed(workSeconds)}`, width - 20, legendY);
    context.textAlign = "left";
  }

  const left = 20;
  const top = compact ? 38 : 58;
  const scopeWidth = width - left * 2;
  const scopeHeight = Math.max(52, height - top - (compact ? 48 : 70));
  const columnGap = 2;
  const rowGap = 2;
  const columnWidth = (scopeWidth - columnGap * (TRACE_COLUMNS - 1)) / TRACE_COLUMNS;
  const rowHeight = (scopeHeight - rowGap * (TRACE_ROWS - 1)) / TRACE_ROWS;
  const newest = frames.at(-1);
  const signalPresent = Boolean(
    newest &&
      (pixelHeight(newest.user) > 0 || pixelHeight(newest.codex) > 0 || newest.working)
  );

  for (let column = 0; column < TRACE_COLUMNS; column += 1) {
    const frame = frames[column] ?? EMPTY_TRACE[column];
    const userHeight = pixelHeight(frame.user);
    const codexHeight = pixelHeight(frame.codex);
    for (let row = 0; row < TRACE_ROWS; row += 1) {
      const x = left + column * (columnWidth + columnGap);
      const y = top + row * (rowHeight + rowGap);
      const userOn = row >= TRACE_ROWS - userHeight;
      const codexOn = row >= TRACE_ROWS - codexHeight;
      const workOn =
        working &&
        column === TRACE_COLUMNS - 1 &&
        row === 0 &&
        Math.floor(Date.now() / 450) % 2 === 0;
      const inputPulseOn =
        inputEnabled &&
        column === TRACE_COLUMNS - 1 &&
        row === TRACE_ROWS - 1 &&
        !userOn &&
        !codexOn;
      context.fillStyle =
        signalPresent && column === TRACE_COLUMNS - 1
          ? "rgba(231, 227, 211, 0.17)"
          : "rgba(231, 227, 211, 0.07)";
      context.fillRect(x, y, columnWidth, rowHeight);
      if (userOn && codexOn) {
        context.fillStyle = "#ffb165";
      } else if (userOn) {
        context.fillStyle = USER_SIGNAL;
      } else if (codexOn || workOn) {
        context.fillStyle = workOn ? "#fff9f0" : CODEX_SIGNAL;
      } else if (inputPulseOn) {
        const pulse = 0.38 + ((Math.sin(Date.now() / 420) + 1) / 2) * 0.42;
        context.fillStyle = `rgba(244, 123, 53, ${pulse})`;
      } else {
        continue;
      }
      context.fillRect(x, y, columnWidth, rowHeight);
    }
  }

  const copyY = height - (compact ? 24 : 32);
  context.font = '800 14px "Archivo Variable", sans-serif';
  context.fillStyle = copy.code === "C" || copy.code === "W" ? CODEX_SIGNAL : USER_SIGNAL;
  context.fillText(copy.code, 20, copyY);
  context.font = '500 14px "Albert Sans Variable", sans-serif';
  context.fillStyle = "rgba(231, 227, 211, 0.9)";
  const lines = canvasLines(context, copy.text, width - 70).slice(-2);
  const lineHeight = 18;
  const firstLineY = lines.length === 1 ? copyY : copyY - lineHeight / 2;
  lines.forEach((line, index) =>
    context.fillText(line, 50, firstLineY + index * lineHeight)
  );
}

export default function App() {
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectRef = useRef<number | null>(null);
  const transcriptDraftIds = useRef(new Map<string, string>());
  const transcriptStreamsRef = useRef(new Map<string, TranscriptStream>());
  const transcriptPumpRef = useRef<number | null>(null);
  const transcriptPinnedRef = useRef(true);
  const transcriptListRef = useRef<HTMLDivElement | null>(null);
  const signalChamberSlotRef = useRef<HTMLDivElement | null>(null);
  const inputGestureTimerRef = useRef<number | null>(null);
  const inputGestureHeldRef = useRef(false);
  const signalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pipVideoRef = useRef<HTMLVideoElement | null>(null);
  const pipStreamRef = useRef<MediaStream | null>(null);
  const pipFrameRef = useRef({
    frames: EMPTY_TRACE,
    copy: { code: "—", text: "ready" },
    working: false,
    workSeconds: 0,
    compact: false,
    inputEnabled: false
  });
  const pressedRef = useRef(false);
  const talkStartedAtRef = useRef(0);
  const micLevelRef = useRef(0);
  const codexLevelRef = useRef(0);
  const phaseRef = useRef<SessionPhase>("connecting");
  const workStepRef = useRef(0);
  const callRef = useRef<AbortController | null>(null);
  const stoppingRef = useRef(false);
  const [callStatus, setCallStatus] = useState<"idle" | "open" | "ending">("idle");
  const ending = callStatus === "ending";
  const activeSessionRef = useRef(false);
  const startingSessionRef = useRef<Promise<void> | null>(null);
  const pendingSessionRef = useRef<{
    resolve: () => void;
    reject: (error: Error) => void;
  } | null>(null);
  const modeRef = useRef<ListenMode>(
    (localStorage.getItem("cotalkie.listenMode") as ListenMode | null) ?? "hold"
  );
  const [phase, setPhase] = useState<SessionPhase>("connecting");
  const [detail, setDetail] = useState("starting bridge");
  const [threadId, setThreadId] = useState<string | null>(localStorage.getItem("cotalkie.threadId"));
  const [voice, setVoice] = useState(localStorage.getItem("cotalkie.voice") || "cove");
  const [voices, setVoices] = useState<string[]>(["cove"]);
  const [mode, setMode] = useState<ListenMode>(modeRef.current);
  const [pressed, setPressed] = useState(false);
  const [visualizerDocked, setVisualizerDocked] = useState(false);
  const [transcriptJumpVisible, setTranscriptJumpVisible] = useState(false);
  const [signalTrace, setSignalTrace] = useState<SignalFrame[]>(EMPTY_TRACE);
  const [workSeconds, setWorkSeconds] = useState(0);
  const [signalHold, setSignalHold] = useState<{ code: string; text: string } | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>(() => {
    try {
      const saved = localStorage.getItem("cotalkie.transcript");
      return saved ? (JSON.parse(saved) as TranscriptEntry[]).slice(-24) : [];
    } catch {
      return [];
    }
  });
  const [error, setError] = useState("");
  const [pipSupported, setPipSupported] = useState(false);
  const [pipActive, setPipActive] = useState(false);
  const [muted, setMuted] = useState(
    () => localStorage.getItem("cotalkie.outputMuted") === "true"
  );
  const [playback, setPlayback] = useState({
    playing: false,
    paused: false,
    queuedMs: 0,
    level: 0
  });
  const rtcRef = useRef<RealtimeWebRtc | null>(null);
  const playerRef = useRef<BufferedAudioPlayer | null>(null);

  const send = useCallback((message: ClientMessage) => {
    if (socketRef.current?.readyState !== WebSocket.OPEN) return false;
    socketRef.current.send(JSON.stringify(message));
    return true;
  }, []);

  if (!playerRef.current) {
    playerRef.current = new BufferedAudioPlayer((state) => {
      const displayLevel = Math.min(1, state.level * CODEX_METER_GAIN);
      setPlayback({ ...state, level: displayLevel });
      codexLevelRef.current = displayLevel;
    });
  }
  if (!rtcRef.current) {
    rtcRef.current = new RealtimeWebRtc(
      (samples, sampleRate) => playerRef.current?.enqueueFloat(samples, sampleRate),
      (level) => {
        micLevelRef.current = level;
      },
      (state) => {
        if (state === "connected") {
          setDetail("channel open");
        } else if (state === "failed" || state === "disconnected") {
          activeSessionRef.current = false;
          setError(`Audio link ${state}.`);
        }
      },
      (stage, data) => send({ type: "diagnostic", stage, data })
    );
  }

  useEffect(() => {
    localStorage.setItem("cotalkie.outputMuted", String(muted));
    playerRef.current?.setMuted(muted);
    rtcRef.current?.setOutputMuted(muted);
  }, [muted]);

  const releaseCall = useCallback((detail: string) => {
    callRef.current?.abort();
    callRef.current = null;
    startingSessionRef.current = null;
    pendingSessionRef.current?.reject(new DOMException("Call ended", "AbortError"));
    pendingSessionRef.current = null;
    activeSessionRef.current = false;
    if (inputGestureTimerRef.current !== null) {
      window.clearTimeout(inputGestureTimerRef.current);
      inputGestureTimerRef.current = null;
    }
    inputGestureHeldRef.current = false;
    pressedRef.current = false;
    modeRef.current = "hold";
    setPressed(false);
    setMode("hold");
    setCallStatus(stoppingRef.current ? "ending" : "idle");
    phaseRef.current = "offline";
    setPhase("offline");
    setDetail(detail);
    setSignalHold(null);
    setSignalTrace(EMPTY_TRACE);
    micLevelRef.current = 0;
    codexLevelRef.current = 0;
    rtcRef.current?.stop().catch(() => undefined);
    playerRef.current?.close().catch(() => undefined);

    // Finish any partially rendered line before continuing the thread later.
    if (transcriptPumpRef.current !== null) {
      window.clearInterval(transcriptPumpRef.current);
      transcriptPumpRef.current = null;
    }
    const drafts = [...transcriptStreamsRef.current.values()].map((stream) => ({
      id: stream.id,
      role: stream.role,
      text: stream.finalText ?? stream.rendered + stream.pending,
      final: true
    }));
    transcriptStreamsRef.current.clear();
    transcriptDraftIds.current.clear();
    if (drafts.length) {
      setTranscript((entries) => {
        const merged = new Map(entries.map((entry) => [entry.id, entry]));
        for (const draft of drafts) merged.set(draft.id, draft);
        return [...merged.values()].slice(-24);
      });
    }
    const video = pipVideoRef.current as SafariVideoElement | null;
    if (video && document.pictureInPictureElement === video) {
      document.exitPictureInPicture().catch(() => undefined);
    } else if (video?.webkitPresentationMode === "picture-in-picture") {
      video.webkitSetPresentationMode?.("inline");
    }
  }, []);

  function endCall() {
    if (!callRef.current || stoppingRef.current) return;
    stoppingRef.current = send({ type: "session:stop" });
    setError("");
    releaseCall(stoppingRef.current ? "ending call" : "call ended");
  }

  const startTranscriptPump = useCallback(() => {
    if (transcriptPumpRef.current !== null) return;
    transcriptPumpRef.current = window.setInterval(() => {
      const additions = new Map<string, string>();
      const completions = new Map<string, string>();
      let workRemaining = false;

      for (const [role, stream] of transcriptStreamsRef.current) {
        if (stream.pending) {
          const character = Array.from(stream.pending)[0]!;
          stream.pending = stream.pending.slice(character.length);
          stream.rendered += character;
          additions.set(stream.id, character);
        } else if (stream.finalText !== null) {
          completions.set(stream.id, stream.finalText);
          transcriptStreamsRef.current.delete(role);
          if (transcriptDraftIds.current.get(role) === stream.id) {
            transcriptDraftIds.current.delete(role);
          }
          continue;
        }

        if (stream.pending || stream.finalText !== null) workRemaining = true;
      }

      if (additions.size || completions.size) {
        setTranscript((current) => {
          let next = current;
          for (const [id, character] of additions) {
            const stream = Array.from(transcriptStreamsRef.current.values()).find(
              (candidate) => candidate.id === id
            );
            const existing = next.find((entry) => entry.id === id);
            next = existing
              ? next.map((entry) =>
                  entry.id === id ? { ...entry, text: entry.text + character } : entry
                )
              : [
                  ...next,
                  {
                    id,
                    role: stream?.role ?? "assistant",
                    text: character,
                    final: false
                  }
                ].slice(-24);
          }
          for (const [id, finalText] of completions) {
            next = next.map((entry) =>
              entry.id === id ? { ...entry, text: finalText, final: true } : entry
            );
          }
          return next;
        });
      }

      if (!workRemaining) {
        window.clearInterval(transcriptPumpRef.current!);
        transcriptPumpRef.current = null;
      }
    }, 16);
  }, []);

  const upsertTranscriptDelta = useCallback(
    (role: string, delta: string) => {
      if (!delta) return;
      let stream = transcriptStreamsRef.current.get(role);
      if (!stream) {
        const id = crypto.randomUUID();
        transcriptDraftIds.current.set(role, id);
        stream = { id, role, rendered: "", pending: "", finalText: null };
        transcriptStreamsRef.current.set(role, stream);
      }
      stream.pending += delta;
      startTranscriptPump();
    },
    [startTranscriptPump]
  );

  const finishTranscript = useCallback(
    (role: string, text: string) => {
      const finalText = text.trim();
      if (!finalText) return;
      const stream = transcriptStreamsRef.current.get(role);
      if (stream) {
        stream.finalText = finalText;
        if (finalText.startsWith(stream.rendered)) {
          stream.pending = finalText.slice(stream.rendered.length);
        }
        startTranscriptPump();
        return;
      }
      setTranscript((current) => [
        ...current,
        { id: crypto.randomUUID(), role, text: finalText, final: true }
      ].slice(-24));
    },
    [startTranscriptPump]
  );

  useEffect(() => {
    let cancelled = false;
    const connect = () => {
      if (cancelled) return;
      setPhase("connecting");
      setDetail("connecting locally");
      const protocol = location.protocol === "https:" ? "wss" : "ws";
      const socket = new WebSocket(`${protocol}://${location.host}/ws`);
      socketRef.current = socket;

      socket.onopen = () => {
        setError("");
        setPhase("offline");
        setDetail("hold to open");
      };
      socket.onmessage = async (event) => {
        const message = JSON.parse(String(event.data)) as ServerMessage;
        if (message.type === "session:stopped") {
          if (stoppingRef.current) {
            stoppingRef.current = false;
            setCallStatus("idle");
            setDetail("call ended");
          }
          return;
        }
        // A late answer must not reopen a call while the bridge is stopping it.
        if (stoppingRef.current) return;
        switch (message.type) {
          case "state":
            if (message.ownsAudio) {
              const waitingForPeer =
                message.phase === "ready" &&
                Boolean(pendingSessionRef.current) &&
                !activeSessionRef.current;
              phaseRef.current = waitingForPeer ? "connecting" : message.phase;
              setPhase(waitingForPeer ? "connecting" : message.phase);
              setDetail(waitingForPeer ? "connecting audio" : message.detail || "");
            } else {
              activeSessionRef.current = false;
              pressedRef.current = false;
              setPressed(false);
              if (message.threadId) {
                modeRef.current = "hold";
                setMode("hold");
              }
              phaseRef.current = "offline";
              setPhase("offline");
              setDetail(message.threadId ? "tap to take over" : "hold to open");
            }
            setVoice(message.voice);
            if (message.threadId) {
              setThreadId(message.threadId);
              localStorage.setItem("cotalkie.threadId", message.threadId);
            }
            break;
          case "session:released":
            releaseCall("audio moved to another device");
            break;
          case "sdp": {
            const pending = pendingSessionRef.current;
            if (!pending) break;
            try {
              await rtcRef.current?.acceptAnswer(message.sdp);
              if (pendingSessionRef.current !== pending) break;
              activeSessionRef.current = true;
              phaseRef.current = "ready";
              setPhase("ready");
              setDetail("channel open");
              if (pressedRef.current || modeRef.current === "open") {
                rtcRef.current?.setGate(true);
              }
              pending.resolve();
            } catch (cause) {
              if (pendingSessionRef.current !== pending) break;
              const failure = cause instanceof Error ? cause : new Error(String(cause));
              pending.reject(failure);
              setError(failure.message);
            }
            pendingSessionRef.current = null;
            break;
          }
          case "voices":
            setVoices(message.voices);
            if (!localStorage.getItem("cotalkie.voice")) setVoice(message.defaultVoice);
            break;
          case "audio":
            if (callRef.current) playerRef.current?.enqueue(message.chunk);
            break;
          case "transcript:delta":
            upsertTranscriptDelta(message.role, message.delta);
            break;
          case "transcript:done":
            finishTranscript(message.role, message.text);
            break;
          case "error":
            setError(message.message);
            pendingSessionRef.current?.reject(new Error(message.message));
            pendingSessionRef.current = null;
            break;
        }
      };
      socket.onclose = () => {
        if (cancelled) return;
        stoppingRef.current = false;
        releaseCall("bridge unavailable");
        reconnectRef.current = window.setTimeout(connect, 1400);
      };
      socket.onerror = () => setError("Local voice bridge unavailable.");
    };
    connect();
    return () => {
      cancelled = true;
      if (reconnectRef.current) window.clearTimeout(reconnectRef.current);
      socketRef.current?.close();
    };
  }, [finishTranscript, releaseCall, send, upsertTranscriptDelta]);

  useEffect(() => {
    modeRef.current = mode;
    localStorage.setItem("cotalkie.listenMode", mode);
  }, [mode]);

  useEffect(() => {
    phaseRef.current = phase;
    if (phase !== "thinking") {
      setWorkSeconds(0);
      return;
    }
    const startedAt = Date.now();
    setWorkSeconds(0);
    const workClock = window.setInterval(() => {
      setWorkSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(workClock);
  }, [phase]);

  useEffect(() => {
    const traceClock = window.setInterval(() => {
      const working = phaseRef.current === "thinking";
      if (working) workStepRef.current += 1;
      setSignalTrace((current) => [
        ...current.slice(1),
        {
          user: pressedRef.current ? micLevelRef.current : 0,
          codex: codexLevelRef.current,
          working,
          workStep: workStepRef.current
        }
      ]);
    }, TRACE_INTERVAL_MS);
    return () => window.clearInterval(traceClock);
  }, []);

  useEffect(() => {
    const updatePinnedState = () => {
      const mobileLayout = window.matchMedia("(max-width: 820px)").matches;
      if (mobileLayout) {
        const page = document.scrollingElement;
        const pinned = Boolean(
          page && page.scrollHeight - page.scrollTop - page.clientHeight <= 48
        );
        transcriptPinnedRef.current = pinned;
        setTranscriptJumpVisible(!pinned);
        return;
      }
      const list = transcriptListRef.current;
      const pinned = Boolean(
        list && list.scrollHeight - list.scrollTop - list.clientHeight <= 32
      );
      transcriptPinnedRef.current = pinned;
      setTranscriptJumpVisible(!pinned);
    };
    const list = transcriptListRef.current;
    updatePinnedState();
    list?.addEventListener("scroll", updatePinnedState, { passive: true });
    window.addEventListener("scroll", updatePinnedState, { passive: true });
    window.addEventListener("resize", updatePinnedState);
    return () => {
      list?.removeEventListener("scroll", updatePinnedState);
      window.removeEventListener("scroll", updatePinnedState);
      window.removeEventListener("resize", updatePinnedState);
    };
  }, []);

  useEffect(() => {
    localStorage.setItem("cotalkie.transcript", JSON.stringify(transcript));
    if (!transcriptPinnedRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      if (window.matchMedia("(max-width: 820px)").matches) {
        const page = document.scrollingElement;
        if (page) page.scrollTop = page.scrollHeight;
      } else {
        const list = transcriptListRef.current;
        if (list) list.scrollTop = list.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [transcript]);

  useEffect(() => {
    const resumeAudio = () => {
      if (document.visibilityState !== "visible") return;
      rtcRef.current?.resumeAfterInterruption().catch(() => undefined);
      playerRef.current?.resumeAfterInterruption().catch(() => undefined);
    };
    document.addEventListener("visibilitychange", resumeAudio);
    window.addEventListener("pageshow", resumeAudio);
    return () => {
      document.removeEventListener("visibilitychange", resumeAudio);
      window.removeEventListener("pageshow", resumeAudio);
    };
  }, []);

  useEffect(() => {
    const updateVisualizerDock = () => {
      const slot = signalChamberSlotRef.current;
      const mobileLayout = window.matchMedia("(max-width: 820px)").matches;
      const docked = Boolean(
        slot && mobileLayout && slot.getBoundingClientRect().top < 12
      );
      setVisualizerDocked(docked);
    };
    updateVisualizerDock();
    window.addEventListener("scroll", updateVisualizerDock, { passive: true });
    window.addEventListener("resize", updateVisualizerDock);
    return () => {
      window.removeEventListener("scroll", updateVisualizerDock);
      window.removeEventListener("resize", updateVisualizerDock);
    };
  }, []);

  useEffect(() => {
    const canvas = signalCanvasRef.current;
    if (!canvas) return;
    const resizeCanvas = () => {
      const bounds = canvas.getBoundingClientRect();
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.max(1, Math.round(bounds.width * pixelRatio));
      const height = Math.max(1, Math.round(bounds.height * pixelRatio));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
    };
    resizeCanvas();
    const observer = new ResizeObserver(resizeCanvas);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = signalCanvasRef.current;
    const video = pipVideoRef.current as SafariVideoElement | null;
    if (!canvas || !video) return;
    const standardSupport =
      typeof video.requestPictureInPicture === "function" &&
      document.pictureInPictureEnabled !== false;
    const safariSupport = Boolean(
      video.webkitSupportsPresentationMode?.("picture-in-picture") &&
        video.webkitSetPresentationMode
    );
    const supported =
      typeof canvas.captureStream === "function" && (standardSupport || safariSupport);
    setPipSupported(false);
    const liveVideoTrack = pipStreamRef.current
      ?.getVideoTracks()
      .some((track) => track.readyState === "live");
    if (supported && !liveVideoTrack) {
      pipStreamRef.current = canvas.captureStream(15);
      video.controls = true;
      video.srcObject = pipStreamRef.current;
      video.play().catch(() => undefined);
    }

    const entered = () => setPipActive(true);
    const left = () => setPipActive(false);
    const sourceReady = () => setPipSupported(supported);
    const presentationChanged = () =>
      setPipActive(video.webkitPresentationMode === "picture-in-picture");
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) sourceReady();
    video.addEventListener("loadedmetadata", sourceReady);
    video.addEventListener("enterpictureinpicture", entered);
    video.addEventListener("leavepictureinpicture", left);
    video.addEventListener("webkitpresentationmodechanged", presentationChanged);
    return () => {
      video.removeEventListener("loadedmetadata", sourceReady);
      video.removeEventListener("enterpictureinpicture", entered);
      video.removeEventListener("leavepictureinpicture", left);
      video.removeEventListener("webkitpresentationmodechanged", presentationChanged);
    };
  }, []);

  useEffect(() => {
    const draw = () => {
      const canvas = signalCanvasRef.current;
      if (!canvas) return;
      const frame = pipFrameRef.current;
      drawPictureInPictureFrame(
        canvas,
        frame.frames,
        frame.copy,
        frame.working,
        frame.workSeconds,
        frame.compact,
        frame.inputEnabled
      );
    };
    draw();
    const frameClock = window.setInterval(draw, 1000 / 15);
    return () => window.clearInterval(frameClock);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.repeat || modeRef.current !== "hold") return;
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select, button")) return;
      event.preventDefault();
      beginTalk();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code !== "Space" || modeRef.current !== "hold") return;
      event.preventDefault();
      endTalk();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  });

  useEffect(
    () => () => {
      if (inputGestureTimerRef.current !== null) {
        window.clearTimeout(inputGestureTimerRef.current);
      }
      callRef.current?.abort();
      for (const track of pipStreamRef.current?.getTracks() ?? []) track.stop();
      rtcRef.current?.stop().catch(() => undefined);
      playerRef.current?.close().catch(() => undefined);
    },
    []
  );

  async function ensureSession(fresh = false, selectedVoice = voice) {
    if (stoppingRef.current) return;
    if (activeSessionRef.current && !fresh && selectedVoice === voice) return;
    if (startingSessionRef.current) {
      const pendingCall = callRef.current;
      try {
        await startingSessionRef.current;
      } catch (error) {
        if (!pendingCall?.signal.aborted) throw error;
      }
      return;
    }
    if (socketRef.current?.readyState !== WebSocket.OPEN) {
      throw new Error("Local voice bridge unavailable.");
    }

    const call = callRef.current ?? new AbortController();
    callRef.current = call;
    setCallStatus("open");
    const starting = (async () => {
      setError("");
      setPhase("connecting");
      setDetail("waiting for microphone");
      const offer = rtcRef.current!.createOffer(call.signal, (stage) => {
        if (call.signal.aborted) return;
        setDetail(stage);
        if (stage === "microphone ready" && (pressedRef.current || modeRef.current === "open")) {
          rtcRef.current?.setGate(true);
        }
      });
      const [sdp] = await Promise.all([offer, playerRef.current?.prime()]);
      call.signal.throwIfAborted();
      setDetail("opening realtime channel");
      const answer = new Promise<void>((resolve, reject) => {
        let pending: {
          resolve: () => void;
          reject: (error: Error) => void;
        };
        const timeout = window.setTimeout(() => {
          if (pendingSessionRef.current === pending) pendingSessionRef.current = null;
          reject(new Error("The realtime channel did not answer. Tap TALK to retry."));
        }, CHANNEL_TIMEOUT_MS);
        pending = {
          resolve: () => {
            window.clearTimeout(timeout);
            resolve();
          },
          reject: (error) => {
            window.clearTimeout(timeout);
            reject(error);
          }
        };
        pendingSessionRef.current = pending;
      });
      const savedThreadId = localStorage.getItem("cotalkie.threadId") || undefined;
      const sent = fresh
        ? send({ type: "session:new", sdp, voice: selectedVoice })
        : send({ type: "session:start", sdp, threadId: savedThreadId, voice: selectedVoice });
      if (!sent) pendingSessionRef.current?.reject(new Error("Local voice bridge unavailable."));
      await answer;
    })();

    startingSessionRef.current = starting;
    try {
      await starting;
    } catch (cause) {
      if (call.signal.aborted) return;
      send({ type: "session:stop" });
      releaseCall("tap to retry");
      phaseRef.current = "error";
      setPhase("error");
      throw cause;
    } finally {
      if (startingSessionRef.current === starting) startingSessionRef.current = null;
    }
  }

  async function restartSession(fresh = false, selectedVoice = voice) {
    activeSessionRef.current = false;
    await ensureSession(fresh, selectedVoice);
  }

  async function beginTalk() {
    if (pressedRef.current || stoppingRef.current) return;
    setError("");
    pressedRef.current = true;
    talkStartedAtRef.current = performance.now();
    setPressed(true);
    send({
      type: "diagnostic",
      stage: "talk-pressed",
      data: { activeSession: activeSessionRef.current, phase: phaseRef.current }
    });
    try {
      await ensureSession();
      if (pressedRef.current && activeSessionRef.current) rtcRef.current?.setGate(true);
    } catch (cause) {
      pressedRef.current = false;
      setPressed(false);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function endTalk() {
    if (!pressedRef.current) return;
    pressedRef.current = false;
    setPressed(false);
    send({
      type: "diagnostic",
      stage: "talk-released",
      data: {
        activeSession: activeSessionRef.current,
        heldMs: Math.round(performance.now() - talkStartedAtRef.current)
      }
    });
    if (modeRef.current === "hold") {
      rtcRef.current?.setGate(false);
    }
  }

  function beginInputGesture(event: ReactPointerEvent<HTMLButtonElement>) {
    event.currentTarget.setPointerCapture(event.pointerId);
    inputGestureHeldRef.current = false;
    if (modeRef.current === "open" && pressedRef.current) return;
    if (inputGestureTimerRef.current !== null) {
      window.clearTimeout(inputGestureTimerRef.current);
    }
    inputGestureTimerRef.current = window.setTimeout(() => {
      inputGestureTimerRef.current = null;
      inputGestureHeldRef.current = true;
      modeRef.current = "hold";
      setMode("hold");
      beginTalk();
    }, HOLD_GESTURE_MS);
  }

  function endInputGesture(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    if (stoppingRef.current) return;
    if (inputGestureTimerRef.current !== null) {
      window.clearTimeout(inputGestureTimerRef.current);
      inputGestureTimerRef.current = null;
    }
    if (inputGestureHeldRef.current) {
      inputGestureHeldRef.current = false;
      endTalk();
      return;
    }
    changeMode(modeRef.current === "open" && pressedRef.current ? "hold" : "open");
  }

  function cancelInputGesture() {
    if (inputGestureTimerRef.current !== null) {
      window.clearTimeout(inputGestureTimerRef.current);
      inputGestureTimerRef.current = null;
    }
    if (inputGestureHeldRef.current) {
      inputGestureHeldRef.current = false;
      endTalk();
    }
  }

  async function changeMode(nextMode: string) {
    if (nextMode !== "hold" && nextMode !== "open") return;
    setMode(nextMode);
    modeRef.current = nextMode;
    setError("");
    try {
      if (nextMode === "open") {
        await ensureSession();
        if (!activeSessionRef.current || modeRef.current !== "open") return;
        rtcRef.current?.setGate(true);
        pressedRef.current = true;
        setPressed(true);
      } else {
        rtcRef.current?.setGate(false);
        pressedRef.current = false;
        setPressed(false);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setMode("hold");
      modeRef.current = "hold";
    }
  }

  async function startNewThread() {
    if (transcriptPumpRef.current !== null) {
      window.clearInterval(transcriptPumpRef.current);
      transcriptPumpRef.current = null;
    }
    setTranscript([]);
    transcriptDraftIds.current.clear();
    transcriptStreamsRef.current.clear();
    localStorage.removeItem("cotalkie.threadId");
    setThreadId(null);
    try {
      await restartSession(true);
      if (modeRef.current === "open") rtcRef.current?.setGate(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function changeVoice(nextVoice: string) {
    setVoice(nextVoice);
    localStorage.setItem("cotalkie.voice", nextVoice);
    if (!activeSessionRef.current) return;
    try {
      await restartSession(false, nextVoice);
      if (modeRef.current === "open") rtcRef.current?.setGate(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const latestEntry = transcript.at(-1);
  const hasPlayback = playback.queuedMs > 20;
  const liveSignal = pressed || playback.playing || phase === "thinking";
  const liveListening = mode === "open" && pressed;
  const pushToTalkActive = mode === "hold" && pressed;
  const modeHint =
    liveListening
      ? "TAP TO CLOSE"
      : pushToTalkActive
        ? "RELEASE TO CLOSE"
        : "TAP LIVE · HOLD PTT";
  const liveSignalCopy = {
    code: latestEntry?.role === "assistant" ? "C" : latestEntry ? "U" : "—",
    text:
      phase === "connecting"
        ? detail || "opening channel"
        : latestEntry?.text || "ready"
  };
  const displayedSignalCopy = signalHold ?? liveSignalCopy;
  pipFrameRef.current = {
    frames: signalTrace,
    copy: displayedSignalCopy,
    working: phase === "thinking",
    workSeconds,
    compact: visualizerDocked,
    inputEnabled: pressed
  };

  async function togglePlayback() {
    const wasPaused = playback.paused;
    if (!wasPaused) setSignalHold(liveSignalCopy);
    try {
      await playerRef.current?.togglePause();
      if (wasPaused) setSignalHold(null);
    } catch (cause) {
      if (!wasPaused) setSignalHold(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function toggleMute() {
    setMuted((current) => !current);
  }

  function jumpToTranscript() {
    transcriptPinnedRef.current = true;
    setTranscriptJumpVisible(false);
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = reducedMotion ? "auto" : "smooth";
    if (window.matchMedia("(max-width: 820px)").matches) {
      const page = document.scrollingElement;
      page?.scrollTo({ top: page.scrollHeight, behavior });
      return;
    }
    const list = transcriptListRef.current;
    list?.scrollTo({ top: list.scrollHeight, behavior });
  }

  function togglePictureInPicture() {
    const video = pipVideoRef.current as SafariVideoElement | null;
    if (!video) return;
    setError("");
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture().catch((cause) => {
        setError(
          `Picture in Picture: ${cause instanceof Error ? cause.message : String(cause)}`
        );
      });
      return;
    }
    if (video.webkitPresentationMode === "picture-in-picture") {
      video.webkitSetPresentationMode?.("inline");
      return;
    }
    if (
      typeof video.requestPictureInPicture === "function" &&
      document.pictureInPictureEnabled !== false
    ) {
      video
        .requestPictureInPicture()
        .then(() => setPipActive(true))
        .catch((cause) => {
          setPipActive(false);
          setError(
            `Picture in Picture: ${cause instanceof Error ? cause.message : String(cause)}`
          );
        });
      return;
    }
    if (
      video.webkitSupportsPresentationMode?.("picture-in-picture") &&
      video.webkitSetPresentationMode
    ) {
      video.webkitSetPresentationMode("picture-in-picture");
      setPipActive(true);
      return;
    }
    setError("Picture in Picture: Safari does not expose PiP for this video stream.");
  }

  return (
    <main className="app-shell">
      <video
        ref={pipVideoRef}
        className="pip-source"
        muted
        playsInline
        autoPlay
        controls
        aria-hidden="true"
      />
      <section className="instrument" aria-label="Cotalkie realtime voice instrument">
        <header className="instrument-header">
          <div className="wordmark">
            <img src="/cotalkie-icon.svg?v=field" alt="" width="34" height="34" />
            <span>co</span>
            <strong>talkie</strong>
            <small>01</small>
          </div>
          <div className="header-actions">
            <span
              className={`status-readout status-${phase}`}
              role="status"
              aria-live="polite"
            >
              <i aria-hidden="true" />
              <span>
                <b>{phaseLabel(phase)}</b>
                <small>{error || detail}</small>
              </span>
            </span>
            <Button
              variant="ghost"
              size="icon"
              data-skip-channel-warm
              disabled={ending}
              onClick={startNewThread}
              title="New voice thread"
              aria-label="Start a new voice thread"
            >
              <Plus size={18} />
            </Button>
          </div>
        </header>

        <div className="signal-chamber-slot" ref={signalChamberSlotRef}>
          <section
            className={`signal-chamber ${liveSignal ? "is-live" : ""} ${
              phase === "thinking" ? "is-working" : ""
            } ${visualizerDocked ? "is-docked" : ""}`}
          >
            <canvas
              ref={signalCanvasRef}
              className="signal-canvas"
              width={640}
              height={360}
              role="img"
              aria-label={`${phaseLabel(phase)}. ${displayedSignalCopy.code}: ${displayedSignalCopy.text}`}
            />
          </section>
          {visualizerDocked ? (
            <div className="dock-controls" aria-label="Live voice controls">
              <div className="dock-control-group is-left">
                <button
                  type="button"
                  className={pipActive ? "is-active" : ""}
                  onClick={togglePictureInPicture}
                  disabled={!pipSupported}
                  title={pipActive ? "Return the visualizer to the page" : "Open Picture in Picture"}
                  aria-label={pipActive ? "Return the visualizer to the page" : "Open Picture in Picture"}
                  aria-pressed={pipActive}
                >
                  <PictureInPicture2 size={17} />
                </button>
              </div>
              <div className="dock-control-group is-center">
                <button
                  type="button"
                  className={playback.paused ? "is-active" : ""}
                  onClick={togglePlayback}
                  disabled={!hasPlayback}
                  title={playback.paused ? "Resume Codex audio" : "Pause Codex audio"}
                  aria-label={playback.paused ? "Resume Codex audio" : "Pause Codex audio"}
                  aria-pressed={playback.paused}
                >
                  {playback.paused ? (
                    <Play size={16} fill="currentColor" />
                  ) : (
                    <Pause size={16} fill="currentColor" />
                  )}
                </button>
                <button
                  type="button"
                  className={muted ? "is-active" : ""}
                  onClick={toggleMute}
                  title={muted ? "Restore Codex audio" : "Mute Codex audio"}
                  aria-label={muted ? "Restore Codex audio" : "Mute Codex audio"}
                  aria-pressed={muted}
                >
                  {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
                </button>
              </div>
              <div className="dock-control-group is-right">
                {callStatus !== "idle" && (
                  <button
                    type="button"
                    className="end-call"
                    onClick={endCall}
                    disabled={ending}
                    aria-label="End call"
                    title="End call"
                  >
                    <Phone size={17} fill="currentColor" aria-hidden="true" />
                  </button>
                )}
                <button
                  disabled={ending}
                  type="button"
                  className={`dock-input-button ${pressed ? "is-active" : ""}`}
                  onPointerDown={beginInputGesture}
                  onPointerUp={endInputGesture}
                  onPointerCancel={cancelInputGesture}
                  title={liveListening ? "Stop live listening" : "Tap for live, hold for push to talk"}
                  aria-label={
                    liveListening ? "Stop live listening" : "Tap for live, hold for push to talk"
                  }
                  aria-pressed={pressed}
                >
                  {liveListening ? (
                    <Square size={15} fill="currentColor" />
                  ) : (
                    <Mic size={17} />
                  )}
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <section className="transport">
          <div className="transport-actions">
            <Button
              variant="default"
              className="pip-button"
              onClick={togglePictureInPicture}
              disabled={!pipSupported}
              title={pipSupported ? "Open the visualizer in Picture in Picture" : "Picture in Picture unavailable"}
            >
              <PictureInPicture2 size={17} />
              {pipActive ? "DOCK" : "PIP"}
            </Button>
            <Button
              variant="default"
              className={`mute-button ${muted ? "is-active" : ""}`}
              onClick={toggleMute}
              title={muted ? "Restore Codex audio" : "Mute Codex audio"}
              aria-label={muted ? "Restore Codex audio" : "Mute Codex audio"}
              aria-pressed={muted}
            >
              {muted ? <VolumeX size={17} /> : <Volume2 size={17} />}
              {muted ? "UNMUTE" : "MUTE"}
            </Button>
            <Button
              variant="default"
              className="pause-button"
              onClick={togglePlayback}
              disabled={!hasPlayback}
            >
              {playback.paused ? <Play size={17} fill="currentColor" /> : <Pause size={17} fill="currentColor" />}
              {playback.paused ? "RESUME" : "PAUSE"}
            </Button>
          </div>
          <div className="transport-copy">
            <strong>
              {playback.paused
                ? "PAUSED"
                : muted
                  ? "MUTED"
                  : playback.playing
                    ? "PLAYING"
                    : hasPlayback
                      ? "BUFFERED"
                      : "IDLE"}
            </strong>
            <small>
              {muted
                ? "assistant audio silenced"
                : hasPlayback
                  ? `${(playback.queuedMs / 1000).toFixed(1)} s retained`
                  : "audio bus"}
            </small>
          </div>
        </section>

        <section className="talk-deck">
          <button
            type="button"
            disabled={ending}
            className={`talk-control ${pressed ? "is-pressed" : ""} ${
              liveListening ? "is-open" : ""
            }`}
            onPointerDown={beginInputGesture}
            onPointerUp={endInputGesture}
            onPointerCancel={cancelInputGesture}
            aria-pressed={pressed}
            aria-label={
              liveListening
                ? "Stop live microphone"
                : pushToTalkActive
                  ? "Push to talk active; release to stop"
                  : "Tap for live listening or hold for push to talk"
            }
          >
            <span className="talk-icon">
              {liveListening ? <AudioLines size={31} /> : <Mic size={31} />}
            </span>
            <strong>{pressed ? (liveListening ? "LISTENING" : "TALKING") : "TALK"}</strong>
            <small>{modeHint}</small>
          </button>
        </section>

        <footer className="instrument-footer">
          <Button
            type="button"
            className="end-call"
            onClick={endCall}
            disabled={callStatus !== "open"}
            aria-label="End call"
          >
            <Phone size={17} fill="currentColor" aria-hidden="true" />
            {ending ? "ENDING…" : "END CALL"}
          </Button>
          <label className="voice-picker" data-skip-channel-warm>
            <span>VOICE</span>
            <select value={voice} onChange={(event) => changeVoice(event.target.value)}>
              {voices.map((item) => (
                <option key={item} value={item}>
                  {item.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
        </footer>

        {error ? (
          <div className="fault-line is-visible" role="alert">
            <CircleStop size={14} />
            <span>{error}</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => restartSession(false).catch((cause) => setError(String(cause)))}
            >
              <RotateCcw size={13} />
              RETRY
            </Button>
          </div>
        ) : null}
      </section>

      <aside className="transcript-rail" aria-label="Voice transcript">
        <div className="rail-header">
          <span>REC</span>
          <Sparkles size={15} />
          <small>{transcript.length.toString().padStart(2, "0")}</small>
        </div>
        <div className="transcript-list" ref={transcriptListRef}>
          {transcript.length ? (
            transcript.map((entry) => (
              <article
                key={entry.id}
                className={`transcript-entry role-${entry.role} ${entry.final ? "" : "is-streaming"}`}
              >
                <span>{entry.role === "assistant" ? "C" : "U"}</span>
                <p>{entry.text}</p>
              </article>
            ))
          ) : (
            <div className="transcript-empty">
              <AudioLines size={18} />
              <span>signal becomes text</span>
            </div>
          )}
        </div>
      </aside>
      {transcriptJumpVisible && transcript.length ? (
        <button
          type="button"
          className="jump-to-transcript"
          onClick={jumpToTranscript}
          aria-label="Jump to transcript"
          title="Jump to transcript"
        >
          <ArrowDownToLine size={14} />
          <span>TRANSCRIPT</span>
        </button>
      ) : null}
    </main>
  );
}
