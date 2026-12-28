// The party screen: a rangoli drawn by the music. Every part of the song owns one ring, in the same colour as on the decks.
// It swells and turns but never flashes, so it is safe to look at all night.
const css = getComputedStyle(document.documentElement), C = Object.fromEntries(["vocals", "drums", "bass", "melody", "ink"].map((n) => [n, css.getPropertyValue("--" + n).trim()]));
const $ = (id) => document.getElementById(id), art = $("art"), g = art.getContext("2d"), TAU = Math.PI * 2;
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const now = { vocals: 0, drums: 0, bass: 0, melody: 0 }, past = { vocals: [], melody: [] };
let last = null, seen = 0, turn = 0, shown = "";

new BroadcastChannel("automix-show").onmessage = (e) => { last = e.data; seen = performance.now(); };

const petal = (r0, r1, w) => { // from the centre outwards along -y
  g.beginPath(); g.moveTo(0, -r0);
  g.bezierCurveTo(-w, -(r0 + (r1 - r0) * 0.35), -w * 0.75, -(r0 + (r1 - r0) * 0.8), 0, -r1);
  g.bezierCurveTo(w * 0.75, -(r0 + (r1 - r0) * 0.8), w, -(r0 + (r1 - r0) * 0.35), 0, -r0);
};
const around = (n, off, draw) => { for (let i = 0; i < n; i++) { g.save(); g.rotate(((i + off) / n) * TAU); draw(i); g.restore(); } };

function frame() {
  requestAnimationFrame(frame);
  const k = devicePixelRatio, W = innerWidth, H = innerHeight;
  if (art.width !== W * k || art.height !== H * k) { art.width = W * k; art.height = H * k; }
  const on = last && performance.now() - seen < 1500, beat = on && last.beat !== null ? last.beat : 0;
  for (const p in now) { const to = on ? Math.min(last.levels[p] * 1.3, 1) : 0; now[p] += (to - now[p]) * (to > now[p] ? 0.3 : 0.07); }
  for (const p in past) { past[p].unshift(now[p]); past[p].length = Math.min(past[p].length, 260); }
  if (!still) turn += 0.0008 + now.drums * 0.0012;

  g.setTransform(k, 0, 0, k, 0, 0);
  g.fillStyle = "#2a0f26"; g.fillRect(0, 0, W, H);
  const R = Math.min(W * 0.5, H * 0.5) * 0.92, cy = H * 0.46;
  g.translate(W / 2, cy);

  // the singer: a scalloped edge that carries the last seconds of the voice around the pattern
  g.save(); g.rotate(-turn * 0.6);
  const v = past.vocals;
  around(32, 0, (i) => { const a = v[Math.min(Math.abs(i - 16) * 8, v.length - 1)] || 0; g.fillStyle = C.vocals; petal(R * 0.7, R * (0.8 + 0.2 * a), R * (0.05 + 0.045 * a)); g.fill(); });
  g.restore();

  // the melody: two rings of dots
  g.save(); g.rotate(turn);
  const m = past.melody;
  around(48, 0, (i) => { const a = m[Math.min((i % 24) * 6, m.length - 1)] || 0; g.fillStyle = C.melody; g.beginPath(); g.arc(0, -R * 0.665, R * (0.008 + 0.02 * a), 0, TAU); g.fill(); });
  g.restore();

  // the drums: marigold petals that open on the hit
  g.save(); g.rotate(turn * 1.4);
  const d = now.drums;
  around(16, 0.5, () => { g.fillStyle = "#8a4f12"; petal(R * 0.3, R * (0.5 + 0.1 * d), R * 0.085); g.fill(); });
  around(16, 0, () => { g.fillStyle = C.drums; petal(R * 0.26, R * (0.46 + 0.16 * d), R * (0.06 + 0.02 * d)); g.fill(); g.fillStyle = C.ink; g.beginPath(); g.arc(0, -R * (0.4 + 0.13 * d), R * 0.008, 0, TAU); g.fill(); });
  g.restore();

  // the bass: the heart
  g.save(); g.rotate(-turn * 0.8);
  const b = now.bass;
  g.fillStyle = "#1c0a1a"; g.beginPath(); g.arc(0, 0, R * 0.29, 0, TAU); g.fill();
  around(8, 0, () => { g.fillStyle = C.bass; petal(R * 0.02, R * (0.17 + 0.11 * b), R * 0.055); g.fill(); });
  g.restore();
  around(4, 0, (i) => { g.fillStyle = i === ((Math.floor(beat) % 4) + 4) % 4 && on ? C.ink : "#6d5a68"; g.beginPath(); g.arc(0, -R * 0.055, R * 0.014, 0, TAU); g.fill(); }); // the four beats of the bar

  const title = on ? last.title : "", next = on && last.next && last.left !== null && last.left < 30 ? `Next: ${last.next}` : "";
  if (shown !== title + next) { shown = title + next; $("title").textContent = title; $("next").textContent = next; }
}
frame();
const full = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});
addEventListener("keydown", (e) => { if (e.key.toLowerCase() === "f") full(); });
addEventListener("dblclick", full);
document.addEventListener("fullscreenchange", () => { $("hint").hidden = !!document.fullscreenElement; });
setTimeout(() => ($("hint").hidden = true), 12000);
