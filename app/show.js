// The party screen: the visuals of the media players, demos and screensavers of around 2001 and a long night in Vegas, all
// drawn by the music. Sharp and steady, as the owner asked: no blur, glow, ghosts or trails, and nothing sways, bends or
// ripples. Things may fly, turn, fall and change colour. None may flash more than three times a second (WCAG 2.3.1): run
// node app/test_show.mjs after changing one.
const $ = (id) => document.getElementById(id), art = $("art"), g = art.getContext("2d"), TAU = Math.PI * 2;
const css = getComputedStyle(art), C = Object.fromEntries(["vocals", "drums", "bass", "melody", "ink", "led0", "led1", "led2"].map((n) => [n, css.getPropertyValue("--" + n).trim()]));
const PARTS = ["vocals", "drums", "bass", "melody"], still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const now = { vocals: 0, drums: 0, bass: 0, melody: 0 };
let last = null, seen = 0, turn = 0, shown = "", song = "", coming = "", asking = "", tipTimer, bands = Array(40).fill(0), wave = Array(128).fill(0);

new BroadcastChannel("automix-show").onmessage = (e) => { last = e.data; seen = performance.now(); };

const caps = Array(40).fill(0);
function bars(W, H) {
  g.fillStyle = "#000"; g.fillRect(0, 0, W, H);
  if (asking) W -= H * 0.37; // room for the QR code
  const top = H * 0.3, floor = H * 0.96, n = bands.length, step = (W * 0.94) / n, row = (floor - top) / 36, left = W * 0.03;
  const led = g.createLinearGradient(0, floor, 0, top); led.addColorStop(0.25, C.led0); led.addColorStop(0.6, C.led1); led.addColorStop(1, C.led2);
  bands.forEach((v, i) => {
    const lit = Math.round(v * 36), x = left + i * step; caps[i] = Math.max(caps[i] - 0.12, lit);
    g.fillStyle = "#0d160e"; g.fillRect(x, top, step * 0.82, (36 - lit) * row); g.fillStyle = led; g.fillRect(x, floor - lit * row, step * 0.82, lit * row);
  });
  g.fillStyle = "#000"; for (let k = 0; k < 36; k++) g.fillRect(left, floor - (k + 0.28) * row, W * 0.94, row * 0.28); // the gaps between the lamps
  g.fillStyle = C.ink; caps.forEach((c, i) => { if (c >= 1) g.fillRect(left + i * step, floor - (c + 1) * row, step * 0.82, row * 0.4); });
  g.strokeStyle = C.melody; g.lineWidth = Math.max(H / 300, 2); g.lineJoin = "round"; g.beginPath(); // the sound wave above them
  wave.forEach((v, i) => g[i ? "lineTo" : "moveTo"](left + (i / 127) * W * 0.94, H * 0.16 + Math.tanh(v * 2.5) * H * 0.12)); g.stroke();
}

const shapes = PARTS.map((p, q) => ({ p, trail: [], pts: Array.from({ length: 4 }, (_, i) => ({ x: ((i * 37 + q * 23) % 100) / 100, y: ((i * 61 + q * 41) % 100) / 100, vx: (i % 2 ? 1 : -1) * (0.0016 + 0.0005 * ((i + q) % 3)), vy: (q % 2 ? 1 : -1) * (0.0021 - 0.0004 * ((i + 2 * q) % 3)) })) }));
function lines(W, H) {
  g.fillStyle = "#000"; g.fillRect(0, 0, W, H); g.lineJoin = "round";
  for (const s of shapes) {
    const v = now[s.p];
    for (const c of s.pts) for (const [k, d] of [["x", "vx"], ["y", "vy"]]) { c[k] += c[d] * (0.5 + 2 * v); if (c[k] < 0 || c[k] > 1) { c[d] *= -1; c[k] = Math.min(Math.max(c[k], 0), 1); } }
    s.wait = ((s.wait || 0) + 1) % 5; if (!s.wait) { s.trail.unshift(s.pts.map((c) => [c.x, c.y])); s.trail.length = Math.min(s.trail.length, 9); }
    g.strokeStyle = C[s.p]; g.lineWidth = (H / 540) * (1 + 3 * v);
    [s.pts.map((c) => [c.x, c.y]), ...s.trail].forEach((q, i) => { g.globalAlpha = (0.35 + 0.65 * v) * (1 - i / 10); g.beginPath(); q.forEach(([x, y], k) => g[k ? "lineTo" : "moveTo"](x * W, y * H)); g.closePath(); g.stroke(); });
  }
  g.globalAlpha = 1;
}

const star = (z) => ({ x: Math.random() * 2 - 1, y: Math.random() * 2 - 1, z });
const sky = Array.from({ length: 600 }, (_, i) => ({ ...star(0.05 + 0.95 * Math.random()), c: PARTS[i % 8] || "ink" })); // half the stars belong to a part of the song
function stars(W, H) {
  g.fillStyle = "#000"; g.fillRect(0, 0, W, H); g.save(); g.translate(W / 2, H / 2); g.rotate(turn * 0.8); g.lineCap = "butt";
  const R = Math.hypot(W, H) / 2, speed = 0.002 + 0.007 * now.drums + 0.006 * now.bass, trail = speed * 5;
  for (const s of sky) {
    s.z -= speed;
    if (s.z < 0.03 || Math.hypot(s.x, s.y) * 0.3 > s.z) Object.assign(s, star(1)); // flew past: a new one far away
    const near = 1 - s.z, v = s.c === "ink" ? 0.5 : now[s.c], at = (z) => [(s.x / z) * R * 0.3, (s.y / z) * R * 0.3]; // a coloured star shines with its part
    g.globalAlpha = Math.min(0.25 + near, 1) * (0.45 + 0.55 * v); g.strokeStyle = C[s.c]; g.lineWidth = (H / 1080) * (3 + 11 * near * near * (0.5 + v));
    g.beginPath(); g.moveTo(...at(s.z + trail)); g.lineTo(...at(s.z)); g.stroke();
  }
  g.restore(); g.globalAlpha = 1;
}

const made = {};
/** A canvas of its own for one picture, and what `prepare` works out once for its size. */
function small(name, w, h, prepare = () => ({})) {
  if (made[name]?.w !== w) { const c = document.createElement("canvas"); c.width = w; c.height = h; const x = c.getContext("2d"); x.fillRect(0, 0, w, h); made[name] = { c, x, w, h, ...prepare(w, h) }; }
  return made[name];
}

