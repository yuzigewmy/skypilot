import { expect, it } from "vitest";
import { ActionLineBlockedError, ActionLineDecoder } from "../src/action-lines.js";
import { mapCuaCallToDesktopActions, type CuaFunctionCall } from "../src/cua-runner.js";

const batch = (body: string) => `SKY1\n${body}\nEND`;
const wait = 'wait 100 "等"';
const click = 'click 0 1000 confirm " 确认目标 "';
const text = '  上海 😀 e\u0301 \uFFFD "END" \\ click 1 2 allow "next"  ';
const allow = { decision: "allow" };
const confirm = { decision: "require_confirmation", explanation: "确认目标" };
const controls = { clear_before_typing: false, press_enter: false };

function decode(...chunks: string[]) {
  const decoder = new ActionLineDecoder();
  const candidates = chunks.flatMap(chunk => decoder.push(chunk));
  const calls = decoder.finish();
  expect(candidates).toEqual(calls);
  return { calls, terminal: decoder.terminal };
}

const mappings: [string, string, CuaFunctionCall["args"]][] = [
  ['move 1000 0 allow "悬停"', "move", { x: 1000, y: 0, intent: "悬停", safety_decision: allow }],
  [click, "click", { x: 0, y: 1000, intent: "确认目标", safety_decision: confirm }],
  [`type focus allow "输入" ${JSON.stringify(text)}`, "type", {
    ...controls, intent: "输入", safety_decision: allow, text,
  }],
  ['type 1 2 confirm "确认目标" " "', "type", {
    x: 1, y: 2, ...controls, intent: "确认目标", safety_decision: confirm, text: " ",
  }],
  ['inspect "窗口"', "inspect_active_window", { intent: "窗口" }],
  ['inspect 0 1 "局部"', "inspect_active_window", { x: 0, y: 1, intent: "局部" }],
  [wait, "wait", { milliseconds: 100, intent: "等" }],
  ['wait 5000 "等"', "wait", { milliseconds: 5000, intent: "等" }],
  ['observe "新图"', "take_screenshot", { intent: "新图" }],
];
for (const direction of ["left", "right", "up", "down"]) {
  const magnitude = direction === "left" ? 1 : 1000;
  mappings.push([`scroll 22 333 ${direction} ${magnitude} allow "滚动"`, "scroll", {
    x: 22, y: 333, direction, magnitude_in_pixels: magnitude, intent: "滚动", safety_decision: allow,
  }]);
}

it("roundTripsAllVerbs", () => {
  for (const [line, name, args] of mappings) {
    const wire = batch(line).replaceAll("\n", "\r\n") + "\r\n";
    const bytes = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const chunks = Array.from(Buffer.from(wire), byte => bytes.decode(Uint8Array.of(byte), { stream: true }));
    const { calls, terminal } = decode(...chunks, bytes.decode());
    expect(terminal).toBeUndefined();
    expect(calls).toEqual([{ id: "line-1", name, args }]);
    const call = calls[0]!;
    const mapped = mapCuaCallToDesktopActions(call.name, call.args);
    expect(mapped).toEqual(mapCuaCallToDesktopActions(name, args));
    expect(mapped.unsupportedReason).toBeUndefined();
    if (name === "click") expect(mapped.actions).toEqual([{ kind: "click", point: { x: 0, y: 1000 }, button: "left" }]);
  }
  expect(decode(batch('finish " 完成 "'))).toEqual({ calls: [], terminal: { kind: "finish", outputText: "完成" } });
  expect(decode(batch("unsupported"))).toEqual({ calls: [], terminal: { kind: "unsupported" } });
});

it("rejects malformed or truncated UTF-8 before accepting a batch", () => {
  for (const tail of [[0xff], [0xed, 0xa0, 0x80], [0xe2, 0x82]]) {
    const bytes = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const decoder = new ActionLineDecoder();
    expect(decoder.push(bytes.decode(Buffer.from(batch(wait)), { stream: true }))).toHaveLength(1);
    expect(() => {
      decoder.push(bytes.decode(Uint8Array.from(tail), { stream: true }));
      decoder.push(bytes.decode());
      decoder.finish();
    }).toThrow(TypeError);
  }
});

