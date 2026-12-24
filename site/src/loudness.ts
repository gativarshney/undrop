// How loud a stream of audio was, for the last few seconds. The picture
// draws one bar for every 20 milliseconds of audio, which is the length of
// one audio packet, and this is where it finds the height of each bar.

export const PACKET_MS = 20;
// About 20 seconds, which is far longer than anything stays on screen.
const KEPT = 1024;

export class Loudness {
  private readonly levels = new Float32Array(KEPT);
  // Which packet each entry belongs to, so that an old entry is never
  // mistaken for a new one.
  private readonly packets = new Float64Array(KEPT).fill(-1);

  // Notes the loudness (0 to 1) at the time `at`, in milliseconds.
  note(at: number, level: number): void {
    const packet = Math.floor(at / PACKET_MS);
    const index = packet % KEPT;
    // Several notes can fall into one packet. The loudest one is kept.
    this.levels[index] = this.packets[index] === packet ? Math.max(this.levels[index]!, level) : level;
    this.packets[index] = packet;
  }

  // The loudness at the time `at`, or `unknown` if nothing was noted then.
  at(at: number, unknown: number): number {
    const packet = Math.floor(at / PACKET_MS);
    const index = packet % KEPT;
    return this.packets[index] === packet ? this.levels[index]! : unknown;
  }
}

// Returns a function that reads how loud `stream` is right now, from 0 to 1.
export function listenTo(context: AudioContext, stream: MediaStream): () => number {
  const analyser = context.createAnalyser();
  analyser.fftSize = 256;
  // The analyser is not connected to the speakers. It only listens.
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);

  return () => {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    // Speech is quiet as numbers go. Four times its average, and a square
    // root so that quiet sounds still show, fills the range well.
    return Math.min(1, Math.sqrt(Math.sqrt(sum / samples.length) * 4));
  };
}
