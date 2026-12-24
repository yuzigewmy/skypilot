import { expect, it } from "vitest";
import { Pcm16To24 } from "../src/pcm-resampler.js";

it("preserves PCM16 duration and interpolation across arbitrary transport chunks", () => {
  const input = Buffer.alloc(32000);
  for (let i = 0; i < input.length; i += 2) input.writeInt16LE(i - 16000, i);
  const sampler = new Pcm16To24();
  const convert = (data: Buffer) => Buffer.from(sampler.convert(data.toString("base64")), "base64");
  const whole = convert(input);
  expect(whole.length).toBe(48000);
  expect(whole.readInt16LE(0)).toBe(-16000);
  expect(whole.readInt16LE(47998)).toBe(15998);
  for (let i = 2; i < whole.length; i += 2) {
    const step = whole.readInt16LE(i) - whole.readInt16LE(i - 2);
    if (step < 1 || step > 2) throw new Error("Discontinuity at byte " + i);
  }
  sampler.reset();
  const pieces = [];
  for (let offset = 0; offset < input.length;) {
    const end = offset + 1 + ((offset * 73) % 323);
    pieces.push(convert(input.subarray(offset, end)));
    offset = end;
  }
  expect(Buffer.concat(pieces).equals(whole)).toBe(true);
  convert(input.subarray(0, 3));
  sampler.reset();
  expect(convert(Buffer.alloc(3200)).equals(Buffer.alloc(4800))).toBe(true);
});
