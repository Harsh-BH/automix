// node app/test_show.mjs [picture numbers]   Does any picture of the party screen flash? Takes a minute or two and needs Chrome.
// The limit is WCAG 2.3.1: no more than three flashes in any second (light swinging by 0.1 with the dark side under 0.8, or
// strong red) on a quarter of any patch a third of the screen wide and high. The screen is averaged in 16x9 cells, so a patch
// is 5x3 cells and a quarter is 4. The page's clock is ours: 72 frames a second of a hard beat, however busy the computer is.
import { spawn } from "node:child_process"; import { createServer } from "node:http"; import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import path from "node:path";
const dir = import.meta.dirname, tmp = mkdtempSync(path.join(tmpdir(), "show-")), shots = process.env.SHOTS; // SHOTS=folder: keep a picture of each
const web = createServer((q, a) => { try { const f = q.url === "/show" ? "show.html" : path.basename(q.url), kind = { js: "text/javascript", css: "text/css", html: "text/html" }[f.split(".").pop()]; const body = readFileSync(path.join(dir, f)); a.writeHead(200, { "Content-Type": kind || "text/plain" }); a.end(body); } catch { a.writeHead(404); a.end(); } });
await new Promise((r) => web.listen(0, "127.0.0.1", r));
const chrome = spawn("nice", ["google-chrome-stable", "--headless=new", "--no-first-run", "--use-angle=gl-egl", "--ignore-gpu-blocklist", `--user-data-dir=${tmp}`, "--remote-debugging-port=0", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const port = await new Promise((r) => { let s = ""; chrome.stderr.on("data", (b) => { s += b; const m = /127\.0\.0\.1:(\d+)\/devtools/.exec(s); if (m) r(m[1]); }); });

function clock() { // runs in the page before anything else
  window.at = 0; performance.now = () => window.at; window.requestAnimationFrame = (f) => { window.next = f; };
  window.BroadcastChannel = class { set onmessage(f) { window.tell = f; } };
}
function measure(picture, seconds) { // runs in the page: every frame of one picture, in 144 cells
  const n = 16 * 9, c = document.createElement("canvas"); c.width = 80; c.height = 45; const x = c.getContext("2d", { willReadFrequently: true }), art = document.getElementById("art"); x.imageSmoothingQuality = "high";
  const LIN = Array.from({ length: 256 }, (_, v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)), light = Array.from({ length: n }, () => []), red = Array.from({ length: n }, () => []);
  const step = () => {
    window.at += 1000 / 72; const beat = (window.at / 1000) * (132 / 60), kick = Math.exp(-5 * (beat % 1)), bass = Math.exp(-4 * ((beat + 0.5) % 1)), hat = Math.exp(-9 * ((beat * 4) % 1));
    window.tell({ data: { title: "Test song", next: "", left: 100, ask: "", beat, levels: { vocals: 0.35 + 0.35 * Math.sin(beat * 0.8), drums: 0.15 + 0.85 * kick, bass: 0.1 + 0.8 * bass, melody: 0.4 + 0.3 * Math.sin(beat * 1.7) },
      bands: Array.from({ length: 40 }, (_, i) => Math.min(0.15 + (i < 12 ? 0.8 * kick : i < 26 ? 0.55 * bass : 0.5 * hat) + 0.15 * Math.random(), 1)), wave: Array.from({ length: 128 }, (_, i) => (0.15 + 0.6 * kick) * Math.sin(i * 0.3 + beat * 9) + 0.2 * (Math.random() - 0.5)) } });
    window.next(window.at);
  };
  step(); for (let i = 0; i < picture; i++) dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
  const name = picture ? document.getElementById("hint").textContent.split(": ").pop() : "Bars", frames = seconds * 72;
  for (let f = 0; f < frames; f++) {
    step(); x.drawImage(art, 0, 0, 80, 45); const d = x.getImageData(0, 0, 80, 45).data, R = new Float64Array(n), G = new Float64Array(n), B = new Float64Array(n);
    for (let p = 0; p < 3600; p++) { const k = Math.floor(p / 400) * 16 + Math.floor((p % 80) / 5); R[k] += LIN[d[p * 4]] / 25; G[k] += LIN[d[p * 4 + 1]] / 25; B[k] += LIN[d[p * 4 + 2]] / 25; }
    for (let k = 0; k < n; k++) { light[k].push(0.2126 * R[k] + 0.7152 * G[k] + 0.0722 * B[k]); red[k].push(R[k] / (R[k] + G[k] + B[k] + 1e-6) >= 0.8 ? Math.max(R[k] - G[k] - B[k], 0) : 0); }
  }
  const worst = (all, swing, dark) => {
    const turns = all.map((v) => { let lo = v[0], hi = lo, way = 0; const out = []; v.forEach((y, f) => { lo = Math.min(lo, y); hi = Math.max(hi, y); if (way <= 0 && y - lo >= swing && lo < dark) { out.push(f); way = 1; hi = lo = y; } else if (way >= 0 && hi - y >= swing && y < dark) { out.push(f); way = -1; lo = hi = y; } }); return out; });
    let cell = 0, patch = 0;
    for (let f = 0; f <= frames - 72; f += 6) { const c = turns.map((q) => q.filter((g) => g >= f && g < f + 72).length / 2); cell = Math.max(cell, ...c); for (let y = 0; y < 7; y++) for (let x = 0; x < 12; x++) { let m = 0; for (let j = 0; j < 3; j++) for (let i = 0; i < 5; i++) m += c[(y + j) * 16 + x + i] > 3; patch = Math.max(patch, m); } }
    return { cell, patch };
  };
  const mean = light.map((v) => v.reduce((a, b) => a + b, 0) / frames).reduce((a, b) => a + b, 0) / n;
  return JSON.stringify({ name, light: worst(light, 0.1, 0.8), red: worst(red, 0.0625, 9), mean });
}

async function open() {
  const page = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json(), ws = new WebSocket(page.webSocketDebuggerUrl), wait = new Map(), errors = []; let id = 0;
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { wait.get(m.id)(m.result); wait.delete(m.id); } else if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description); else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((a) => a.value).join(" ")); };
  const cmd = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  await cmd("Runtime.enable"); await cmd("Page.enable"); await cmd("Emulation.setDeviceMetricsOverride", { width: 960, height: 540, deviceScaleFactor: 1, mobile: false }); await cmd("Page.addScriptToEvaluateOnNewDocument", { source: `(${clock})()` });
  const run = async (x) => { const r = await cmd("Runtime.evaluate", { expression: x, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value; };
  return { cmd, errors, run, load: async () => { await cmd("Page.navigate", { url: `http://127.0.0.1:${web.address().port}/show` }); for (let i = 0; i < 100; i++) { await new Promise((r) => setTimeout(r, 100)); if (await run("location.pathname === '/show' && !!window.next && !!window.tell").catch(() => false)) return; } throw new Error("the page did not start: " + errors.join("\n")); } };
}
let bad = 0;
try {
  const first = await open(); await first.load(); await first.run(`dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }))`);
  const count = +(await first.run(`document.getElementById("hint").textContent`)).match(/of (\d+)/)[1], todo = process.argv[2] ? process.argv[2].split(",").map(Number) : [...Array(count).keys()];
  const work = async (page) => {
    for (let i; (i = todo.shift()) !== undefined; ) {
      await page.load(); const r = JSON.parse(await page.run(`(${measure})(${i}, 7)`)), fail = Math.max(r.light.patch, r.red.patch) >= 4 || page.errors.length; bad += !!fail;
      console.log(fail ? "FAIL" : "ok  ", String(i).padStart(2), r.name.padEnd(14), `most flashes a second in a cell: ${r.light.cell} light, ${r.red.cell} red; cells over 3 in the worst patch (4 fails): ${r.light.patch}, ${r.red.patch}; brightness ${r.mean.toFixed(3)}`, page.errors.splice(0).join(" "));
      if (shots) writeFileSync(path.join(shots, `v_${String(i).padStart(2, "0")}.png`), Buffer.from((await page.cmd("Page.captureScreenshot", { format: "png" })).data, "base64"));
    }
  };
  await Promise.all([first, await open(), await open(), await open()].map(work)); // four at a time
} finally { chrome.kill(); web.close(); await new Promise((r) => { chrome.on("close", r); setTimeout(r, 3000); }); rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); }
process.exit(bad ? 1 : 0);
