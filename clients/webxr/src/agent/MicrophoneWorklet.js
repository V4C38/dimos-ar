const OUTPUT_RATE = 24000;
const BLOCK_SAMPLES = 1200;

class MicrophoneProcessor extends AudioWorkletProcessor {
  // Average the input over each output sample interval. Carry fractional
  // intervals across render quanta so 44.1 kHz input keeps its timing.
  remaining = sampleRate;
  sum = 0;
  block = new Float32Array(BLOCK_SAMPLES);
  offset = 0;

  process(inputs) {
    const mono = inputs[0]?.[0];
    if (!mono) return true;
    for (const sample of mono) {
      let weight = OUTPUT_RATE;
      while (weight >= this.remaining) {
        this.sum += sample * this.remaining;
        weight -= this.remaining;
        const value = this.sum / sampleRate;
        this.block[this.offset++] = Math.max(-1, Math.min(1, value));
        this.remaining = sampleRate;
        this.sum = 0;
        if (this.offset === BLOCK_SAMPLES) {
          this.port.postMessage(this.block, [this.block.buffer]);
          this.block = new Float32Array(BLOCK_SAMPLES);
          this.offset = 0;
        }
      }
      this.sum += sample * weight;
      this.remaining -= weight;
    }
    return true;
  }
}

registerProcessor("dimos-microphone", MicrophoneProcessor);
