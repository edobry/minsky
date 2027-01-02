import { join } from "node:path";
import { cdp, evaluate } from "./cdp-tab";
import type { Scenario } from "./home-overview-fixture";

// The shell scrolls inside main. Capturing only the document at its initial
// height can omit the lower bands. Grow the viewport without changing width
// and restore the requested size before testing the actual touch targets.
const extent = `JSON.stringify((()=>{
 const page=document.querySelector('main');
 const boxes=[page,...page.querySelectorAll('*')];
 const extra=Math.max(0,...boxes.filter(el=>el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY))
    .map(el=>el.scrollHeight-el.clientHeight));
 const bottom=Math.ceil(page.lastElementChild.getBoundingClientRect().bottom);
 return {extra,bottom,height:document.documentElement.scrollHeight,overflow:document.documentElement.scrollWidth-innerWidth};
})())`;

export async function captureHome(
  ws: WebSocket,
  folder: string,
  scene: Scenario,
  width: number,
  height: number,
  settle: (ws: WebSocket) => Promise<unknown>
) {
  async function resize(value: number) {
    await cdp(ws, "Emulation.setDeviceMetricsOverride", {
      width,
      height: value,
      deviceScaleFactor: 1,
      mobile: width < 700,
    });
    await settle(ws);
  }
  async function measure() {
    return JSON.parse(await evaluate(ws, extent)) as {
      extra: number;
      bottom: number;
      height: number;
      overflow: number;
    };
  }
  const page = await measure();
  const length = Math.max(height + page.extra, page.bottom, page.height);
  if (!Number.isInteger(length) || length > 12000) throw new Error("Unreasonable fixture height");
  try {
    if (length > height) await resize(length);
    const full = await measure();
    if (full.extra > 1 || full.overflow > 0 || full.bottom > length + 1 || full.height > length + 1)
      throw new Error("Incomplete Home capture");
    const shot = await cdp(ws, "Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height: length, scale: 1 },
    });
    if (!shot.data) throw new Error("Missing Home capture");
    const png = Buffer.from(shot.data, "base64");
    if (png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== length)
      throw new Error("Capture dimensions changed");
    const written = await Bun.write(join(folder, `${scene}-${width}.png`), png);
    if (written !== png.length) throw new Error("Incomplete PNG write");
  } finally {
    if (length > height) await resize(height);
  }
}