// ---------- pictures drawn with lines and shapes ----------

const glass = Array.from({ length: 34 }, (_, i) => ({ x: Math.random(), y: Math.random(), vx: (Math.random() - 0.5) * 0.004, vy: (Math.random() - 0.5) * 0.004, a: Math.random() * TAU, n: 3 + (i % 4), r: 0.06 + 0.11 * Math.random(), h: Math.random() * 360, p: PARTS[i % 4] }));
/** Bits of coloured glass drift in one slice; mirrors make the rest. */
function kaleidoscope(W, H) {
  const s = small("kaleidoscope", 1400, 1400), { x } = s, S = s.w, R = Math.hypot(W, H) / 2, n = 12, half = Math.PI / n;
  x.globalAlpha = 1; x.fillStyle = `hsl(${(flow * 9) % 360} 80% 12%)`; x.fillRect(0, 0, S, S); x.globalAlpha = 0.82;
  for (const b of glass) {
    b.x = (b.x + b.vx * (0.5 + 2 * now[b.p]) + 1) % 1; b.y = (b.y + b.vy * (0.5 + 2 * now[b.p]) + 1) % 1; b.a += 0.004 + 0.02 * now[b.p];
    const r = S * b.r * (0.75 + 0.7 * now[b.p]); x.beginPath(); for (let i = 0; i < b.n; i++) x[i ? "lineTo" : "moveTo"](b.x * S + Math.cos(b.a + (i / b.n) * TAU) * r, b.y * S + Math.sin(b.a + (i / b.n) * TAU) * r); x.closePath();
    x.fillStyle = `hsl(${(b.h + flow * 14) % 360} 95% 55%)`; x.fill(); x.lineWidth = 6; x.strokeStyle = `hsl(${(b.h + flow * 14 + 30) % 360} 100% 78%)`; x.stroke();
  }
  g.save(); g.translate(W / 2, H / 2); g.rotate(flow * 0.06);
  for (let i = 0; i < n; i++) { g.save(); g.rotate(i * 2 * half); for (const m of [1, -1]) { g.save(); g.scale(1, m); g.beginPath(); g.moveTo(0, 0); g.lineTo(R * 1.05, -R * 0.002); g.lineTo(R * 1.05, R * 1.06 * Math.tan(half)); g.closePath(); g.clip(); g.drawImage(s.c, -R * 0.1, -R * 0.45, R * 1.3, R * 1.3); g.restore(); } g.restore(); }
  g.restore();
}

const hills = [], ROUGH = Array.from({ length: 40 }, (_, i) => 0.7 + 0.6 * Math.abs(Math.sin(i * 2.7))); let ridge = 0;
/** The spectrum as a mountain range you fly through: the treble is the valley, the bass the peaks on both sides. */
function mountains(W, H) {
  ridge += 0.07 + 0.08 * now.drums; if (ridge >= 1 || !hills.length) { ridge %= 1; hills.push(bands.map((v, i) => v ** 1.5 * ROUGH[i])); if (hills.length > 26) hills.shift(); }
  const sky = g.createLinearGradient(0, 0, 0, H * 0.45), hue = (flow * 8 + 270) % 360; sky.addColorStop(0, "#05000f"); sky.addColorStop(1, `hsl(${hue} 90% ${22 + 12 * now.melody}%)`);
  g.fillStyle = "#000"; g.fillRect(0, 0, W, H); g.fillStyle = sky; g.fillRect(0, 0, W, H * 0.45); g.lineJoin = "round";
  const sun = g.createLinearGradient(0, H * 0.08, 0, H * 0.42); sun.addColorStop(0, "#ffe14d"); sun.addColorStop(1, "#ff2e88");
  g.fillStyle = sun; g.beginPath(); g.arc(W / 2, H * 0.27, H * (0.15 + 0.02 * now.bass), 0, TAU); g.fill();
  hills.forEach((row, k) => {
    const z = 0.75 + (hills.length - k - 1 + ridge) * 0.19, wide = (W * 1.1) / z, n = Math.min(Math.ceil((39 * W * 0.6) / wide), 39), foot = z < 0.95 ? H : H * 0.38 + (H * 0.42) / (z - 0.19); // only what is on the screen, down to the next ridge
    const line = () => { g.beginPath(); for (let i = 39 - n; i <= 39 + n; i++) g.lineTo(W / 2 + ((i - 39) / 39) * wide, H * 0.36 + (H * 0.42) / z - (row[39 - Math.abs(i - 39)] * H * 0.5) / z); };
    line(); g.lineTo(W / 2 + (n / 39) * wide, foot); g.lineTo(W / 2 - (n / 39) * wide, foot); g.closePath(); g.fillStyle = `hsl(${hue} 70% ${Math.min(2 + 1.4 * z, 9)}%)`; g.fill();
    line(); g.lineWidth = Math.max((H / 260) / z, 1.2); g.strokeStyle = `hsl(${(hue + 260 + z * 22) % 360} 100% 60%)`; g.stroke();
  });
}

const N = 1560, ball = Array.from({ length: N }, (_, i) => { const y = 1 - (2 * (i + 0.5)) / N, r = Math.sqrt(1 - y * y), a = i * 2.39996; return [Math.cos(a) * r, y, Math.sin(a) * r]; });
const ring = Array.from({ length: N }, (_, i) => { const a = (i / N) * TAU * 3, b = (i / N) * TAU * 37; return [(0.85 + 0.32 * Math.cos(b)) * Math.cos(a), 0.32 * Math.sin(b), (0.85 + 0.32 * Math.cos(b)) * Math.sin(a)]; });
const knot = Array.from({ length: N }, (_, i) => { const a = (i / N) * TAU, r = 0.62 + 0.28 * Math.cos(3 * a), b = i * 2.4; return [r * Math.cos(2 * a) + 0.09 * Math.cos(b), 0.5 * Math.sin(3 * a) + 0.09 * Math.sin(b), r * Math.sin(2 * a)]; });
/** A cloud of dots that spins, grows with the bass and turns from a ball into a ring into a knot. */
function atom(W, H) {
  g.fillStyle = "#000"; g.fillRect(0, 0, W, H);
  const T = [ball, ring, knot], f = (flow * 0.09) % 3, k = Math.floor(f), m = Math.min(Math.max((f - k) * 4 - 3, 0), 1), e = m * m * (3 - 2 * m), A = T[k], B = T[(k + 1) % 3];
  const [ca, sa, cb, sb] = [Math.cos(flow * 0.4), Math.sin(flow * 0.4), Math.cos(flow * 0.23), Math.sin(flow * 0.23)], R = H * (0.38 + 0.07 * now.bass);
  for (let q = 0; q < 26; q++) {
    g.fillStyle = `hsl(${(flow * 18 + q * 14) % 360} 100% 62%)`;
    for (let i = q; i < N; i += 26) {
      const [x, y, z] = A[i].map((v, j) => v + (B[i][j] - v) * e);
      const x1 = x * ca - z * sa, z1 = x * sa + z * ca, y1 = y * cb - z1 * sb, z2 = y * sb + z1 * cb, d = 2.6 / (2.6 + z2), r = (H / 1080) * (5 + 1.5 * now.drums) * d * d;
      g.globalAlpha = Math.min(Math.max(0.65 - z2 * 0.45, 0.12), 1); g.fillRect(W / 2 + x1 * R * d - r, H / 2 + y1 * R * d - r, r * 2, r * 2);
    }
  }
  g.globalAlpha = 1;
}

