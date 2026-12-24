// Lets a visitor hear how long a measured silence is: a steady tone with a
// silence of that length cut into it, at real speed. It is made here, in the
// browser. It is not a recording of a call, and a real call also has the
// browser's own repair of short gaps, which this leaves out.

const TONE_HZ = 330;
const VOLUME = 0.16;
// How long the tone sounds before and after the silence.
const AROUND_S = 0.9;
// Going to zero at once would click, and the click would be louder than a
// short silence. This is short next to the shortest one.
const EDGE_S = 0.001;

export function startHearing(): void {
  let context: AudioContext | null = null;
  let playing: { tone: OscillatorNode; button: HTMLButtonElement } | null = null;

  function rest(): void {
    if (!playing) return;
    playing.button.textContent = "Hear it";
    playing.tone.onended = null;
    playing.tone.stop();
    playing = null;
  }

  for (const button of document.querySelectorAll<HTMLButtonElement>(".hear")) {
    button.addEventListener("click", () => {
      rest();
      // A browser only lets a page make sound after a click.
      context ??= new AudioContext();
      void context.resume();

      const tone = new OscillatorNode(context, { frequency: TONE_HZ });
      const volume = new GainNode(context, { gain: 0 });
      tone.connect(volume).connect(context.destination);

      const start = context.currentTime + 0.05;
      const cut = start + AROUND_S;
      const back = cut + Number(button.dataset.ms) / 1000;
      const end = back + AROUND_S;
      const level = volume.gain;
      level.setValueAtTime(0, start);
      level.linearRampToValueAtTime(VOLUME, start + 0.03);
      level.setValueAtTime(VOLUME, cut - EDGE_S);
      level.linearRampToValueAtTime(0, cut);
      level.setValueAtTime(0, back);
      level.linearRampToValueAtTime(VOLUME, back + EDGE_S);
      level.setValueAtTime(VOLUME, end - 0.05);
      level.linearRampToValueAtTime(0, end);

      tone.start(start);
      tone.stop(end);
      tone.onended = rest;
      button.textContent = "Playing";
      playing = { tone, button };
    });
  }
}
