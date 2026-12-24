// Each pair of input samples produces three output samples. A one-third
// sample delay permits linear interpolation without looking into the next packet.
export class Pcm16To24 {
  private lowByte?: number;
  private previous?: number;
  private second = false;

  reset(): void {
    this.lowByte = this.previous = undefined;
    this.second = false;
  }

  convert(base64: string): string {
    const bytes = Buffer.from(base64, "base64");
    const input = this.lowByte === undefined ? bytes : Buffer.concat([Buffer.from([this.lowByte]), bytes]);
    this.lowByte = input.length % 2 ? input.at(-1) : undefined;
    const output = Buffer.allocUnsafe(Math.ceil(input.length / 4) * 6);
    let offset = 0;
    for (let i = 0; i + 1 < input.length; i += 2) {
      const sample = input.readInt16LE(i);
      const previous = this.previous ?? sample;
      const value = this.second ? 2 * previous + sample : previous + 2 * sample;
      offset = output.writeInt16LE(Math.round(value / 3), offset);
      if (this.second) offset = output.writeInt16LE(sample, offset);
      this.second = !this.second;
      this.previous = sample;
    }
    return output.toString("base64", 0, offset);
  }
}
