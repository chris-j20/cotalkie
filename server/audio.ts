const SAMPLE_RATE = 24_000;
const CHANNELS = 1;
const FRAME_SAMPLES = 960;

function pcmFrames(pcm: Buffer) {
  const byteLength = FRAME_SAMPLES * 2 * CHANNELS;
  const frames: Buffer[] = [];
  for (let offset = 0; offset < pcm.length; offset += byteLength) {
    frames.push(pcm.subarray(offset, Math.min(offset + byteLength, pcm.length)));
  }
  return frames;
}

export function audioChunk(frame: Buffer) {
  return {
    data: frame.toString("base64"),
    sampleRate: SAMPLE_RATE,
    numChannels: CHANNELS,
    samplesPerChannel: Math.floor(frame.length / 2 / CHANNELS),
    itemId: null
  };
}

export function trailingSilence(durationMs = 800) {
  const samples = Math.round((SAMPLE_RATE * durationMs) / 1000);
  return pcmFrames(Buffer.alloc(samples * 2 * CHANNELS));
}
