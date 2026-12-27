import { expect, it } from "vitest";
import { call, replay, verify } from "./fixtures/continuous-task.js";

const click = (x: number, intent?: string) => call("click", { x, y: 200, intent });

it.each(["tree", "no AX", "sparse", "growing", "unchanged", "bounce"])("keeps working through distinct navigation states without rewarding loops (%s)", async mode => {
  let step = 0;
  const labels = ["搜索", "目的地", "路线", "出发时间", "路线详情"];
  const value = () => labels[mode === "bounce" ? step % 2 : mode === "unchanged" ? 0 : step]!;
  const d = replay({ goal: "查找目的地，然后打开路线详情" }, {
    view: () => ({ app: "offline", window: "main", labels: [value()] }),
    tree: () => mode === "sparse" && step < 4 ? 'TREE:\nAXWindow "地图"' :
      mode === "growing" ? 'TREE:\n' + labels.slice(0, step + 1).map(label => 'AXStaticText "' + label + '"').join("\n") :
      mode === "no AX" && step < 4 ? "" : 'TREE:\nAXStaticText "' + value() + '"',
    decide: () => step < 4 ? [click(100 + step * 100)] : [verify("路线详情", true)],
    apply() { step++; },
  });
  const result = await d.run(8);
  if (mode !== "unchanged" && mode !== "bounce") {
    expect(result.receipt).toMatchObject({ kind: "success", text: "路线详情" });
    expect(step).toBe(4);
  } else {
    expect(result.receipt?.kind).toBe("paused");
    expect(result.summary).not.toContain("请检查目标后继续");
    expect(step).toBeLessThan(4);
  }
});