let pipes = null;
const WAYS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]], pickOne = (a) => a[Math.floor(Math.random() * a.length)];
/** Pipes grow through a box, faster when the drums play. When it is full they go one by one, and it starts again. */
function plumbing(W, H) {
  const size = [13, 8, 9], key = (p) => p.join();
  if (!pipes || (pipes.full && !pipes.bits.length)) pipes = { bits: [], used: new Set(), head: null, way: null, colour: 0, n: 0, due: 0, full: false };
  const P = pipes, free = (p) => p.every((v, i) => v >= 0 && v < size[i]) && !P.used.has(key(p)), next = (w) => P.head.map((v, i) => v + w[i]);
  if (P.bits.length >= 430) P.full = true; if (P.full) P.bits.splice(0, 5); else P.due += 0.35 + 1.1 * now.drums;
  for (; P.due >= 1; P.due--) {
    let ways = P.head ? WAYS.filter((w) => free(next(w))) : [];
    if (!ways.length || P.n > 60) { do P.head = size.map((v) => Math.floor(Math.random() * v)); while (P.used.has(key(P.head))); P.used.add(key(P.head)); P.colour = (P.colour + 67 + Math.random() * 60) % 360; P.n = 0; P.way = null; ways = WAYS.filter((w) => free(next(w))); if (!ways.length) continue; }
    if (!ways.includes(P.way) || Math.random() < 0.3) P.way = pickOne(ways);
    const to = next(P.way); P.bits.push({ a: P.head, b: to, h: P.colour }); P.used.add(key(to)); P.head = to; P.n++;
  }
  const c = Math.cos(flow * 0.12), s = Math.sin(flow * 0.12), see = (p) => { const x = p[0] - 6, y = p[1] - 3.5, z = p[2] - 4, z1 = x * s + z * c + 13; return [W / 2 + ((x * c - z * s) / z1) * H * 1.15, H / 2 + (y / z1) * H * 1.15, z1]; };
  g.fillStyle = "#000"; g.fillRect(0, 0, W, H); g.lineCap = "round";
  for (const { a, b, h } of P.bits.map((q) => ({ a: see(q.a), b: see(q.b), h: q.h })).sort((p, q) => q.a[2] + q.b[2] - p.a[2] - p.b[2])) {
    const z = (a[2] + b[2]) / 2, w = (H * 0.4) / z, l = Math.min(Math.max(1.5 - z / 18, 0.3), 1);
    for (const [wide, light, off] of [[1, 22, 0], [0.72, 42, 0.06], [0.4, 58, 0.13], [0.13, 88, 0.2]]) { g.strokeStyle = `hsl(${h} 85% ${light * l}%)`; g.lineWidth = w * wide; g.beginPath(); g.moveTo(a[0] - w * off, a[1] - w * off); g.lineTo(b[0] - w * off, b[1] - w * off); g.stroke(); }
  }
  g.globalAlpha = 1;
}

/** Green letters rain down, and they spell the song that plays. Loud parts of the spectrum rain faster. */
function rain(W, H) {
  const s = small("rain", Math.round((W / H) * 1080), 1080, (w) => ({ at: Array.from({ length: Math.floor(w / 30) }, () => Math.random() * -36) })), { x } = s, text = (song || "automix").toUpperCase().replace(/\s+/g, "·") + "·";
  if ((rainWait = (rainWait + 1) % 2)) {
    x.fillStyle = "#0000000f"; x.fillRect(0, 0, s.w, s.h); x.globalCompositeOperation = "difference"; x.fillStyle = "#010101"; x.fillRect(0, 0, s.w, s.h); x.globalCompositeOperation = "source-over";
    x.font = "bold 34px 'DejaVu Sans Mono', monospace"; x.textAlign = "center";
    s.at.forEach((y, i) => {
      const v = bands[Math.floor((i / s.at.length) * 40)], to = y + 0.16 + 0.75 * v, row = Math.floor(to);
      if (row > Math.floor(y) && row >= 0) { const put = (r, c) => { x.fillStyle = "#000"; x.fillRect(i * 30, r * 32, 30, 32); x.fillStyle = c; x.fillText(text[(r + i * 5) % text.length], i * 30 + 15, r * 32 + 28); }; if (row) put(row - 1, `hsl(${128 + 20 * v} 100% ${38 + 20 * v}%)`); put(row, "#d8ffe0"); }
      s.at[i] = to > 35 ? Math.random() * -14 : to;
    });
  }
  g.drawImage(s.c, 0, 0, W, H);
}
let rainWait = 0, flow = 0; // flow: a clock that runs faster when the music is loud

