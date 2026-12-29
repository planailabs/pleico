// Runs beside the page's sound: takes samples at the rate that speech to text wants, and hands them on in
// chunks. See speech.js.
registerProcessor("pleico-samples", class extends AudioWorkletProcessor {
  constructor({ processorOptions: { rate, chunk } }) {
    super();
    this.step = sampleRate / rate; this.at = 0; this.before = 0; this.out = new Float32Array(chunk); this.n = 0; this.on = true;
    this.port.onmessage = () => {
      this.on = false;
      if (this.n) this.port.postMessage(this.out.slice(0, this.n));
      this.port.postMessage(null);
    };
  }

  process([[input]]) {
    if (!this.on || !input) return this.on;
    // `at` is where the next sample lies, between the last one of the block before (-1) and those of this one.
    for (; this.at <= input.length - 1; this.at += this.step) {
      const i = Math.floor(this.at), part = this.at - i, a = i < 0 ? this.before : input[i];
      this.out[this.n++] = part ? a + (input[i + 1] - a) * part : a;
      if (this.n === this.out.length) { this.port.postMessage(this.out, [this.out.buffer]); this.out = new Float32Array(this.n); this.n = 0; }
    }
    this.at -= input.length;
    this.before = input[input.length - 1];
    return true;
  }
});