it("returns only new complete candidates, isolated from the one final batch", () => {
  const decoder = new ActionLineDecoder();
  expect(decoder.push(`SKY1\n${wait}\r`)).toEqual([]);
  const first = decoder.push(`\n${wait}\n${wait}\n${click}`);
  expect(first.map(c => c.id)).toEqual(["line-1", "line-2", "line-3"]);
  first[0]!.args.milliseconds = 5000;
  const last = decoder.push("\nEN");
  expect(last.map(c => c.id)).toEqual(["line-4"]);
  (last[0]!.args.safety_decision as typeof confirm).decision = "allow";
  expect(decoder.push("D")).toEqual([]);
  const calls = decoder.finish();
  expect(calls).toHaveLength(4);
  expect(calls[0]!.args.milliseconds).toBe(100);
  expect(calls[3]!.args.safety_decision).toEqual(confirm);
  expect(() => decoder.finish()).toThrow();
  expect(() => decoder.push("\n")).toThrow();
});

it("treats escaped commands, combining marks and split UTF-16 pairs as data", () => {
  const wire = batch(String.raw`type focus allow "say \"hi\"" "\u4e0a\u6d77 \uD83D\uDE00 😀 e\u0301 \\ \/ END"`);
  const { calls } = decode(...wire.split(""));
  expect(calls).toHaveLength(1);
  expect(calls[0]!.args).toMatchObject({ intent: 'say "hi"', text: "上海 😀 😀 e\u0301 \\ / END" });
});

function rejects(...chunks: string[]) {
  const decoder = new ActionLineDecoder();
  expect(() => {
    for (const chunk of chunks) decoder.push(chunk);
    decoder.finish();
  }, JSON.stringify(chunks).slice(0, 140)).toThrow();
  expect(decoder.terminal).toBeUndefined();
  expect(() => decoder.push("END")).toThrow();
  expect(() => decoder.finish()).toThrow();
}

it("rejectsCommandSmuggling", () => {
  for (const field of [
    "", "\n", "\r", "\t", "\u001f", "\u007f", "\u0085", "\u009f", "\u2028", "\u2029", "\ud800", "\udfff",
    "\\n", "\\r", "\\t", "\\u0000", "\\u0085", "\\u2028", "\\u2029", "\\ud800", "\\udfff", "\ud800\\udc00", "\\ud800\udc00",
    '\\', '\\x00', '\\uQQQQ', '" "third', 'x\nEND\nSKY1\nclick 1 2 allow "入侵',
  ]) {
    rejects(batch(`type focus allow "输入" "${field}"`));
    rejects(batch(`observe "${field}"`));
  }
  for (const line of [
    'type focus allow "填" "a" clear', 'type focus allow "填" "a" "submit"', 'type focus allow "x""y"',
    'type focus allow "x" null', 'type focus allow "x" ["a"]', 'type focus allow "x" "a" userConfirmed',
    'click 0 1 allow "目标" done', 'click 0 1 require_confirmation "目标"', 'click 0 1 ALLOW "目标"',
    'click 0 1 "allow" "目标"', 'click 0 1 __proto__ "目标"', 'move 1 2 allow "   "', 'inspect 1 "视图"',
    'hold "x"', 'hotkey "Return"', 'drag 1 2 allow "x"', 'open_application_or_url "x"', 'canvas "x"',
    'script "x"', 'vfs_memory "x"', 'type focus "x" "y"', 'unsupported "x"', 'finish "x" "y"',
  ]) rejects(batch(line));
});