const SYMBOLS = [
  (r) => { g.font = `italic 900 ${r * 2.1}px "DejaVu Sans Condensed", Tahoma, sans-serif`; g.fillStyle = "#e3122b"; g.strokeStyle = "#ffd23e"; g.lineWidth = r * 0.16; g.strokeText("7", 0, r * 0.08); g.fillText("7", 0, r * 0.08); },
  (r) => { for (const y of [-0.62, 0, 0.62]) { g.fillStyle = "#14142b"; g.beginPath(); g.roundRect(-r, r * (y - 0.27), r * 2, r * 0.54, r * 0.1); g.fill(); g.fillStyle = "#ffe9a8"; g.font = `900 ${r * 0.46}px Tahoma, "DejaVu Sans Condensed", sans-serif`; g.fillText("BAR", 0, r * (y + 0.03)); } },
  (r) => { g.strokeStyle = "#2c8c36"; g.lineWidth = r * 0.12; g.beginPath(); g.moveTo(-r * 0.45, r * 0.3); g.quadraticCurveTo(-r * 0.2, -r * 0.5, r * 0.4, -r * 0.9); g.quadraticCurveTo(r * 0.5, -r * 0.2, r * 0.45, r * 0.35); g.stroke(); for (const [x, y] of [[-0.45, 0.45], [0.45, 0.52]]) { g.fillStyle = "#d3122f"; g.beginPath(); g.arc(x * r, y * r, r * 0.43, 0, TAU); g.fill(); g.fillStyle = "#ffb3bd"; g.beginPath(); g.arc((x - 0.13) * r, (y - 0.15) * r, r * 0.1, 0, TAU); g.fill(); } },
  (r) => { g.fillStyle = "#f0a80f"; g.beginPath(); g.moveTo(-r * 0.9, r * 0.6); g.quadraticCurveTo(-r * 0.55, r * 0.3, -r * 0.55, -r * 0.2); g.arc(0, -r * 0.2, r * 0.55, Math.PI, 0); g.quadraticCurveTo(r * 0.55, r * 0.3, r * 0.9, r * 0.6); g.closePath(); g.fill(); g.fillStyle = "#8a5200"; g.beginPath(); g.arc(0, r * 0.7, r * 0.2, 0, TAU); g.fill(); },
  (r) => { g.fillStyle = "#f7d417"; g.beginPath(); g.ellipse(0, 0, r, r * 0.68, -0.4, 0, TAU); g.fill(); g.fillStyle = "#fff6b0"; g.beginPath(); g.ellipse(-r * 0.3, -r * 0.2, r * 0.3, r * 0.13, -0.5, 0, TAU); g.fill(); },
  (r) => { const top = [[-0.95, -0.2], [-0.5, -0.75], [0.5, -0.75], [0.95, -0.2]]; g.fillStyle = "#19a7e0"; g.beginPath(); for (const [x, y] of [...top, [0, 0.9]]) g.lineTo(x * r, y * r); g.closePath(); g.fill(); g.fillStyle = "#a5ecff"; g.beginPath(); for (const [x, y] of [[-0.35, -0.2], [0, -0.75], [0.35, -0.2], [0, 0.9]]) g.lineTo(x * r, y * r); g.closePath(); g.fill(); },
];
const luck = (n, reel) => Math.floor(Math.abs(Math.sin(n * 12.9 + (n % 3 === 1 ? 0 : reel * 78.2) + 4) * 43758.5)) % SYMBOLS.length; // every third go is a jackpot
/** A slot machine that plays by itself all night, faster when it is loud. A jackpot rains coins. */
function slots(W, H) {
  const go = flow / 15, n = Math.floor(go), f = go - n, won = n % 3 === 1 && f > 0.62, S = H * 0.27, gap = S * 0.1, x0 = W / 2 - S * 1.5 - gap, y0 = H * 0.27, tall = S * 1.9;
  const glow = g.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, W * 0.6); glow.addColorStop(0, `hsl(${(flow * 6 + 330) % 360} 85% ${26 + 10 * now.bass}%)`); glow.addColorStop(1, "#12000f"); g.fillStyle = glow; g.fillRect(0, 0, W, H);
  g.textAlign = "center"; g.textBaseline = "middle"; g.lineJoin = "round";
  const m = S * 0.32; g.fillStyle = "#b3132b"; g.beginPath(); g.roundRect(x0 - m, y0 - m * 2.1, S * 3 + gap * 2 + m * 2, tall + m * 3.1, S * 0.2); g.fill(); g.lineWidth = S * 0.05; g.strokeStyle = "#ffcf4a"; g.stroke();
  g.font = `italic 900 ${S * 0.36}px "DejaVu Sans Condensed", Tahoma, sans-serif`; g.fillStyle = won ? "#fff3a0" : "#ffcf4a"; g.fillText(won ? "J A C K P O T" : "A U T O M I X", W / 2, y0 - m * 1.15);
  for (let i = 0; i < 3; i++) {
    const x = x0 + i * (S + gap), q = Math.min(f / (0.3 + 0.13 * i), 1), far = 5 + 2 * i, at = far * (1 - q) ** 1.8, face = (j) => SYMBOLS[j <= 0 ? luck(n + j * 7, i + (j ? 1.3 : 0)) : j >= far ? luck(n - 1 - (j - far) * 7, i + (j > far ? 1.3 : 0)) : luck(j * 5 + n * 2, i + 0.7)];
    g.save(); g.beginPath(); g.roundRect(x, y0, S, tall, S * 0.06); g.clip(); g.fillStyle = "#b9ab8b"; g.fillRect(x, y0, S, tall);
    for (let j = Math.floor(at) - 1; j <= at + 2; j++) { g.save(); g.translate(x + S / 2, y0 + tall / 2 + (at - j) * S); face(j)(S * (won && !j ? 0.33 + 0.03 * Math.sin(flow * 2) : 0.33)); g.restore(); }
    const drum = g.createLinearGradient(0, y0, 0, y0 + tall); for (const [k, a] of [[0, 0.85], [0.28, 0], [0.72, 0], [1, 0.85]]) drum.addColorStop(k, `rgb(20 0 15 / ${a})`); g.fillStyle = drum; g.fillRect(x, y0, S, tall); g.restore();
  }
  const bulbs = 40, w = S * 3 + gap * 2 + m * 1.35, h = tall + m * 2.45, l = x0 - m * 0.68, t = y0 - m * 1.78;
  for (let i = 0; i < bulbs; i++) { let d = (i / bulbs) * 2 * (w + h); const [x, y] = d < w ? [l + d, t] : (d -= w) < h ? [l + w, t + d] : (d -= h) < w ? [l + w - d, t + h] : [l, t + h - (d - w)]; g.fillStyle = `hsl(48 100% ${52 + 30 * Math.sin((i / 4) * TAU - flow * 1.6)}%)`; g.beginPath(); g.arc(x, y, S * 0.028, 0, TAU); g.fill(); }
  if (won) for (let i = 0; i < 70; i++) { const k = (i * 0.618) % 1, y = ((f - 0.62) / 0.38) * (1.5 + k) * H * 1.3 - k * H * 1.2, r = S * (0.07 + 0.05 * ((i * 0.37) % 1)); if (y < -r) continue; g.fillStyle = "#ffc928"; g.strokeStyle = "#a86a00"; g.lineWidth = r * 0.15; g.beginPath(); g.ellipse(((i * 0.7548) % 1) * W, y, r * (0.25 + 0.75 * Math.abs(Math.sin(flow * 1.5 + i))), r, 0, 0, TAU); g.fill(); g.stroke(); }
}

