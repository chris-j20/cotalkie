import type { AudioChunk } from "./types";

const MICROPHONE_TIMEOUT_MS = 20_000;
const MONITOR_TIMEOUT_MS = 4_000;
const ICE_GATHER_TIMEOUT_MS = 8_000;
const CONNECTION_TIMEOUT_MS = 15_000;
const MICROPHONE_METER_GAIN = 6;

type AudioSessionType = "auto" | "playback" | "play-and-record";

function setAudioSessionType(type: AudioSessionType) {
  const audioSession = (
    navigator as Navigator & {
      audioSession?: { type: AudioSessionType };
    }
  ).audioSession;
  if (!audioSession) return;
  try {
    audioSession.type = type;
  } catch {
    // Safari versions without a writable AudioSession API fall back to automatic routing.
  }
}

function base64ToBytes(value: string) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export class RealtimeWebRtc {
  private peer: RTCPeerConnection | null = null;
  private stream: MediaStream | null = null;
  private track: MediaStreamTrack | null = null;
  private outputElement: HTMLAudioElement | null = null;
  private monitorContext: AudioContext | null = null;
  private monitorReady: Promise<AudioContext> | null = null;
  private monitorWorklet: AudioWorkletNode | null = null;
  private remoteSource: MediaStreamAudioSourceNode | null = null;
  private remoteWorklet: AudioWorkletNode | null = null;
  private meterFrame = 0;
  private inputDetected = false;
  private remotePreRoll: Float32Array[] = [];
  private remoteTailFrames = 0;
  private outputMuted = false;
  private directOutput = false;

  constructor(
    private readonly onRemoteAudio: (samples: Float32Array, sampleRate: number) => void,
    private readonly onInputLevel: (level: number) => void,
    private readonly onConnectionState: (state: RTCPeerConnectionState) => void,
    private readonly onDiagnostic: (
      stage: string,
      data?: Record<string, string | number | boolean | null>
    ) => void
  ) {}

  async createOffer(signal: AbortSignal, onStage?: (stage: string) => void) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone unavailable in this browser.");

    setAudioSessionType("play-and-record");
    this.report("microphone-requested", {
      userActivation: navigator.userActivation?.isActive ?? false,
      platform: navigator.platform || "unknown",
      userAgent: navigator.userAgent
    });
    const needsMicrophone = !this.stream || !this.stream.active;
    const microphoneRequest = needsMicrophone
      ? navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        })
      : null;
    const monitorReady = this.prepareMonitor();

    this.closePeer();

    if (microphoneRequest) {
      let microphoneTimer = 0;
      try {
        const stream = await Promise.race([
          microphoneRequest,
          new Promise<never>((_, reject) => {
            microphoneTimer = window.setTimeout(
              () =>
                reject(
                  new Error("Microphone access is still waiting. Allow microphone access, then tap TALK again.")
                ),
              MICROPHONE_TIMEOUT_MS
            );
          })
        ]);
        // Permission can arrive after the user has already ended this call.
        signal.throwIfAborted();
        this.stream = stream;
      } catch (error) {
        microphoneRequest
          .then((stream) => stream.getTracks().forEach((track) => track.stop()))
          .catch(() => undefined);
        throw error;
      } finally {
        window.clearTimeout(microphoneTimer);
      }
      this.track = this.stream.getAudioTracks()[0] ?? null;
      if (!this.track) throw new Error("No microphone track was available.");
      this.track.enabled = false;
      const settings = this.track.getSettings();
      this.track.onmute = () => this.report("microphone-muted");
      this.track.onunmute = () => this.report("microphone-unmuted");
      this.track.onended = () => this.report("microphone-ended");
      this.report("microphone-ready", {
        readyState: this.track.readyState,
        muted: this.track.muted,
        sampleRate: settings.sampleRate ?? null,
        channelCount: settings.channelCount ?? null
      });
      onStage?.("microphone ready");
      monitorReady
        .then(() => {
          if (!signal.aborted) this.startInputMeter();
        })
        .catch((cause) => {
          this.report("meter-failed", { message: errorMessage(cause) });
          console.warn("[cotalkie · meter]", cause);
        });
    }

    const stream = this.stream;
    const track = this.track;
    if (!stream || !track) throw new Error("No microphone track was available.");

    const peer = new RTCPeerConnection();
    this.peer = peer;
    peer.onconnectionstatechange = () => {
      this.report("peer-connection-state", {
        connectionState: peer.connectionState,
        iceConnectionState: peer.iceConnectionState
      });
      this.onConnectionState(peer.connectionState);
    };
    peer.oniceconnectionstatechange = () =>
      this.report("peer-ice-state", {
        connectionState: peer.connectionState,
        iceConnectionState: peer.iceConnectionState
      });
    peer.onicegatheringstatechange = () =>
      this.report("peer-ice-gathering", { state: peer.iceGatheringState });
    peer.ontrack = (event) => {
      this.report("remote-track", {
        kind: event.track.kind,
        muted: event.track.muted,
        readyState: event.track.readyState
      });
      const remoteStream = event.streams[0] ?? new MediaStream([event.track]);
      const outputElement = document.createElement("audio");
      outputElement.autoplay = true;
      outputElement.hidden = true;
      outputElement.muted = true;
      outputElement.srcObject = remoteStream;
      outputElement.play().catch(() => undefined);
      this.outputElement = outputElement;
      this.captureRemoteStream(remoteStream, signal).catch((cause) => {
        if (signal.aborted || this.peer !== peer) return;
        this.directOutput = true;
        outputElement.muted = this.outputMuted;
        outputElement.play().catch(() => undefined);
        console.warn("[cotalkie · direct audio fallback]", cause);
      });
    };
    peer.createDataChannel("oai-events");
    peer.addTrack(track, stream);

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    await this.waitForIceGathering(peer);
    signal.throwIfAborted();
    const localSdp = peer.localDescription?.sdp;
    if (!localSdp) throw new Error("The browser could not create an audio offer.");
    this.report("offer-ready", {
      bytes: localSdp.length,
      candidates: countCandidates(localSdp),
      iceGatheringState: peer.iceGatheringState
    });
    onStage?.("opening realtime channel");
    return localSdp;
  }

  setGate(open: boolean) {
    if (!this.track) {
      this.report("microphone-gate-missing", { requestedOpen: open });
      return;
    }
    this.track.enabled = open;
    if (open) this.inputDetected = false;
    this.report("microphone-gate", {
      enabled: this.track.enabled,
      muted: this.track.muted,
      readyState: this.track.readyState
    });
  }

  setOutputMuted(muted: boolean) {
    this.outputMuted = muted;
    if (this.outputElement && this.directOutput) {
      this.outputElement.muted = muted;
    }
  }

  async acceptAnswer(sdp: string) {
    if (!this.peer) throw new Error("The local WebRTC channel is not prepared.");
    this.report("answer-received", {
      bytes: sdp.length,
      candidates: countCandidates(sdp)
    });
    await this.peer.setRemoteDescription({ type: "answer", sdp });
    this.report("answer-applied", {
      connectionState: this.peer.connectionState,
      iceConnectionState: this.peer.iceConnectionState
    });
    await this.waitForConnection(this.peer);
  }

  async stop() {
    this.closePeer();
    this.track = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    if (this.monitorWorklet) this.monitorWorklet.port.onmessage = null;
    const context = this.monitorContext;
    this.monitorContext = null;
    this.monitorReady = null;
    this.monitorWorklet = null;
    this.remoteSource = null;
    this.remoteWorklet = null;
    this.onInputLevel(0);
    setAudioSessionType("auto");
    this.report("audio-stopped");
    if (context && context.state !== "closed") await context.close();
  }

  async resumeAfterInterruption() {
    if (!this.stream) return;
    setAudioSessionType("play-and-record");
    const context = this.monitorContext;
    if (context && context.state !== "closed" && context.state !== "running") {
      await context.resume().catch(() => undefined);
    }
    await this.outputElement?.play().catch(() => undefined);
    this.report("audio-resume", {
      contextState: context?.state ?? null,
      trackState: this.track?.readyState ?? null,
      trackMuted: this.track?.muted ?? null,
      peerState: this.peer?.connectionState ?? null
    });
  }

  private prepareMonitor() {
    if (this.monitorReady) return this.monitorReady;
    const context = new AudioContext();
    this.monitorContext = context;
    context.resume().catch(() => undefined);
    this.report("meter-loading", { contextState: context.state });
    this.monitorReady = Promise.all([
      context.audioWorklet.addModule("/pcm-capture-processor.js"),
      context.audioWorklet.addModule("/remote-audio-processor.js")
    ]).then(() => {
      this.report("meter-ready", { contextState: context.state });
      return context;
    });
    return this.monitorReady;
  }

  private startInputMeter() {
    if (!this.stream || this.monitorWorklet) return;
    const context = this.monitorContext;
    if (!context) return;
    const source = context.createMediaStreamSource(this.stream);
    const worklet = new AudioWorkletNode(context, "pcm-capture-processor");
    this.monitorWorklet = worklet;
    const silent = context.createGain();
    silent.gain.value = 0;
    source.connect(worklet);
    worklet.connect(silent).connect(context.destination);
    worklet.port.onmessage = (event: MessageEvent<Float32Array>) => {
      this.meterFrame += 1;
      if (this.meterFrame % 2) return;
      let sum = 0;
      for (const sample of event.data) sum += sample * sample;
      const level = Math.min(
        1,
        Math.sqrt(sum / Math.max(1, event.data.length)) * MICROPHONE_METER_GAIN
      );
      if (!this.inputDetected && this.track?.enabled && level > 0.025) {
        this.inputDetected = true;
        this.report("microphone-input-detected", { level: Number(level.toFixed(3)) });
      }
      this.onInputLevel(level);
    };
  }

  private async captureRemoteStream(stream: MediaStream, signal: AbortSignal) {
    let monitorTimer = 0;
    const context = await Promise.race([
      this.monitorReady,
      new Promise<never>((_, reject) => {
        monitorTimer = window.setTimeout(
          () => reject(new Error("Audio monitor startup timed out.")),
          MONITOR_TIMEOUT_MS
        );
      })
    ]).finally(() => window.clearTimeout(monitorTimer));
    if (signal.aborted) return;
    if (!context) throw new Error("The audio monitor is not ready.");
    this.remoteSource?.disconnect();
    this.remoteWorklet?.disconnect();
    const source = context.createMediaStreamSource(stream);
    this.remoteSource = source;
    const worklet = new AudioWorkletNode(context, "remote-audio-processor");
    this.remoteWorklet = worklet;
    const silent = context.createGain();
    silent.gain.value = 0;
    source.connect(worklet);
    worklet.connect(silent).connect(context.destination);
    worklet.port.onmessage = (event: MessageEvent<Float32Array>) => {
      const samples = event.data;
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      const rms = Math.sqrt(sum / Math.max(1, samples.length));
      if (rms > 0.0015) {
        for (const preRoll of this.remotePreRoll) {
          this.onRemoteAudio(preRoll, context.sampleRate);
        }
        this.remotePreRoll = [];
        this.remoteTailFrames = 12;
        this.onRemoteAudio(samples, context.sampleRate);
      } else if (this.remoteTailFrames > 0) {
        this.remoteTailFrames -= 1;
        this.onRemoteAudio(samples, context.sampleRate);
      } else {
        this.remotePreRoll = [...this.remotePreRoll.slice(-2), samples];
      }
    };
  }

  private closePeer() {
    if (this.remoteWorklet) this.remoteWorklet.port.onmessage = null;
    this.setGate(false);
    if (this.peer) {
      this.peer.ontrack = null;
      this.peer.onconnectionstatechange = null;
      this.peer.close();
      this.peer = null;
    }
    this.remoteSource?.disconnect();
    this.remoteWorklet?.disconnect();
    this.remoteSource = null;
    this.remoteWorklet = null;
    if (this.outputElement) {
      this.outputElement.pause();
      this.outputElement.srcObject = null;
      this.outputElement = null;
    }
    this.directOutput = false;
    this.remotePreRoll = [];
    this.remoteTailFrames = 0;
  }

  private waitForIceGathering(peer: RTCPeerConnection) {
    if (peer.iceGatheringState === "complete") return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = () => {
        window.clearTimeout(timeout);
        peer.removeEventListener("icegatheringstatechange", onStateChange);
        resolve();
      };
      const onStateChange = () => {
        if (peer.iceGatheringState === "complete") finish();
      };
      const timeout = window.setTimeout(() => {
        this.report("peer-ice-gathering-timeout", {
          state: peer.iceGatheringState
        });
        finish();
      }, ICE_GATHER_TIMEOUT_MS);
      peer.addEventListener("icegatheringstatechange", onStateChange);
    });
  }

  private waitForConnection(peer: RTCPeerConnection) {
    if (
      peer.connectionState === "connected" ||
      peer.iceConnectionState === "connected" ||
      peer.iceConnectionState === "completed"
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        window.clearTimeout(timeout);
        peer.removeEventListener("connectionstatechange", onStateChange);
        peer.removeEventListener("iceconnectionstatechange", onStateChange);
        if (error) reject(error);
        else resolve();
      };
      const onStateChange = () => {
        if (
          peer.connectionState === "connected" ||
          peer.iceConnectionState === "connected" ||
          peer.iceConnectionState === "completed"
        ) {
          this.report("peer-connected", {
            connectionState: peer.connectionState,
            iceConnectionState: peer.iceConnectionState
          });
          finish();
        } else if (peer.connectionState === "failed" || peer.iceConnectionState === "failed") {
          finish(
            new Error(
              `Audio link failed (connection ${peer.connectionState}, ICE ${peer.iceConnectionState}).`
            )
          );
        }
      };
      const timeout = window.setTimeout(
        () =>
          finish(
            new Error(
              `Audio link timed out (connection ${peer.connectionState}, ICE ${peer.iceConnectionState}).`
            )
          ),
        CONNECTION_TIMEOUT_MS
      );
      peer.addEventListener("connectionstatechange", onStateChange);
      peer.addEventListener("iceconnectionstatechange", onStateChange);
    });
  }

  private report(
    stage: string,
    data: Record<string, string | number | boolean | null> = {}
  ) {
    this.onDiagnostic(stage, data);
  }
}