it("rejectsInvalidOrIncompleteBatch", () => {
  for (const wire of [
    "", "SKY1", "SKY1\nEND", batch(""), batch("SKY1"), batch("\n" + wait), batch(wait + "\n"), batch(wait + " "),
    batch(" " + wait), batch(wait.replace(" ", "\t")), batch(wait.replace(" ", "  ")), batch(wait.replace(" ", "\u00a0")),
    batch(wait).replace("\n", "\r"), batch(wait) + "\r", batch(wait) + "\n\n", batch(wait) + "更多",
    "\uFEFF" + batch(wait), "正文\n" + batch(wait), "```\n" + batch(wait) + "\n```", batch(wait) + batch(click),
    batch(Array(5).fill(wait).join("\n")), batch('finish "x"\n' + wait), batch(wait + '\nfinish "x"'),
    batch("unsupported\n" + wait), batch(wait + "\nunsupported"), batch(click + '\ntype focus allow "写" "上海"'),
  ]) rejects(wire);
  for (const [line] of mappings) {
    if (!line.startsWith("wait ")) rejects(batch(line + "\n" + wait));
  }
  for (const number of ["", "-1", "+1", "00", "01", "1.0", "1e2", "٠", "0x1", "1001", "NaN", "Infinity"]) {
    rejects(batch(`click ${number} 1 allow "目标"`));
    rejects(batch(`type 1 ${number} allow "填" "x"`));
    rejects(batch(`scroll 1 2 up ${number} allow "滚动"`));
  }
  for (const number of ["99", "5001", "0100", "100.0", "1e3"]) rejects(batch(`wait ${number} "等"`));
  rejects(batch('scroll 1 2 up 0 allow "滚动"'));
  rejects(batch('scroll 1 2 Down 1 allow "滚动"'));
  const wire = batch(click);
  for (let end = 0; end < wire.length; end++) rejects(wire.slice(0, end));
  rejects(wire, "\n", "正文");
  rejects(batch('finish "完成"') + "\n", " ");
  rejects(batch("unsupported"), "!");
});

it("rejects trailing data immediately, even after a wait-only batch", () => {
  for (const line of [wait, click, 'finish "完成"', "unsupported"]) {
    const decoder = new ActionLineDecoder();
    decoder.push(batch(line));
    expect(decoder.terminal).toBeUndefined();
    expect(() => decoder.push("!")).toThrow();
    expect(() => decoder.finish()).toThrow();
  }
});

it("blocks the entire batch even after a valid wait candidate", () => {
  for (const verb of ["click 1 2", "move 1 2", "scroll 1 2 down 3", "type focus"]) {
    const decoder = new ActionLineDecoder();
    expect(decoder.push(`SKY1\n${wait}\n`)).toHaveLength(1);
    const line = `${verb} block "禁止"${verb === "type focus" ? ' "x"' : ""}`;
    expect(() => decoder.push(`${line}\nEND`)).toThrow(ActionLineBlockedError);
    expect(() => decoder.finish()).toThrow();
  }
});

it("enforces UTF-8 field and line limits incrementally", () => {
  const intent = "😀".repeat(64);
  const value = "😀".repeat(256);
  const line = `type focus allow "${intent}" "${value}"`;
  expect(decode(...batch(line).split("")).calls).toMatchObject([{ args: { text: value } }]);
  rejects(batch(line.replace(intent, intent + "x")));
  rejects(batch(line.replace(value, value + "x")));
  const exact = 'type focus allow "x" "' + "\\u0061".repeat(333) + "中😀".repeat(3) + "x".repeat(6) + '"';
  expect(Buffer.byteLength(exact)).toBe(2048);
  expect(decode(...batch(exact).split("")).calls).toHaveLength(1);
  const decoder = new ActionLineDecoder();
  decoder.push("SKY1\n" + exact);
  expect(() => decoder.push("x")).toThrow();
  expect(() => decoder.finish()).toThrow();
  expect(() => new ActionLineDecoder().push("a".repeat(1_000_000))).toThrow();
});

it("checks 1,024 seeded fragmentations and invalid mutations before any dispatch", () => {
  let seed = 0x5a17;
  const pick = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 0x100000000) * limit);
  };
  const split = (wire: string) => {
    const chunks: string[] = [];
    for (let i = 0; i < wire.length;) {
      const size = 1 + pick(8);
      chunks.push(wire.slice(i, i + size));
      i += size;
    }
    return chunks;
  };
  let dispatched = 0;
  for (let i = 0; i < 1024; i++) {
    const line = mappings[pick(mappings.length)]![0];
    const wire = batch((wait + "\n").repeat(pick(4)) + line).replaceAll("\n", pick(2) ? "\r\n" : "\n");
    expect(decode(...split(wire))).toEqual(decode(wire));
    const pos = pick(wire.length + 1);
    const invalid = wire.slice(0, pos) + "\u0000" + wire.slice(pos);
    expect(() => {
      const decoder = new ActionLineDecoder();
      for (const part of split(invalid)) decoder.push(part);
      dispatched += decoder.finish().length;
    }).toThrow();
  }
  expect(dispatched).toBe(0);
});