// ---------- pictures drawn by the graphics card ----------
// Plain WebGL2. Edges are one pixel wide. Loudness only changes sizes and brightness gently, never the phase of a pattern,
// because a pattern that jumps with the beat flashes.

const HEAD = `#version 300 es
precision highp float;
uniform vec2 R; uniform float t; uniform vec4 L; uniform float B[40]; out vec4 o;
#define TAU 6.28318531
mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
vec3 hue(float h) { return .5 + .5 * cos(TAU * (h + vec3(0., .33, .67))); }
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f); return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
float fbm(vec2 p) { float s = 0., a = .5; for (int i = 0; i < 4; i++) { s += a * noise(p); p = rot(.6) * p * 2.03; a *= .5; } return s; }
float under(float d) { return clamp(.5 - d / (fwidth(d) + 1e-6), 0., 1.); } // 1 where d is below 0, with an edge of one pixel
vec3 bands(float v, float h, float s) { float k = floor(v), f = v - k; return hue(h + k * s) * smoothstep(.7, 2., min(f, 1. - f) / (fwidth(v) + 1e-6)); } // flat colours with a black line between them
`;
const MAIN = "\nvoid main() { o = vec4(draw((gl_FragCoord.xy - .5 * R) / R.y), 1.); }";

// draw(p): the colour at p, which is 0,0 in the middle and 1 high. t: a clock that runs faster when it is loud.
// L: how loud vocals, drums, bass and melody are. B: the spectrum, slowed down.
const SHADERS = {
  Tunnel: `vec3 draw(vec2 p) { // stars inside stars fly towards you
    p = rot(t * .04) * p; float a = abs(mod(atan(p.y, p.x), TAU / 8.) - TAU / 16.), r = length(p) + 1e-4;
    float v = log(r * (cos(a) + 1.8 * sin(a))) * 6.5 - t * .55, n = floor(v), e = min(v - n, 1. - v + n) / (fwidth(v) + 1e-6);
    return mix(hue(n * .035 + .1) * .5 + .5, hue(n * .035) * .8, smoothstep(1.5, 2.8, e)) * (1. - under(r - .035)); }`,

  Plasma: `vec3 draw(vec2 p) { // it slides past, and only the colours change
    p = p * 2.4 + vec2(t * .08, 0.); float v = sin(p.x * 2.1) + sin(p.y * 2.7) + sin((p.x + p.y) * 1.7) + 1.6 * sin(length(p + vec2(.5, .8)) * 3.8);
    p += .35 * vec2(sin(v + p.y * 2.), cos(v + p.x * 2.)); return bands((v + sin(p.x * 3.) * cos(p.y * 3.)) * 1.7, t * .05, .09); }`,

  Wormhole: `vec3 draw(vec2 p) { // down a chequered pipe
    float r = length(p) + .001, z = .35 / r, w = z * 2.5 + t * .4; vec3 c = hue(floor(w) * .06);
    return mix(c * .18, c, under(-sin(atan(p.y, p.x) * 6. + z * 2. + t * .1) * sin(w * TAU * .5))) * min(r * 3., 1.); }`,

  "Lava lamp": `vec3 draw(vec2 p) {
    float v = 0., most = 0.; vec3 c = vec3(0.);
    for (int i = 0; i < 11; i++) { float f = float(i), r = .135 + .035 * L[i % 4]; vec2 b = vec2(.85 * sin(t * .13 * (1. + .2 * mod(f * 7., 5.)) + f * 1.7), .5 * cos(t * .15 * (.7 + .16 * mod(f * 3., 7.)) + f * 3.4)); float w = r * r / (dot(p - b, p - b) + .003); v += w; if (w > most) { most = w; c = hue(f * .09 + t * .03); } }
    vec3 back = mix(vec3(.16, .02, .2), vec3(.02, .01, .08), p.y + .5);
    vec3 blob = mix(c * .3, mix(c * .72, c, under(1.75 - v)), under(1.14 - v)); return mix(back, mix(blob, vec3(1.), .8 * under(9. - v)), under(1. - v)); }`,

  Acid: `vec3 draw(vec2 p) { // a poster from 1968, turning
    p = rot(t * .05) * p; vec2 q = rot(1.6 * (1. - length(p))) * p * 2.; for (int i = 1; i < 6; i++) { float f = float(i); q += (.62 / f) * sin(q.yx * f * 1.6 + f * vec2(1.3, 2.1)); }
    return bands(3.2 * sin(q.x * 1.3) + 3.2 * cos(q.y * 1.4), .9 + t * .06, .17); }`,

  Maze: `vec3 draw(vec2 p) { // the screensaver of 1995
    vec2 o = vec2(t * .2, .5), d = vec2(1., p.x * 1.4), c = floor(o), s = vec2(1., d.y < 0. ? -1. : 1.), w = 1. / max(abs(d), 1e-5), side = (s * (c - o) + s * .5 + .5) * w; float far = 0., one = 0.; bool front = false;
    for (int i = 0; i < 40; i++) { front = side.x < side.y; if (front) { far = side.x; side.x += w.x; c.x += 1.; } else { far = side.y; side.y += w.y; c.y += s.y; } one = hash(mod(c, 61.) + 3.); if (c.y != 0. && one > .4) break; }
    float up = p.y * 1.4, flat_ = .5 / max(abs(up), 1e-4), px = 1.4 / R.y; vec2 at = o + d * min(far, flat_); float dark = clamp(1.15 - min(far, flat_) / 11., 0., 1.);
    if (flat_ < far) { vec2 q = at * 2., k = floor(q); float odd = mod(k.x + k.y, 2.); return dark * (up < 0. ? mix(vec3(.5, .4, .25), vec3(.36, .25, .14), odd) : mix(vec3(.62), vec3(.5), odd)); }
    vec2 b = vec2((front ? at.y : at.x) * 4., (up * far + .5) * 8.); b.x += .5 * mod(floor(b.y), 2.); vec2 k = floor(b), f = min(b - k, 1. - b + k) / vec2(4., 8.); float h = hash(mod(k, 61.) + c.yy * 7.), wide = max(front ? far * px : far * far * 2. * px, 1e-5);
    vec3 brick = h > .93 ? hue(h * 40.) * (.35 + .65 * L[int(h * 997.) % 4]) : vec3(.6, .34, .25) * (.8 + .25 * h); // a few bricks light up with the music
    return mix(vec3(.5, .42, .36), brick, clamp((f.x - .008) / wide, 0., 1.) * clamp((f.y - .008) / (far * px), 0., 1.)) * dark * (front ? .75 : 1.); }`,

  Hypno: `vec3 draw(vec2 p) {
    float r = length(p), a = atan(p.y, p.x) + t * .12, l = log(r + .06);
    float g = sin(a * 3. - 5. * l + t * .4); vec3 dark = mix(vec3(.05, .0, .12), vec3(.16, .02, .25), under(-g)), light = mix(hue(.05 + r * .5 + t * .035), hue(.2 + r * .5 + t * .035), under(-g));
    return mix(vec3(0.), mix(dark, light, under(-sin(a * 3. + 7. * l - t * .9))), under(.03 + .03 * L.z - r)); }`,

  Fractal: `vec3 draw(vec2 p) { // a Julia set, always growing into the next one
    p = rot(t * .05) * p * 2.3; vec2 c = .7885 * vec2(cos(t * .045 + 2.2), sin(t * .045 + 2.2)); float n = 0., m = 9., d = 0.;
    for (int i = 0; i < 90; i++) { p = vec2(p.x * p.x - p.y * p.y, 2. * p.x * p.y) + c; d = dot(p, p); m = min(m, abs(p.x) + .3 * d); if (d > 60.) break; n += 1.; }
    if (d <= 60.) return hue(sqrt(m) * 1.4 + t * .04);
    n += 1. - log2(.5 * log2(d)); return bands(n, .55 + t * .04, .045) * clamp(.12 + floor(n) * .06, .1, 1.); }`,

  Eyeball: `vec3 draw(vec2 p) { // it looks around, and blinks
    float open = .38 - .31 * pow(max(sin(t * .22), 0.), 60.), k = floor(t * .3), m = smoothstep(0., .1, fract(t * .3)), lid = abs(p.y) / open + p.x * p.x * 1.5;
    vec2 e = p - (mix(vec2(hash(vec2(k, 1.)), hash(vec2(k, 2.))), vec2(hash(vec2(k + 1., 1.)), hash(vec2(k + 1., 2.))), m) - .5) * vec2(.5, .14); float r = length(e), hole = .06 + .06 * L.z; vec2 u = e / (r + .001);
    float z = noise(u * 26. + 9.), y = noise(u * 60.); vec3 iris = hue(t * .03 + r * 1.6 + .12 * z) * (.45 + .75 * smoothstep(.35, .6, z) * smoothstep(hole, .16, r) + .25 * y) * (1. - .75 * under(.208 - r)); iris = mix(iris, vec3(.0), under(r - hole));
    float vein = abs(fbm(p * 4.5 + 1.6 * fbm(p * 3.)) - .47); vec3 white = mix(vec3(.93, .89, .83), vec3(.8, .06, .05), under(vein - .022 * smoothstep(.25, .42, length(p * vec2(.8, 1.))))) * (1.02 - .4 * lid * lid);
    vec3 c = mix(white, iris, under(r - .225)); c = mix(c, vec3(1.), under(length(e - vec2(-.05, .07)) - .03)); c = mix(c, vec3(1.), under(length(e - vec2(.06, -.05)) - .012));
    return mix(c, bands(lid * 2.2 - t * .16, .9 + t * .02, .07) * .75 * step(1.04, lid), under(1. - lid)); }`,

  "Disco ball": `vec3 draw(vec2 p) {
    vec2 b = p - vec2(0., .06); float d = length(b), r = .31; vec2 g = vec2((atan(b.y, b.x) / TAU + .5) * 24. + t * .22, log(d + .02) * 4.6), id = vec2(mod(floor(g.x), 24.), floor(g.y)), f = fract(g) - .5; float h = hash(id + 3.);
    vec3 c = mix(vec3(.09, .02, .16), vec3(.02, .01, .06), d) + hue(h * 1.7 + .02 * t) * smoothstep(.34, .32, length(f)) * step(.35, h) * (.4 + .6 * L[int(h * 97.) % 4]);
    c = mix(c, vec3(.6), smoothstep(.0035, .002, abs(b.x)) * step(0., b.y));
    if (d < r) { vec3 n = vec3(b / r, sqrt(1. - d * d / r / r)); vec2 k = vec2((atan(n.x, n.z) + t * .3) * 5.4, asin(n.y) * 5.6), i = floor(k), q = abs(fract(k) - .5); i.x = mod(i.x, 33.929); float s = hash(floor(i) + 11.);
      c = mix(vec3(.75, .8, .95), hue(s * 1.3 + .03 * t), .65) * (.22 + 1.3 * pow(.5 + .5 * sin(s * 40. + t * .8), 3.)) * (.45 + .7 * n.z) * step(max(q.x, q.y), .455); }
    return c; }`,

  "Vegas carpet": `vec3 draw(vec2 p) { // the hotel corridor
    p = p * 2.6 + vec2(t * .1, t * .06);
    vec2 g = vec2(1., 1.7320508), u = mod(p, g) - g * .5, w = mod(p - g * .5, g) - g * .5, f = dot(u, u) < dot(w, w) ? u : w; float d = length(f) * (1. + .17 * cos(atan(f.y, f.x) * 6.));
    float b = d * 7.5 - t * .16, k = floor(b), e = clamp((b - k) * R.y / 32., 0., 1.);
    return mix(mix(hue((k - 1.) * .21) * (.65 + .3 * sin(k * 2.4 - 2.4)), hue(k * .21) * (.65 + .3 * sin(k * 2.4)), e), vec3(.8, .4, .05), .25); }`,

  Beer: `vec3 draw(vec2 p) { // from inside the glass
    float d = .24 - p.y, foam = .12 + .04 * L.z;
    vec3 c = mix(vec3(1., .66, .1), vec3(.6, .22, .01), clamp(d * 1.15, 0., 1.));
    for (int k = 0; k < 4; k++) { float s = 5. + 5. * float(k), px = s * 1.5 / R.y; vec2 q = vec2(p.x, p.y - t * (.13 - .02 * float(k))) * s; q.y += 9. * hash(vec2(floor(q.x), float(k))); vec2 i = floor(q); float h = hash(i + 31. * float(k)); if (h < .55) continue;
      vec2 f = fract(q) - .5 - .28 * (vec2(hash(i + 5.), hash(i + 9.)) - .5); float r = .1 + .2 * (h - .5), l = length(f); c = mix(c, vec3(1., .82, .4), smoothstep(px, 0., l - r) * .3); c = mix(c, vec3(1., .93, .7), smoothstep(px, 0., abs(l - r * .92) - r * .08)); c = mix(c, vec3(1.), smoothstep(px, 0., length(f - vec2(-.35, .4) * r) - r * .2)); }
    float w = 9.; for (int k = 0; k < 2; k++) { vec2 q = p * (16. + 14. * float(k)) + vec2(t * .1, 0.), i = floor(q); for (int y = -1; y < 2; y++) for (int x = -1; x < 2; x++) { vec2 n = i + vec2(x, y); w = min(w, abs(length(q - n - vec2(hash(n), hash(n + 7.))) - .42)); } }
    vec3 bar = vec3(.05, .02, .08); for (int i = 0; i < 8; i++) { float f = float(i); bar = mix(bar, hue(f * .23) * (.35 + .6 * L[i % 4]), under(length(p - vec2(f * .27 - .95, .42 + .05 * sin(f * 9.))) - .05)); }
    c = mix(c, mix(vec3(.86, .74, .52), vec3(1., .96, .86), smoothstep(.03, .07, w)), under(d)); return mix(c, bar, under(d + foam)); }`,

  "Vegas strip": `vec3 draw(vec2 p) { // the city, and nobody there is asleep
    float px = 1.2 / R.y; vec3 c = mix(vec3(.3, .03, .32), vec3(.02, .01, .1), smoothstep(-.25, .4, p.y)); vec2 s = floor(p * 70.); float h = hash(s); c += step(.985, h) * smoothstep(.12, .06, length(fract(p * 70.) - .5)) * (.4 + .6 * L.w);
    for (int i = 0; i < 4; i++) { float f = float(i), a = .3 * (f - 1.5); vec2 q = p - vec2(f * .5 - .75, -.3); q = rot(a) * q; if (q.y > 0.) c = mix(c, hue(f * .27 + t * .02), .3 * under(abs(q.x) - .012 - q.y * .07)); }
    for (int k = 0; k < 4; k++) { float f = float(k), z = 7. - 1.3 * f, x = p.x * z + t * .05 * (1. + f) + f * 17.3, id = floor(x), u = (x - id - .5) / z, one = hash(vec2(id, f + 2.)), tall = -.12 - .07 * f + .4 * one * one, wide = .5 / z - .006;
      float in1 = smoothstep(px, 0., p.y - tall) * smoothstep(px, 0., abs(u) - wide); vec3 neon = hue(one * 5. + t * .01), b = mix(vec3(.07, .03, .13), vec3(.03, .015, .07), f / 3.);
      vec2 w = vec2(u, tall - .035 - p.y) / vec2(.018, .024), wi = floor(w), wf = abs(fract(w) - .5); float on = hash(wi + vec2(id * 7., f * 3.)); if (w.y > 0. && abs(u) < wide - .012 && on > .45) b = mix(b, mix(vec3(1., .78, .35), hue(on * 9.), step(.8, on)) * (.4 + .6 * L[int(on * 57.) % 4]), step(max(wf.x * 1.1, wf.y), .28));
      b = mix(b, neon * (.55 + .45 * L[int(one * 31.) % 4]), smoothstep(px, 0., min(abs(p.y - tall + .008) - .004, abs(abs(u) - wide + .004) - .0025))); c = mix(c, b, in1); }
    return c; }`,

  Fire: `vec3 draw(vec2 p) {
    float x = min(abs(p.x) * 2. * R.y / R.x, .999) * 38.; int i = int(x); float loud = mix(B[i], B[i + 1], fract(x)), y = p.y + .5;
    float n = .72 * fbm(vec2(p.x * 3.6, y * 2.4 - t * .55)) + .28 * noise(vec2(p.x * 13., y * 7. - t * 1.1)), v = 1.5 * n + .12 - y / (.3 + .95 * loud);
    vec3 c = mix(vec3(.07, .0, .02), vec3(.72, .04, .02), under(-v)); c = mix(c, vec3(1., .3, .02), under(.17 - v)); c = mix(c, vec3(1., .66, .05), under(.36 - v)); c = mix(c, vec3(1., .94, .55), under(.58 - v));
    vec2 q = vec2(p.x, y - t * .16) * 11.; q.y += 9. * hash(vec2(floor(q.x), 4.)); float h = hash(floor(q)); if (h > .8) c = mix(c, vec3(1., .7, .2), smoothstep(.09, .06, length(fract(q) - .5)) * step(y, .5 + .5 * h)); return c; }`,
};