function countCandidates(sdp: string) {
  return sdp.match(/^a=candidate:/gm)?.length ?? 0;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export class BufferedAudioPlayer {
  private context: AudioContext | null = null;
  private output: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private meterSamples = new Float32Array(512);
  private meterAnimation = 0;
  private lastMeterAt = 0;
  private smoothedLevel = 0;
  private nextStartAt = 0;
  private activeSources = 0;
  private paused = false;
  private queuedMs = 0;
  private primed = false;
  private muted = false;

  constructor(
    private readonly onState: (state: { playing: boolean; paused: boolean; queuedMs: number; level: number }) => void
  ) {}

  async prime() {
    this.primed = true;
    const context = this.ensureContext();
    if (context.state === "suspended" && !this.paused) {
      await context.resume().catch(() => undefined);
    }
  }

  enqueue(chunk: AudioChunk) {
    const bytes = base64ToBytes(chunk.data);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const channels = Math.max(1, chunk.numChannels);
    const frames = Math.floor(bytes.byteLength / 2 / channels);
    if (!frames) return;
    const samples = new Float32Array(frames);
    for (let frame = 0; frame < frames; frame += 1) {
      samples[frame] = view.getInt16(frame * channels * 2, true) / 0x8000;
    }
    this.enqueueFloat(samples, chunk.sampleRate);
  }

  enqueueFloat(samples: Float32Array, sampleRate: number) {
    const context = this.ensureContext();
    if (!samples.length) return;
    const audioBuffer = context.createBuffer(1, samples.length, sampleRate);
    const target = audioBuffer.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) {
      target[index] = samples[index];
    }

    const source = context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.analyser!);
    const startAt = Math.max(this.nextStartAt, context.currentTime + 0.035);
    source.start(startAt);
    this.nextStartAt = startAt + audioBuffer.duration;
    this.activeSources += 1;
    this.queuedMs += audioBuffer.duration * 1000;
    this.emit(this.smoothedLevel);

    source.onended = () => {
      if (this.context !== context) return;
      this.activeSources = Math.max(0, this.activeSources - 1);
      this.queuedMs = Math.max(0, this.queuedMs - audioBuffer.duration * 1000);
      if (!this.activeSources) this.nextStartAt = context.currentTime;
      this.emit(this.smoothedLevel);
    };

    if (this.primed && !this.paused && context.state === "suspended") {
      context.resume().catch(() => undefined);
    }
  }

  async togglePause() {
    const context = this.ensureContext();
    if (this.paused) {
      await context.resume();
      if (this.context !== context) return;
      this.paused = false;
    } else {
      await context.suspend();
      if (this.context !== context) return;
      this.paused = true;
    }
    if (this.paused) this.smoothedLevel = 0;
    this.emit(0);
  }

  get isPaused() {
    return this.paused;
  }

  get hasAudio() {
    return this.activeSources > 0;
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    const context = this.context;
    const output = this.output;
    if (!context || !output) return;
    output.gain.cancelScheduledValues(context.currentTime);
    output.gain.setTargetAtTime(muted ? 0 : 1, context.currentTime, 0.008);
  }

  async close() {
    if (this.meterAnimation) cancelAnimationFrame(this.meterAnimation);
    const context = this.context;
    this.primed = false;
    this.context = null;
    this.output = null;
    this.analyser = null;
    this.meterAnimation = 0;
    this.lastMeterAt = 0;
    this.smoothedLevel = 0;
    this.nextStartAt = 0;
    this.activeSources = 0;
    this.queuedMs = 0;
    this.paused = false;
    this.emit(0);
    if (context && context.state !== "closed") await context.close();
  }

  async resumeAfterInterruption() {
    const context = this.context;
    if (!context || this.paused || context.state === "closed" || context.state === "running") return;
    await context.resume().catch(() => undefined);
    this.emit(0);
  }

  private ensureContext() {
    if (!this.context) {
      this.context = new AudioContext();
      this.output = this.context.createGain();
      this.analyser = this.context.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0;
      this.output.gain.value = this.muted ? 0 : 1;
      this.analyser.connect(this.output);
      this.output.connect(this.context.destination);
      this.startMeter();
    }
    return this.context;
  }

  private startMeter() {
    const update = (now: number) => {
      const analyser = this.analyser;
      if (!analyser || !this.context || this.context.state === "closed") {
        this.meterAnimation = 0;
        return;
      }
      if (now - this.lastMeterAt >= 32) {
        this.lastMeterAt = now;
        analyser.getFloatTimeDomainData(this.meterSamples);
        let sum = 0;
        let peak = 0;
        for (const sample of this.meterSamples) {
          sum += sample * sample;
          peak = Math.max(peak, Math.abs(sample));
        }
        const rms = Math.sqrt(sum / this.meterSamples.length);
        const measured =
          this.paused || !this.activeSources ? 0 : Math.min(1, Math.max(rms * 3, peak * 0.7));
        const smoothing = measured > this.smoothedLevel ? 0.42 : 0.13;
        this.smoothedLevel += (measured - this.smoothedLevel) * smoothing;
        if (this.smoothedLevel < 0.002) this.smoothedLevel = 0;
        this.emit(this.smoothedLevel);
      }
      this.meterAnimation = requestAnimationFrame(update);
    };
    this.meterAnimation = requestAnimationFrame(update);
  }

  private emit(level: number) {
    this.onState({
      playing: this.activeSources > 0 && !this.paused,
      paused: this.paused,
      queuedMs: this.queuedMs,
      level
    });
  }
}