/** Draws a picture by name. Null without WebGL2. */
function openEyes() {
  const canvas = document.createElement("canvas"), gl = canvas.getContext("webgl2", { alpha: false, antialias: false });
  if (!gl) return null;
  canvas.addEventListener("webglcontextlost", () => location.reload()); // the laptop slept: start afresh rather than stay black
  const build = (body) => {
    const p = gl.createProgram();
    for (const [kind, text] of [[gl.VERTEX_SHADER, "#version 300 es\nvoid main() { gl_Position = vec4(gl_VertexID == 1 ? 3. : -1., gl_VertexID == 2 ? 3. : -1., 0., 1.); }"], [gl.FRAGMENT_SHADER, HEAD + body]]) { const s = gl.createShader(kind); gl.shaderSource(s, text); gl.compileShader(s); gl.attachShader(p, s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); }
    gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return { p, at: Object.fromEntries(["R", "t", "L", "B"].map((n) => [n, gl.getUniformLocation(p, n)])) };
  };
  const made = {};
  for (const n in SHADERS) try { made[n] = build(SHADERS[n] + MAIN); } catch (e) { console.error(n, e.message); } // one this card can't draw is left out
  const see = (name, w, h, u) => {
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; gl.viewport(0, 0, w, h); }
    const { p, at } = made[name]; gl.useProgram(p); gl.uniform2f(at.R, w, h); gl.uniform1f(at.t, u.t); gl.uniform4fv(at.L, u.levels); gl.uniform1fv(at.B, u.calm);
    gl.drawArrays(gl.TRIANGLES, 0, 3); return canvas;
  };
  return { see, names: Object.keys(made) };
}

const eyes = still ? null : openEyes();
// name and how to draw it; without that, the graphics card does
const PICTURES = (still ? [["Bars", bars]] : [["Bars", bars], ["Tunnel"], ["Eyeball"], ["Slot machine", slots], ["Hypno"], ["Mountains", mountains], ["Vegas carpet"], ["Fire"], ["Acid"], ["Beer"],
  ["Kaleidoscope", kaleidoscope], ["Vegas strip"], ["Lines", lines], ["Fractal"], ["Disco ball"], ["Pipes", plumbing], ["Lava lamp"], ["Code rain", rain], ["Wormhole"], ["Atom", atom], ["Maze"], ["Starfield", stars], ["Plasma"]])
  .filter(([name, draw]) => draw || eyes?.names.includes(name));
let calm = Array(40).fill(0); // the spectrum, slowed down
let picture = 0, since = performance.now(), chosen = false;
function change(by) { picture = (picture + by) % PICTURES.length; since = performance.now(); }

function tip(small, big) { // a balloon over the clock
  $("tip").replaceChildren(small, Object.assign(document.createElement("b"), { textContent: big })); $("tip").hidden = false;
  clearTimeout(tipTimer); tipTimer = setTimeout(() => ($("tip").hidden = true), 14000);
}

let drawn = -99;
function frame(t = 0) {
  requestAnimationFrame(frame);
  if (t - drawn < 13) return; // every picture moves one step a frame: 60 to 75 a second, on a 144 Hz screen too
  drawn = t;
  const W = art.clientWidth, H = art.clientHeight, k = Math.min(devicePixelRatio, 1440 / H); // ponytail: 1440 lines at most, also on a 4K TV, so a laptop keeps up
  if (art.width !== Math.round(W * k) || art.height !== Math.round(H * k)) { art.width = Math.round(W * k); art.height = Math.round(H * k); }
  const on = last && performance.now() - seen < 1500;
  for (const p in now) { const to = on ? Math.min(last.levels[p] * 1.3, 1) : 0; now[p] += (to - now[p]) * (to > now[p] ? 0.3 : 0.07); }
  bands = bands.map((v, i) => { const to = on ? last.bands[i] : 0; return v + (to - v) * (to > v ? 0.35 : 0.07); });
  wave = wave.map((v, i) => v + ((on ? last.wave[i] : 0) - v) * 0.5);
  turn += 0.0008 + now.drums * 0.0012; flow += 0.012 + 0.02 * now.drums + 0.018 * now.bass;

  g.setTransform(k, 0, 0, k, 0, 0);
  calm = calm.map((v, i) => v + (bands[i] - v) * 0.05);
  if (performance.now() - since > 45000 && on && !chosen) change(1);
  const [name, draw] = PICTURES[picture];
  if (!$("lyrics").hidden) sing(on ? last.sung : null); // they cover the visuals
  else if (draw) draw(W, H);
  else { g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(eyes.see(name, art.width, art.height, { t: flow, levels: PARTS.map((p) => now[p]), calm }), 0, 0); }

  const title = on ? last.title : "", next = on && last.next && last.left !== null && last.left < 30 ? last.next : "";
  if (title && title !== song) { if (song) { change(1); chosen = false; } song = title; tip("Now playing", title); } // a new song brings a new picture
  if (next !== coming) { coming = next; if (next) tip("Coming up", next); }
  if (last && asking !== last.ask) { // the way in for guests, while the DJ takes requests
    asking = last.ask; $("ask").hidden = !asking;
    if (asking) { $("code").hidden = false; $("code").src = "/qr.svg?" + asking; $("where").textContent = (last.wifi ? `On the Wi-Fi “${last.wifi}”: ` : "") + asking.replace("http://", ""); }
  }
  if (shown !== title + next) { shown = title + next; $("title").textContent = title; $("next").textContent = next && `Next: ${next}`; }
}
$("code").onerror = () => ($("code").hidden = true); // no QR program: the address below it still works
frame();
const tick = () => { $("clock").textContent = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); };
tick(); setInterval(tick, 5000);
let sung = "";
/** The words instead of the visuals: the line being sung big in the middle, Hindi and Punjabi also in English letters. */
function sing(now) {
  const key = JSON.stringify(now); if (key === sung) return; sung = key;
  const row = ([words, roman], k) => {
    const p = Object.assign(document.createElement("p"), { textContent: words, className: k === 2 ? "sung" : "" });
    if (roman) p.append(Object.assign(document.createElement("small"), { textContent: roman }));
    return p;
  };
  $("lyrics").querySelector("h2").textContent = now?.title || "Lyrics";
  $("lyrics").querySelector("div").replaceChildren(...(now?.lines ? now.lines.map((x, k) => row(x?.[0] ? x : [x || k === 2 ? "♪" : ""], k)) : [row([now ? "No lyrics found for this song." : "Nothing is playing."])]));
}
function lyrics() { const open = $("lyrics").hidden; $("lyrics").hidden = !open; $("sing").textContent = open ? "Visuals" : "Lyrics"; }
$("sing").onclick = lyrics;
let mouse; // the pointer shows while it moves
addEventListener("mousemove", () => { document.body.classList.add("moved"); clearTimeout(mouse); mouse = setTimeout(() => document.body.classList.remove("moved"), 2500); });
const full = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});
addEventListener("keydown", (e) => {
  if (e.key.toLowerCase() === "f") full();
  if (e.key.toLowerCase() === "l") lyrics();
  const by = { ArrowRight: 1, ArrowLeft: PICTURES.length - 1 }[e.key]; if (by) { if (!$("lyrics").hidden) lyrics(); change(by); chosen = true; hint(`${picture + 1} of ${PICTURES.length}: ${PICTURES[picture][0]}`, 2500); }
});
addEventListener("dblclick", (e) => e.target.closest("button") || full());
let hintTimer;
function hint(text, ms) { $("hint").textContent = text; $("hint").hidden = false; clearTimeout(hintTimer); hintTimer = setTimeout(() => ($("hint").hidden = true), ms); }
document.addEventListener("fullscreenchange", () => { $("hint").hidden = true; });
hint($("hint").textContent, 12000);
