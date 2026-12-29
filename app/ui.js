// The window. engine.js (audio thread) makes the sound and reports its state ~57 times a second; everything here
// either sends it a message or draws that state, so a control always shows what you hear, whoever moved it.

import { startLessons } from "/tour.js";

const SR = 44100, HOP = 256, TILE = 4096, LANE = 34, GAP = 6;
const STEMS = ["vocals", "drums", "bass", "melody"]; // channel order of the audio
const LANES = [["vocals", "melody", "bass", "drums"], ["drums", "bass", "melody", "vocals"]]; // the drums of A and B touch
const NAMES = { vocals: "Vocals", drums: "Drums", bass: "Bass", melody: "Melody" };
const KIND = { blend: "Blend", mashup: "Mashup", build: "Build-up", echo: "Echo-out", cut: "Cut" };
const CUES = ["Lead-in", "Hook", "2nd hook", "Way out"];
const css = getComputedStyle(document.documentElement), color = (n) => css.getPropertyValue("--" + n).trim();
const C = Object.fromEntries(["bg", "panel", "raise", "line", "ink", "dim", "faint", ...STEMS].map((n) => [n, color(n)]));

const $ = (id) => document.getElementById(id);
const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
const time = (s) => `${s < 0 ? "-" : ""}${Math.floor(Math.abs(s) / 60)}:${String(Math.floor(Math.abs(s) % 60)).padStart(2, "0")}`;
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k in e ? (e[k] = v) : e.setAttribute(k, v);
  e.append(...kids);
  return e;
};
const button = (text, title, onclick, more = {}) => el("button", { type: "button", textContent: text, title, onclick, ...more });
const store = {
  get(k, or) { try { return JSON.parse(localStorage.getItem(k)) ?? or; } catch { return or; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};

let toastTimer;
function toast(text, action) {
  $("toast").replaceChildren(text, ...(action ? [button(action[0], "", action[1])] : []));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").replaceChildren(), action ? 12000 : 5000);
}
const oops = (e) => { console.error(e); toast(e.message || String(e)); };

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", body: body instanceof Blob ? body : JSON.stringify(body) });
  if (r.ok) return r;
  let why; try { why = (await r.json()).error; } catch { why = r.statusText; }
  throw new Error(why);
}

// ---------- sound ----------

const ctx = new AudioContext({ sampleRate: SR, latencyHint: "interactive" });
await ctx.audioWorklet.addModule("/engine.js");
const node = new AudioWorkletNode(ctx, "automix", { numberOfInputs: 0, numberOfOutputs: 2, outputChannelCount: [2, 2] });
const spectrum = new AnalyserNode(ctx, { fftSize: 4096, smoothingTimeConstant: 0.8 });
node.connect(ctx.destination, 0); node.connect(spectrum, 0);
const cueOut = ctx.createMediaStreamDestination(), phones = new Audio();
node.connect(cueOut, 1);
phones.srcObject = cueOut.stream;
node.onprocessorerror = () => toast("The sound engine crashed. Reload with the folder button.");

let st = null, stAt = 0; // the engine's latest state and when it came
const djOn = () => st?.auto === "set", did = new Set(); // did: what the user has tried, for the lessons
const send = (t, m = {}, move = []) => node.port.postMessage({ t, ...m }, move);
node.port.onmessage = ({ data: m }) => {
  if (m.t === "state") { stillOld(m); st = m; stAt = performance.now(); feed(); tellScreen(); }
  else if (m.t === "changed") { did.add("changed"); toast(`Changed to ${decks[changing.to].info.title}. Deck ${"AB"[1 - changing.to]} is free for the next song.`); changing = null; }
  else if (m.t === "takeover" && changing) { changing = null; toast("You stopped the change. The knobs stay where they are."); }
  else if (m.t === "takeover") toast("Auto DJ is off: the decks are yours.", ["Give it back", () => resumeAuto().catch(oops)]);
  else if (m.t === "autoEnd") toast("That was the whole set.");
};
api("/pads").then((r) => r.json()).then((p) => send("pads", { pads: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, Float32Array.from(v)])) })).catch(oops);

// ---------- songs and decks ----------

let songs = [], folder = "";
const infos = new Map();
const songInfo = (id) => {
  if (!infos.has(id)) infos.set(id, api("/song/" + id).then((r) => r.json()).then((s) => {
    s.id = id; s.cues = store.get("cues:" + id, null) || defaultCues(s, s.slot);
    return s;
  }).catch((e) => { infos.delete(id); throw e; }));
  return infos.get(id);
};
function onBar(s, k) { // nearest bar line
  const n = s.beats.length - 1;
  for (let d = 0; d < 8; d++) for (const b of [Math.round(k) - d, Math.round(k) + d]) if (b >= 0 && b < n && b % 4 === s.phase[b]) return b;
  return clamp(Math.round(k), 0, n);
}
function defaultCues(s, [a, e]) {
  let best = 0, score = -1;
  s.hook.forEach((h, k) => { if ((k < a - 48 || k > a + 48) && k < s.hook.length - 40 && h > score) { score = h; best = k; } });
  return [Math.max(a - 32, 0), a, onBar(s, Math.max(best - 16, 0)), e];
}

/** Cues the user hasn't moved mark the part of the song the plan uses. */
function followPlan(info) {
  const s = plan?.steps.find((x) => x.id === info.id);
  if (!s || store.get("cues:" + info.id, null)) return;
  info.cues = defaultCues(info, [s.s, s.e]);
  [0, 1].forEach((d) => { if (decks[d].info === info) { decks[d].overview = null; drawDeckText(d); } });
}

const decks = [0, 1, 2].map(() => ({ info: null, tiles: null, token: 0, loading: null }));
const engineDeck = (d) => st?.decks[d];
const nowPos = (d) => { // the play position, moved on by the time since the engine last reported
  const s = engineDeck(d); if (!s) return 0;
  return s.pos + (s.playing && !st.frozen ? s.rate * Math.min((performance.now() - stAt) / 1000, 0.1) : 0);
};
function beatAt(info, pos) {
  const g = info.beats; let lo = 0, hi = g.length - 2;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (g[m] <= pos) lo = m; else hi = m - 1; }
  return lo + (pos - g[lo]) / (g[lo + 1] - g[lo]);
}
function posAt(info, b) { const g = info.beats, i = clamp(Math.floor(b), 0, g.length - 2); return g[i] + (b - i) * (g[i + 1] - g[i]); }

async function audio(path) {
  const r = await api(path), frames = +r.headers.get("X-Frames"), buf = await r.arrayBuffer();
  return { peaks: new Uint8Array(buf.slice(frames * 16)), pcm: new Int16Array(buf, 0, frames * 8) };
}
/** Reports sent before a new song reached the engine still name the old one; `sent` is what we know is on its way. */
function stillOld(m) {
  decks.forEach((D, d) => { if (!D.sent) return; if (m.decks[d].id === D.sent.id) D.sent = null; else Object.assign(m.decks[d], D.sent); });
}
async function load(d, id, more = {}) {
  const D = decks[d], token = ++D.token;
  D.loading = id; drawDeckText(d);
  try {
    const [info, a] = await Promise.all([songInfo(id), audio("/audio/" + id)]);
    if (token !== D.token) return;
    followPlan(info);
    D.info = info; D.tiles = paint(a.peaks); D.peaks = a.peaks; D.overview = null;
    send("load", { d, id, pcm: a.pcm, beats: info.beats, phase: info.phase, bpm: info.bpm, gain: info.gain, cue: info.cues[0], ...more }, [a.pcm.buffer]);
    D.sent = { id, pos: posAt(info, info.cues[0]), playing: false };
    if (st) Object.assign(st.decks[d], D.sent);
    did.add("load" + d);
  } finally { if (token === D.token) { D.loading = null; drawDeckText(d); } }
}
async function loadLoop(id) {
  const D = decks[2], token = ++D.token;
  D.loading = id;
  try {
    const [info, a] = await Promise.all([api("/loopinfo/" + id).then((r) => r.json()), audio("/loop/" + id)]);
    if (token !== D.token) return;
    send("load", { d: 2, id, pcm: a.pcm, beats: info.beats, phase: info.beats.map(() => 0), bpm: info.bpm, gain: info.gain, vol: +$("loopvol").value }, [a.pcm.buffer]);
    D.sent = { id };
    if (st) st.decks[2].id = id;
    $("loopsong").value = id;
  } finally { if (token === D.token) D.loading = null; }
}
function manualLoad(d, id) {
  if (st?.auto === "change") return toast("Wait until the change is done.");
  if (djOn()) return toast("Auto DJ is choosing the songs. Use Next to queue this one, or press Take over first.");
  if (engineDeck(d)?.playing) return toast(`Deck ${"AB"[d]} is playing. Stop it before loading another song.`);
  load(d, id).catch(oops);
}

// ---------- the plan and Auto DJ ----------

let plan = null, wish = { order: null, kinds: {}, slots: {} }, locks = { kinds: {}, slots: {} }, picked = null, planning = 0, preparing = false;
const wishKey = () => "wish:" + folder;
const clockAt = (b) => { const c = plan.clock, i = clamp(Math.floor(b), 0, c.length - 2); return c[i] + (b - i) * (c[i + 1] - c[i]); };
const stepNow = () => { let i = 0; plan.steps.forEach((s, k) => { if (s.take <= st.beat + 0.05) i = k; }); return i; };

/** Ask automix.py for a plan with the user's choices. While it plays, what has already happened is pinned.
 * grow: let songs that are ready by now join. That can take long, so it gives way to any other plan; true if it was used. */
async function replan(grow = false) {
  const mine = grow ? planning : ++planning, live = djOn() && plan;
  let order = wish.order, pinned;
  if (live) {
    let i = stepNow();
    if (plan.steps[i + 1] && st.beat >= plan.steps[i + 1].start - 4) i++;
    if (grow && !order) pinned = i + 2; // nobody arranged this set: the others go after the next song, which is loaded
    order = order || plan.steps.map((s) => s.id);
    const past = plan.steps.slice(0, i + 1);
    past.forEach((s, k) => {
      locks.slots[s.id] = locks.slots[s.id] && k === i ? locks.slots[s.id] : [s.s, s.e];
      if (k < i || st.beat > s.leave - 38) locks.kinds[s.id] = s.out;
    });
    order = [...past.map((s) => s.id), ...order.filter((id) => !past.some((s) => s.id === id))];
  }
  const body = { order, pinned, kinds: { ...wish.kinds, ...locks.kinds }, slots: { ...wish.slots, ...locks.slots } };
  const p = await (await api("/plan", body)).json();
  if (mine !== planning) return;
  let t = 0.5;
  p.clock = [t, ...p.spb.map((x) => (t += x))];
  plan = p; plan.body = { ...body, order: order && p.steps.map((s) => s.id), pinned: undefined };
  for (const s of p.steps) infos.get(s.id)?.then((info) => followPlan(info)).catch(() => {});
  if (live && djOn()) send("plan", { steps: p.steps, spb: p.spb });
  store.set(wishKey(), wish);
  drawSet(); drawInspect();
  return true;
}
const deckFor = (i) => (i + (st?.side ?? 0)) % 2;

/** Keep the next songs loaded while Auto DJ plays. Runs on every engine report, so it works with the window hidden. */
function feed() {
  if (!djOn() || !plan || preparing) return;
  const i = stepNow();
  for (const k of [i, i + 1]) {
    const s = plan.steps[k], d = deckFor(k);
    if (s && st.beat < s.leave && !engineDeck(d).playing && engineDeck(d).id !== s.id && decks[d].loading !== s.id) load(d, s.id).catch(oops);
  }
  const l = plan.steps.slice(i, i + 2).find((s) => s.layer && st.beat < s.layer.from + s.layer.beats)?.layer;
  if (l && !engineDeck(2).playing && engineDeck(2).id !== l.id && decks[2].loading !== l.id) loadLoop(l.id).catch(oops);
}

async function startAuto(i = 0, beat = null) {
  if (!plan?.steps.length) return toast("No songs are ready yet.");
  preparing = true; paintTop();
  try {
    send("autoOff"); send("stop", { d: 0 }); send("stop", { d: 1 }); send("stop", { d: 2 });
    locks = { kinds: {}, slots: {} };
    const side = i % 2, mine = plan, two = [plan.steps[i], plan.steps[i + 1]];
    await Promise.all(two.map((s, k) => s && load(k, s.id)));
    plan = mine; // songs that became ready meanwhile made a new plan, for other decks than these
    send("auto", { steps: plan.steps, spb: plan.spb, beat: beat ?? (i ? plan.steps[i].take : 0), side });
    for (let k = 0; k < 100 && !djOn(); k++) await new Promise((r) => setTimeout(r, 20));
    plan = mine; replan().catch(oops); // drops a plan still on its way, and takes in what was changed while the decks loaded
  } finally { preparing = false; paintTop(); }
}

/** Hand decks that are already playing back to Auto DJ, without a break in the sound. */
async function resumeAuto() {
  const loud = louder();
  if (loud === undefined) return startAuto(0);
  const id = engineDeck(loud).id, info = decks[loud].info;
  let src = beatAt(info, nowPos(loud)), i = plan.steps.findIndex((s) => s.id === id);
  if (src > info.beats.length - 40) return toast("This song is nearly over. Start another one, then turn Auto DJ on.");
  const s0 = plan.steps[i];
  locks = { kinds: {}, slots: {} };
  if (!s0) wish.order = [id, ...plan.steps.map((s) => s.id)];
  if (!s0 || src < s0.s || src > s0.e - 40) {
    const a = onBar(info, Math.floor(src) - 2);
    locks.slots[id] = [a, onBar(info, Math.max(s0 ? s0.e : 0, a + 64))];
  }
  await replan();
  i = plan.steps.findIndex((s) => s.id === id);
  if (i < 0) return toast("Auto DJ can't mix this song: it found no steady stretch in it.");
  src = beatAt(info, nowPos(loud));
  const s = plan.steps[i];
  send("auto", { steps: plan.steps, spb: plan.spb, beat: s.take + src - s.s, side: (i + loud) % 2, keep: [i] });
}

async function mixNow() {
  if (!djOn()) return toast("Mix now works while Auto DJ is on. By hand, use the Mix into buttons in the middle.");
  const i = stepNow(), s = plan.steps[i], next = plan.steps[i + 1];
  if (!next) return toast("This is the last song of the set.");
  const lead = s.out === "echo" ? 12 : 40, leave = st.beat + lead, end = s.s + (leave - s.take) - (s.leave - s.take - (s.e - s.s));
  if (st.beat >= next.start - 4 || end >= s.e || st.beat > s.leave - 38) return toast("It is already changing to the next song.");
  const info = await songInfo(s.id);
  locks.slots[s.id] = [s.s, onBar(info, Math.max(end + 1, s.s + 16))];
  await replan();
  did.add("mixnow");
  toast(`Changing to ${next.title}.`);
}

const undone = [], history = [];
// ---------- changing decks with one button ----------

let changing = null; // {to} while the engine carries out a change
const louder = () => [0, 1].filter((d) => engineDeck(d)?.playing && decks[d].info).sort((a, b) => engineDeck(b).par.vol - engineDeck(a).par.vol)[0];

/** Mix the playing deck into the other one. The new song's cue 2 (its hook) lands exactly when it takes over. */
function change(kind) {
  const from = louder();
  if (djOn()) return toast("Auto DJ is mixing. Press Take over first, or use Mix now.");
  if (changing) return toast("A change is already under way.");
  if (from === undefined) return toast("Play a song first, then load the next one on the other deck.");
  const to = 1 - from, A = decks[from].info, B = decks[to].info, a = engineDeck(from), b = engineDeck(to);
  if (!B || b.id === null || decks[to].loading) return toast(`Load the next song on deck ${"AB"[to]} first.`);
  const speed = a.sync ? st.bpm * a.mul : A.bpm * a.rate, near = Math.abs(speed / B.bpm - 1) <= 0.1;
  let note = "";
  if (!near && (kind === "blend" || kind === "mashup")) {
    kind = "build"; note = ` Their speeds are too far apart to blend (${speed.toFixed(0)} and ${B.bpm.toFixed(0)} BPM), so this is a build-up.`;
  }
  const src = beatAt(A, nowPos(from)), s = (() => { let k = Math.floor(src); while (k > 0 && k % 4 !== A.phase[k]) k--; return k; })();
  const into = src - s, go = into > 3 ? 8 : 4, room = A.beats.length - 6 - s; // starts on the next bar, never with less than a beat's warning
  let P = kind === "build" ? 32 : kind === "echo" ? 8 : kind === "cut" ? 0 : +$("bars").value * 4;
  while ((kind === "blend" || kind === "mashup") && P > 8 && go + P + 4 > room) P /= 2;
  if (go + P > room && kind !== "cut") { kind = "cut"; P = 0; note = " The song was nearly over, so this is a quick cut."; }
  const L = go + P, tail = kind === "blend" || kind === "mashup" ? clamp(Math.min(P, kind === "blend" ? 32 : 16), 4, Math.max(room - L, 4)) : 0;
  const running = b.playing && b.sync && b.mul === 1 && near, h = running ? beatAt(B, nowPos(to)) + L - into : B.cues[1];
  const pre = running ? L - into : kind === "blend" || kind === "mashup" ? Math.floor(Math.min(P, h) / 4) * 4 : 0;
  const roll = [[4, 4], [2, 4], [1, 4], [0.5, 8]].flatMap(([d, n]) => Array(n).fill([s + go - 4, s + go - 4 + d]));
  const pieces = { build: [[s, s + go], ...roll], echo: [[s, s + L - 4]] }[kind] || [[s, s + L + tail]];
  const clash = KEYDIST(shiftKey(A.key, a.key), shiftKey(B.key, b.key)) > 2, common = { lead: Math.max(P, 4), layer: null, clash, clash_out: clash };
  const target = near ? speed : B.bpm;
  const bpmAt = (k) => (k >= L ? target : kind === "build" && k >= go ? speed + ((target - speed) * (k - go)) / 31 : speed);
  changing = { to };
  send("auto", {
    change: true, side: from, keep: running ? [0, 1] : [0], spb: Array.from({ length: L + 64 }, (_, k) => 60 / bpmAt(k)), steps: [
      { ...common, id: a.id, in: "stay", out: kind, start: 0, take: 0, leave: L, s, pieces, tail, shift: a.key, gain: A.gain },
      { ...common, id: b.id, in: kind, out: "stay", start: L - pre, take: L, leave: Infinity, s: h, pieces: [[h - pre, Infinity]], tail: 0, shift: b.key, gain: B.gain }],
  });
  toast(`${KIND[kind]} into ${B.title} over ${Math.max(Math.round(L / 4), 1)} bars.${note}`);
}

function edit(change) {
  history.push(JSON.stringify(wish)); undone.length = 0;
  change(); replan().catch(oops);
}
function step(from, to) {
  if (!from.length) return;
  to.push(JSON.stringify(wish)); wish = JSON.parse(from.pop());
  replan().catch(oops);
}
$("undo").onclick = () => { did.add("undo"); step(history, undone); };
$("redo").onclick = () => step(undone, history);

const setsKey = () => "sets:" + folder;
function drawSaved(chosen = $("saved").value) {
  const sets = store.get(setsKey(), {});
  $("saved").replaceChildren(el("option", { value: "", textContent: "automix's own set" }), ...Object.keys(sets).sort().map((n) => el("option", { value: "=" + n, textContent: n })),
    ...(chosen.startsWith("=") && sets[chosen.slice(1)] ? [el("option", { value: "-", textContent: `Delete "${chosen.slice(1)}"` })] : []));
  $("saved").value = chosen; $("saved").dataset.was = chosen;
}
$("saved").onchange = () => {
  const v = $("saved").value, was = $("saved").dataset.was, sets = store.get(setsKey(), {});
  if (v === "-") {
    const name = was.slice(1), gone = sets[name];
    delete sets[name]; store.set(setsKey(), sets); drawSaved("");
    return toast(`Deleted the set "${name}". The songs are untouched.`, ["Undo", () => { store.set(setsKey(), { ...store.get(setsKey(), {}), [name]: gone }); drawSaved("=" + name); }]);
  }
  drawSaved(v);
  edit(() => { wish = v ? structuredClone(sets[v.slice(1)]) : { order: null, kinds: {}, slots: {} }; });
};
$("save").onclick = () => { if (!plan?.steps.length) return; $("setname").value = $("saved").value.slice(1); $("naming").returnValue = ""; $("naming").showModal(); };
$("naming").onclose = () => {
  const name = $("setname").value.trim();
  if ($("naming").returnValue !== "save" || !name) return;
  store.set(setsKey(), { ...store.get(setsKey(), {}), [name]: { order: plan.steps.map((s) => s.id), kinds: wish.kinds, slots: wish.slots } });
  drawSaved("=" + name); did.add("save"); toast(`Saved "${name}".`);
};
function reorder(id, to) {
  const order = plan.steps.map((s) => s.id).filter((x) => x !== id);
  order.splice(clamp(to, 0, order.length), 0, id);
  edit(() => (wish.order = order));
}
/** Put a song right after the one playing, or one later if the change into the next has begun. A guest's song goes behind the ones already promised. */
function playNext(id, guest = false) {
  const on = louder(), from = plan.steps.findIndex((s) => s.id === id), cur = djOn() ? stepNow() : on === undefined ? -1 : plan.steps.findIndex((s) => s.id === engineDeck(on).id);
  if (from >= 0 && (djOn() ? from <= cur : from === cur)) { toast("That song has already played."); return false; }
  const rest = plan.steps.map((s) => s.id).filter((x) => x !== id), first = cur < 0 ? 0 : rest.indexOf(plan.steps[cur].id) + 1;
  let to = first + (djOn() && plan.steps[cur + 1] && st.beat >= plan.steps[cur + 1].start - 4 ? 1 : 0);
  if (guest) while (guests.wishes.some((w) => w.state === "yes" && w.id === rest[to])) to++;
  reorder(id, to);
  toast(cur < 0 && to === 0 ? "Added at the start of the set." : to === first ? "It plays next." : `It plays in ${to - first + 1} songs.`);
  return true;
}

// ---------- the planned set ----------

function sizeCanvas(c) {
  const r = c.getBoundingClientRect(), k = devicePixelRatio, w = Math.round(r.width * k), h = Math.round(r.height * k);
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const g = c.getContext("2d");
  g.setTransform(k, 0, 0, k, 0, 0); g.clearRect(0, 0, r.width, r.height);
  return [g, r.width, r.height];
}
/** Loudness of beats a..b as bars, with the singing drawn over it. */
function shape(g, info, a, b, w, h) {
  const n = b - a, step = Math.max(1, Math.ceil((n * 2) / w));
  for (let k = a; k < b; k += step) {
    const x = ((k - a) / n) * w, bw = Math.max((step / n) * w - 0.5, 0.8);
    const top = (arr) => { let m = 0; for (let j = k; j < Math.min(k + step, b); j++) m = Math.max(m, arr[j] || 0); return m; };
    g.fillStyle = C.line; const y = top(info.rms) * h; g.fillRect(x, h - y, bw, y);
    g.fillStyle = C.vocals; const v = top(info.voc) * h; g.fillRect(x, h - v, bw, v);
  }
}

function drawSet() {
  const box = $("set");
  $("undo").disabled = !history.length; $("redo").disabled = !undone.length; $("save").disabled = !plan?.steps.length;
  if (plan?.steps.length) { const b = plan.steps.map((s) => Math.round(s.bpm || s.own_bpm)); $("summary").textContent = `${plan.steps.length} songs, ${time(clockAt(plan.steps.at(-1).leave))}, ${Math.min(...b)} to ${Math.max(...b)} BPM`; }
  if (!plan?.steps.length) return box.replaceChildren(el("div", { className: "empty", textContent: "Your set appears here as soon as songs are ready." }));
  const total = clockAt(plan.steps.at(-1).leave), pct = (b) => `${(clockAt(b) / total) * 100}%`;
  box.style.width = total > 1500 ? `${total * 1.3}px` : "100%";
  const kids = [];
  plan.steps.forEach((s, i) => {
    const end = s.start + s.pieces.reduce((n, [a, b]) => n + b - a, 0), len = Math.round(clockAt(s.leave) - clockAt(s.take));
    const c = el("canvas"), b = el("button", {
      type: "button", className: `song row${i % 2}${picked === s.id ? " picked" : ""}`, draggable: true,
      title: `${s.title}: ${len} s, ${Math.round(s.bpm || s.own_bpm)} BPM, key ${s.key}. Click to edit, drag to move.`,
      onclick: () => { picked = picked === s.id ? null : s.id; drawSet(); drawInspect(); },
      ondragstart: (e) => e.dataTransfer.setData("text/plain", s.id),
      ondragover: (e) => { e.preventDefault(); b.classList.add("over"); },
      ondragleave: () => b.classList.remove("over"),
      ondrop: (e) => { e.preventDefault(); const id = e.dataTransfer.getData("text/plain"); if (songs.some((x) => x.id === id) && id !== s.id) reorder(id, i); },
    }, c, el("span", { textContent: s.title }));
    b.style.left = pct(s.start); b.style.width = `calc(${pct(end)} - ${pct(s.start)})`;
    kids.push(b);
    songInfo(s.id).then((info) => { if (c.isConnected) { const [g, w, h] = sizeCanvas(c); shape(g, info, s.pieces[0][0], s.pieces[0][1], w, h); } }).catch(() => {});
    if (i + 1 < plan.steps.length) {
      const chip = button(KIND[s.out], `How ${s.title} changes into ${plan.steps[i + 1].title}. Click to choose another way.`, () => { picked = s.id; drawSet(); drawInspect(); $("kind")?.focus(); }, { className: "change" });
      chip.style.left = pct(s.leave);
      kids.push(chip);
    }
  });
  kids.push(el("div", { className: "now", id: "now", hidden: true }));
  box.replaceChildren(...kids);
}

async function drawInspect() {
  const box = $("inspect"), i = plan ? plan.steps.findIndex((s) => s.id === picked) : -1;
  if (i < 0) { box.hidden = true; return; }
  const s = plan.steps[i], info = await songInfo(s.id), n = info.beats.length - 1;
  if (picked !== s.id) return;
  const next = plan.steps[i + 1], now = djOn() ? stepNow() : -1, past = i < now, frozen = i <= now;
  const facts = () => {
    const secs = (info.beats[slot[1]] - info.beats[slot[0]]) * (s.bpm ? s.own_bpm / s.bpm : 1);
    return `plays ${time(info.beats[slot[0]])} to ${time(info.beats[slot[1]])} (${Math.round(secs)} s) at ${(s.bpm || s.own_bpm).toFixed(0)} BPM` +
      (s.bpm ? `, ${s.bpm >= s.own_bpm ? "+" : ""}${(100 * (s.bpm / s.own_bpm - 1)).toFixed(0)}% speed` : "") + `, key ${s.key}` + (s.layer ? `, extra drums from ${s.layer.title}` : "");
  };
  const slot = [s.s, s.e], canvas = el("canvas"), line = el("span", { className: "facts", textContent: facts() });
  const grips = [0, 1].map((w) => {
    const g = el("button", { type: "button", className: "grip" + (w ? " end" : ""), disabled: past || (frozen && !w), "aria-label": w ? "Where the song ends" : "Where the song takes over" });
    g.dataset.name = w ? "out" : "in";
    const put = (k) => {
      slot[w] = onBar(info, w ? clamp(k, slot[0] + 16, n - 8) : clamp(k, 0, slot[1] - 16));
      place(); line.textContent = facts();
    };
    const save = () => edit(() => { (frozen ? locks : wish).slots[s.id] = [...slot]; });
    g.onpointerdown = (e) => {
      g.setPointerCapture(e.pointerId);
      g.onpointermove = (m) => { const r = canvas.getBoundingClientRect(); put(((m.clientX - r.left) / r.width) * n); };
      g.onpointerup = () => { g.onpointermove = g.onpointerup = null; if (slot[w] !== [s.s, s.e][w]) save(); };
    };
    g.onkeydown = (e) => { const by = { ArrowLeft: -4, ArrowRight: 4 }[e.key]; if (by) { e.preventDefault(); e.stopPropagation(); put(slot[w] + by); save(); } };
    return g;
  });
  const place = () => {
    grips.forEach((g, w) => (g.style.left = `${(slot[w] / n) * 100}%`));
    if (!canvas.isConnected) return;
    const [g, w, h] = sizeCanvas(canvas);
    g.fillStyle = C.raise; g.fillRect((slot[0] / n) * w, 0, ((slot[1] - slot[0]) / n) * w, h - 8);
    g.save(); g.translate(0, 0); shape(g, info, 0, n, w, h - 10); g.restore();
    info.hook.forEach((v, k) => { g.globalAlpha = v * v; g.fillStyle = C.ink; g.fillRect((k / n) * w, h - 7, w / n + 0.5, 6); });
    g.globalAlpha = 1;
  };
  const kind = el("select", { id: "kind", disabled: !next || past, onchange: () => edit(() => { wish.kinds[s.id] = kind.value; }) },
    ...s.can.map((k) => el("option", { value: k, textContent: KIND[k], selected: k === s.out })));
  box.replaceChildren(
    el("div", {}, el("h2", { textContent: s.title }), line),
    button("Close", "", () => { picked = null; drawSet(); drawInspect(); }, { className: "quiet" }),
    el("div", { className: "pick" }, canvas, ...grips),
    el("div", { className: "row wide" },
      ...(next ? [el("label", { htmlFor: "kind", textContent: `Change into ${next.title}:` }), kind,
        button("Hear the change", "Start Auto DJ shortly before this change", () => startAuto(i, Math.max(s.leave - 48, s.take)).catch(oops), { disabled: preparing })] : []),
      button("Play set from here", "", () => startAuto(i).catch(oops), { disabled: preparing }),
      button("Earlier", "Move this song one place earlier", () => reorder(s.id, i - 1), { disabled: frozen || i <= now + 1 || !i }),
      button("Later", "Move this song one place later", () => reorder(s.id, i + 1), { disabled: frozen || !next }),
      button("Take out", "Remove from the set (it stays in your songs)", () => edit(() => { wish.order = plan.steps.map((x) => x.id).filter((x) => x !== s.id); picked = null; }), { disabled: frozen || plan.steps.length < 2 }),
      button("Back to automix's choice", "Forget your changes to this song", () => edit(() => { delete wish.kinds[s.id]; delete wish.slots[s.id]; }), { disabled: past || !(wish.kinds[s.id] || wish.slots[s.id]) }),
      ...(wish.order || Object.keys(wish.kinds).length || Object.keys(wish.slots).length ? [button("Reset whole set", "Forget all your changes to the set", () => edit(() => { wish = { order: null, kinds: {}, slots: {} }; }), { className: "quiet" })] : []),
      el("span", { className: "facts", textContent: "Pink: singing. White line: how much automix thinks it's the hook." })));
  box.hidden = false;
  place();
}

// ---------- controls ----------

const controls = []; // {d, k, input, show, until}: every knob and fader that mirrors an engine value
function bind(input, d, k, show, wrap = input) {
  const c = { d, k, input, wrap, until: 0, show };
  input.addEventListener("input", () => {
    c.until = performance.now() + 200; // don't let a report from just before the move pull it back
    send("set", { ...(d === null ? {} : { d }), k, v: +input.value, user: true });
    show(+input.value);
  });
  controls.push(c);
  return c;
}
const db = (v) => (v < 0.01 ? "off" : `${v >= 1 ? "+" : ""}${(20 * Math.log10(v)).toFixed(0)} dB`);
const pct = (v) => (v < 0.005 ? "off" : `${Math.round(v * 100)}%`);
const sweep = (v) => (Math.abs(v) < 0.02 ? "off" : v < 0 ? "low-pass" : "high-pass");

function knob(label, { d, k, min = 0, max = 1, reset = 0, fmt, small }) {
  const input = el("input", { type: "range", min, max, step: 0.005, value: reset, "aria-label": `${d === null ? "" : "Deck " + "AB"[d] + " "}${label}` });
  const dial = el("div", { className: "dial" }), out = el("output"), wrap = el("div", { className: "knob" + (small ? " small" : ""), title: `${label}: drag up or down, double-click to reset` }, dial, el("span", { textContent: label }), out, input);
  const frac = (v) => (v - min) / (max - min), zero = frac(reset);
  const show = (v) => {
    const t = frac(v);
    dial.style.setProperty("--t", t); dial.style.setProperty("--a", Math.min(t, zero) * 270); dial.style.setProperty("--b", Math.max(t, zero) * 270);
    out.textContent = fmt(v); input.setAttribute("aria-valuetext", fmt(v));
  };
  const c = bind(input, d, k, show, wrap);
  const set = (v) => { input.value = v; input.dispatchEvent(new Event("input")); };
  let raw = 0;
  wrap.onpointerdown = (e) => {
    e.preventDefault(); input.focus({ focusVisible: false }); wrap.setPointerCapture(e.pointerId); raw = +input.value;
    wrap.onpointermove = (m) => {
      raw = clamp(raw - ((m.movementY * (max - min)) / 170) * (m.shiftKey ? 0.2 : 1), min, max);
      set(Math.abs(raw - reset) < (max - min) * 0.02 && zero > 0 && zero < 1 ? reset : raw); // a soft click at the centre
    };
    wrap.onpointerup = wrap.onpointercancel = () => { wrap.onpointermove = null; };
  };
  wrap.ondblclick = () => set(reset);
  wrap.onwheel = (e) => { e.preventDefault(); set(clamp(+input.value - Math.sign(e.deltaY) * (max - min) * 0.03, min, max)); };
  show(reset);
  return Object.assign(wrap, { control: c, set });
}

const lanes = [{}, {}];
function buildLanes() {
  const box = $("lanes");
  for (const d of [0, 1]) {
    const name = el("b", { textContent: "AB"[d] }); name.style.top = d ? "190px" : "48px"; box.append(name);
    if (d) box.append(el("i"));
    for (const k of LANES[d]) {
      const input = el("input", { type: "range", min: 0, max: 1, step: 0.01, value: 1, "aria-label": `Deck ${"AB"[d]} ${NAMES[k]} level` });
      const mute = button(NAMES[k], `Mute the ${NAMES[k].toLowerCase()} of deck ${"AB"[d]}`, () => { input.value = +input.value > 0.02 ? 0 : 1; input.dispatchEvent(new Event("input")); });
      const row = el("div", { className: "lane" }, mute, input);
      row.style.setProperty("--c", C[k]);
      bind(input, d, k, (v) => mute.setAttribute("aria-pressed", v <= 0.02), row).show(1);
      lanes[d][k] = mute; box.append(row);
    }
  }
}

function buildMixer() {
  const box = $("mixer");
  for (const d of [0, 1]) {
    const three = { d, min: 0, max: 2, reset: 1, fmt: db };
    const vol = el("input", { type: "range", min: 0, max: 1, step: 0.005, value: 1, "aria-label": `Deck ${"AB"[d]} volume` });
    const meter = el("i"), phonesBtn = button("Phones", `Listen to deck ${"AB"[d]} in the headphone output, before its fader`, () => {
      if (!$("phones").value) return toast("Choose a headphone output first, at the bottom right.");
      send("set", { d, k: "cueOn", v: !engineDeck(d).cueOn });
    }, { "aria-pressed": "false" });
    const fader = el("div", { className: "fader" }, el("div", { className: "run" }, vol, el("div", { className: "meter" }, meter)), el("span", { textContent: "Volume" }), phonesBtn);
    bind(vol, d, "vol", () => {}, fader);
    Object.assign(decks[d], { meter, phonesBtn });
    const rows = [
      [knob("High", { ...three, k: "high" }), knob("Filter", { d, k: "filter", min: -1, max: 1, reset: 0, fmt: sweep })],
      [knob("Mid", { ...three, k: "mid" }), knob("Echo", { d, k: "echo", fmt: pct })],
      [knob("Low", { ...three, k: "low" }), knob("Reverb", { d, k: "reverb", fmt: pct })]];
    box.append(el("div", { className: "strip" }, fader, ...rows.flatMap((r) => (d ? r.reverse() : r)))); // mirrored: EQ outside, faders meet
  }
  const x = el("input", { type: "range", id: "xfade", min: -1, max: 1, step: 0.01, value: 0, "aria-label": "Crossfader", ondblclick: () => slide(0) });
  bind(x, null, "xfade", () => {});
  const about = { blend: "Fade the next song in, then swap the bass on the one", mashup: "The next singer over this song's beat, then its own beat takes over", build: "Stutter and rise for 8 bars, then drop. Works between any two speeds", echo: "One beat rings out and the next song starts. Quick, and works between any two speeds", cut: "Switch on the next bar" };
  box.append(
    el("div", { className: "mixinto", id: "mixinto" }, el("div", { className: "row" }, el("span", { id: "into", textContent: "Mix into the other deck" }),
      el("select", { id: "bars", "aria-label": "Length of a blend or mashup" }, ...[4, 8, 16].map((n) => el("option", { value: n, textContent: `${n} bars`, selected: n === 4 })))),
      el("div", { className: "row" }, ...Object.keys(about).map((k) => button(KIND[k], about[k], () => change(k))))),
    el("div", { className: "xf" }, "A", x, "B"));
  $("master").append(knob("Master", { d: null, k: "master", max: 1.5, reset: 1, fmt: db, small: true }), el("div", { className: "meter" }, (decks.master = el("i"))));
}
const slide = (v) => { $("xfade").value = v; $("xfade").dispatchEvent(new Event("input")); };

const press = (d) => ({
  play: () => { if (!decks[d].info) toast(`Load a song on deck ${"AB"[d]} first.`); else { ctx.resume(); send(engineDeck(d).playing ? "stop" : "play", { d }); } },
  cue: () => send("cue", { d }),
  jump: (beats) => send("jump", { d, beats }),
  loop: (len) => { const l = engineDeck(d).loop; send("loop", { d, len: l && Math.abs(l[1] - l[0] - len) < 1e-6 ? 0 : len }); },
  hot: (i, shift) => {
    const D = decks[d]; if (!D.info) return;
    if (shift) { D.info.cues[i] = Math.round(beatAt(D.info, nowPos(d))); store.set("cues:" + D.info.id, D.info.cues); D.overview = null; drawDeckText(d); toast(`Cue ${i + 1} is now at ${time(posAt(D.info, D.info.cues[i]))}.`); }
    else { send("go", { d, beat: D.info.cues[i] }); did.add("cue"); }
  },
});
const part = (n) => ({ 0.125: "⅛", 0.25: "¼", 0.5: "½" }[n] || String(n));

function buildDeck(d) {
  const D = decks[d], P = press(d), box = $("deck" + d), name = (t) => el("span", { className: "name", textContent: t });
  Object.assign(D, { title: el("h2"), bpm: el("output"), facts: el("div", { className: "facts" }), over: el("canvas", { title: "Click to jump there" }) });
  D.over.onclick = (e) => { if (!D.info) return; const r = D.over.getBoundingClientRect(); send("go", { d, beat: onBar(D.info, beatAt(D.info, ((e.clientX - r.left) / r.width) * D.info.duration)) }); };
  D.play = button("Play", "Play or stop", P.play, { className: "play", "aria-pressed": "false" });
  D.cueBtn = button("Cue", "Playing: stop and return to the cue point. Stopped: put the cue point here", P.cue);
  D.syncBtn = button("Sync", "Keep this deck on the shared beat", () => send("sync", { d, on: !engineDeck(d).sync }));
  D.hots = CUES.map((c, i) => button("", `${c}: jump here. Shift-click to move this cue to the current spot`, (e) => P.hot(i, e.shiftKey), { className: "cue" }));
  D.loops = [0.5, 1, 2, 4, 8, 16].map((n) => { const b = button(part(n), `Loop ${n} beat${n > 1 ? "s" : ""}; press again to leave`, () => P.loop(n)); b.dataset.len = n; return b; });
  const rolls = [0.125, 0.25, 0.5, 1].map((n) => {
    const b = button(part(n), `Hold to stutter ${part(n)} beat; the song carries on underneath`, null);
    const off = () => { if (b.classList.contains("on")) { b.classList.remove("on"); send("loop", { d, len: 0 }); } };
    const on = () => { b.classList.add("on"); did.add("stutter"); send("loop", { d, len: n, slip: true }); };
    b.onpointerdown = (e) => { b.setPointerCapture(e.pointerId); on(); };
    b.onpointerup = b.onpointercancel = b.onblur = off;
    b.onkeydown = (e) => { if ((e.key === "Enter" || e.key === " ") && !e.repeat) { e.preventDefault(); e.stopPropagation(); on(); } };
    b.onkeyup = off;
    return b;
  });
  const hold = (label, title, on, off) => {
    const b = button(label, title, null), up = () => { if (b.classList.contains("on")) { b.classList.remove("on"); off(); } }, down = () => { b.classList.add("on"); did.add(label); on(); };
    b.onpointerdown = (e) => { b.setPointerCapture(e.pointerId); down(); };
    b.onpointerup = b.onpointercancel = b.onblur = up; b.onkeyup = up;
    b.onkeydown = (e) => { if ((e.key === "Enter" || e.key === " ") && !e.repeat) { e.preventDefault(); e.stopPropagation(); down(); } };
    return b;
  };
  const trick = (kind) => [() => send("trick", { d, kind }), () => send("trick", { d, kind: null })], flag = (k) => [() => send("set", { d, k, v: true }), () => send("set", { d, k, v: false })];
  const holds = [hold("Brake", "Hold: slow down like a stopped record. Let go and the song is back where it would have been", ...trick("brake")), hold("Reverse", "Hold: play backwards. Let go and the song is back where it would have been", ...trick("reverse")),
    hold("Gate", "Hold: chop the sound in quarter beats", ...flag("gate")), hold("Flanger", "Hold: a sweeping jet sound", ...flag("flange"))];
  D.parts = [["Full song", [1, 1, 1, 1]], ["Singer", [1, 0, 0, 0]], ["No singer", [0, 1, 1, 1]], ["Drums", [0, 1, 0, 0]]].map(([t, on]) => {
    const b = button(t, t === "Full song" ? "Bring every part back" : `Play only: ${t.toLowerCase()}`, () => { STEMS.forEach((k, i) => send("set", { d, k, v: on[i], user: true })); did.add(t); });
    b.on = on; return b;
  });
  D.tempo = el("input", { type: "range", min: -16, max: 16, step: 0.1, value: 0, "aria-label": `Deck ${"AB"[d]} tempo` });
  D.tempoOut = el("output");
  D.tempo.oninput = () => { D.tempoUntil = performance.now() + 200; send("tempo", { d, rate: 1 + D.tempo.value / 100 }); };
  D.tempo.ondblclick = () => { D.tempo.value = 0; D.tempo.oninput(); };
  D.keyOut = el("output");
  const shift = (by) => send("set", { d, k: "key", v: by ? clamp((engineDeck(d).key || 0) + by, -6, 6) : 0 });
  D.lockBtn = button("Keep pitch", "On: changing the tempo keeps the key. Off: it behaves like vinyl", () => send("set", { d, k: "keylock", v: !engineDeck(d).keylock }));
  D.back = button("Give knobs back", "Let Auto DJ move the controls you grabbed again", () => send("release", { d }), { hidden: true });
  D.echoBeats = el("select", { title: "Echo time in beats", "aria-label": `Deck ${"AB"[d]} echo time`, onchange: () => send("set", { d, k: "echoBeats", v: +D.echoBeats.value }) },
    ...[0.25, 0.5, 0.75, 1, 2].map((v) => el("option", { value: v, textContent: `Echo ${{ 0.75: "¾" }[v] || part(v)} beat`, selected: v === 0.5 })));
  box.append(
    el("div", { className: "title" }, D.title, D.bpm), D.facts, D.over,
    el("div", { className: "row" }, D.cueBtn, D.play, D.syncBtn, ...[-16, -4, 4, 16].map((n) => button((n > 0 ? "+" : "−") + Math.abs(n), `Jump ${n} beats`, () => P.jump(n))),
      button("‹", "Nudge back 5 ms", () => send("nudge", { d, ms: -5 })), button("›", "Nudge forward 5 ms", () => send("nudge", { d, ms: 5 }))),
    el("div", { className: "row" }, name("Parts"), ...D.parts),
    el("div", { className: "row" }, name("Cues"), ...D.hots),
    el("div", { className: "row" }, name("Loop"), ...D.loops),
    el("div", { className: "row" }, name("Stutter"), ...rolls, D.echoBeats),
    el("div", { className: "row holds" }, name("Hold"), ...holds),
    el("div", { className: "row" }, name("Tempo"), D.tempo, D.tempoOut, D.lockBtn),
    el("div", { className: "row" }, name("Key"), button("−", "Down a semitone", () => shift(-1)), button("0", "Original key", () => shift(0)), button("+", "Up a semitone", () => shift(1)), D.keyOut, D.back));
  drawDeckText(d);
}

function drawDeckText(d) {
  const D = decks[d]; if (!D.title) return;
  const wait = D.loading && songs.find((s) => s.id === D.loading);
  D.title.textContent = wait ? `Loading ${wait.title}…` : D.info ? D.info.title : "Empty deck";
  D.hots.forEach((b, i) => { b.disabled = !D.info; b.replaceChildren(CUES[i], " ", el("small", { textContent: D.info ? time(posAt(D.info, D.info.cues[i])) : "" })); });
  if (!D.info) D.facts.textContent = "Load a song from the list with its A or B button.";
}

const ROWS = [["kick", "Kick"], ["snare", "Snare"], ["clap", "Clap"], ["hat", "Hat"], ["dha", "Dhol low"], ["na", "Dhol high"]];
const hitsAt = (text) => [...text].map((c) => ({ x: 1, o: 0.5 }[c] || 0)); // x loud, o soft
const PATTERNS = {
  Bhangra: { swing: 0.9, unit: 2, dha: "x.......o...x.x.", na: "x...x.x.x...x.x." },
  "Dhol and kick": { swing: 0.9, unit: 2, kick: "x...x...x...x...", dha: "........o...x.x.", na: "x...x.x.x...x.x.", clap: "....x.......x..." },
  House: { swing: 0, unit: 1, kick: "x...x...x...x...", clap: "....x.......x...", hat: "..x...x...x...x." },
  Reggaeton: { swing: 0, unit: 1, kick: "x...x...x...x...", snare: "...x..x....x..x.", hat: "o.o.o.o.o.o.o.o." },
  "Hip-hop": { swing: 0.5, unit: 1, kick: "x......o..x.....", snare: "....x.......x...", hat: "x.x.x.x.x.x.xox." },
  "Half-time": { swing: 0, unit: 1, kick: "x.....x...o.....", clap: "........x.......", hat: "x.oox.oox.oxoooo" },
  Claps: { swing: 0, unit: 1, clap: "....x.......x..." },
  Empty: { swing: 0, unit: 1 },
};
const seq = { level: 0.8, ...store.get("beat", { name: "Bhangra", ...PATTERNS.Bhangra, rows: null }) };
if (!seq.rows) seq.rows = Object.fromEntries(ROWS.map(([k]) => [k, hitsAt(PATTERNS.Bhangra[k] || ".".repeat(16))]));
function buildMachine() {
  const cells = {}, tell = () => { send("seq", { seq: { rows: seq.rows, swing: seq.swing, unit: seq.unit, level: seq.level } }); store.set("beat", seq); };
  const paintCell = (k, i) => { const v = seq.rows[k][i], c = cells[k][i]; c.style.setProperty("--v", v); c.setAttribute("aria-label", `${ROWS.find((r) => r[0] === k)[1]}, step ${i + 1}: ${v > 0.9 ? "loud" : v ? "soft" : "off"}`); };
  const pattern = el("select", { id: "pattern", "aria-label": "Drum pattern", onchange: () => {
    const p = PATTERNS[pattern.value]; Object.assign(seq, { name: pattern.value, swing: p.swing, unit: p.unit });
    for (const [k] of ROWS) { seq.rows[k] = hitsAt(p[k] || ".".repeat(16)); for (let i = 0; i < 16; i++) paintCell(k, i); }
    swing.value = seq.swing; tell(); did.add("pattern");
  } }, ...Object.keys(PATTERNS).map((n) => el("option", { value: n, textContent: n, selected: n === seq.name })));
  const swing = el("input", { type: "range", min: 0, max: 1, step: 0.05, value: seq.swing, "aria-label": "Swing", oninput: () => { seq.swing = +swing.value; tell(); } });
  const level = el("input", { type: "range", min: 0, max: 1.6, step: 0.05, value: seq.level, "aria-label": "Drum machine level", oninput: () => { seq.level = +level.value; tell(); } });
  const run = button("Start drums", "Plays in time with the song's bars, or on its own", () => { ctx.resume(); tell(); send("seq", { seq: { on: !st.seq.on } }); }, { id: "drumsrun", "aria-pressed": "false" });
  const grid = el("div", { className: "steps" });
  for (const [k, label] of ROWS) {
    grid.append(el("span", { textContent: label }));
    cells[k] = Array.from({ length: 16 }, (_, i) => button("", "Click: loud, soft, off", () => { seq.rows[k][i] = { 0: 1, 1: 0.5, 0.5: 0 }[seq.rows[k][i]]; paintCell(k, i); tell(); did.add("step"); }, { className: "step" + (i % 4 ? "" : " beat") }));
    grid.append(...cells[k]);
    for (let i = 0; i < 16; i++) paintCell(k, i);
  }
  $("beats").append(el("div", { id: "machine", className: "machine", hidden: true }, el("div", { className: "row" }, el("h2", { textContent: "Drum machine" }), run, el("span", { className: "name", textContent: "Pattern" }), pattern, el("span", { className: "name", textContent: "Swing" }), swing, el("span", { className: "name", textContent: "Level" }), level,
    button("Close", "The drums keep playing", () => { $("machine").hidden = true; }, { className: "quiet" })), grid));
  let last = -1;
  return () => { // light up the step that plays
    const now = st.seq.on ? st.seq.step : -1; if (now === last) return;
    for (const [k] of ROWS) { cells[k][last]?.classList.remove("lit"); cells[k][now]?.classList.add("lit"); }
    last = now; press2(run, st.seq.on); text(run, st.seq.on ? "Stop drums" : "Start drums"); $("machinebtn").classList.toggle("on", st.seq.on);
  };
}
let drawMachine = () => {};

function buildBeats() {
  const row = (...k) => el("div", { className: "row" }, ...k), name = (t) => el("span", { className: "name", textContent: t });
  const pad = (label, sound, level) => { const b = button(label, "", null); b.onpointerdown = () => { ctx.resume(); send("pad", { name: sound, level }); }; b.onkeydown = (e) => { if (e.key === "Enter" && !e.repeat) { e.stopPropagation(); send("pad", { name: sound, level }); } }; return b; };
  const loopBtn = button("Play loop", "Add this song's drums under what is playing, in time", async () => {
    if (engineDeck(2).playing) return send("stop", { d: 2 });
    const id = $("loopsong").value; if (!id) return toast("Choose a song to take the drums from.");
    ctx.resume();
    if (engineDeck(2).id !== id) await loadLoop(id).catch(oops);
    send("play", { d: 2 });
  }, { "aria-pressed": "false", id: "loopbtn" });
  const vol = el("input", { type: "range", id: "loopvol", min: 0, max: 3, step: 0.02, value: 1, "aria-label": "Drum loop level" });
  bind(vol, 2, "vol", () => {});
  const riser = button("Riser", "Hold: a rising noise that builds until you let go", null);
  const rise = (on) => { ctx.resume(); send("riser", { on }); };
  riser.onpointerdown = (e) => { riser.setPointerCapture(e.pointerId); rise(true); }; riser.onpointerup = riser.onpointercancel = () => rise(false);
  riser.onkeydown = (e) => { if (e.key === "Enter" && !e.repeat) { e.stopPropagation(); rise(true); } }; riser.onkeyup = () => rise(false);
  const out = el("select", { id: "phones", "aria-label": "Headphone output", onchange: async () => {
    try { if (out.value) { await phones.setSinkId(out.value); await phones.play(); } else phones.pause(); } catch (e) { oops(e); out.value = ""; }
  } }, el("option", { value: "", textContent: "off" }));
  const listOutputs = async () => {
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((x) => x.kind === "audiooutput" && x.deviceId !== "default"), was = out.value;
    out.replaceChildren(el("option", { value: "", textContent: "off" }), ...all.map((x, i) => el("option", { value: x.deviceId, textContent: x.label || `Output ${i + 1}` })));
    out.value = all.some((x) => x.deviceId === was) ? was : "";
  };
  listOutputs().catch(oops); navigator.mediaDevices.ondevicechange = listOutputs;
  $("beats").append(
    row(name("Drum loop from"), el("select", { id: "loopsong", "aria-label": "Song to take the drums from", onchange: () => { if (engineDeck(2).playing) { send("stop", { d: 2 }); loadLoop($("loopsong").value).then(() => send("play", { d: 2 })).catch(oops); } } }), loopBtn, vol),
    row(name("Hits"), pad("Kick", "kick", 0.6), pad("Snare", "snare", 0.45), pad("Clap", "clap", 0.45), pad("Hat", "hat", 0.25), pad("Impact", "impact", 0.5), riser),
    button("Drum machine", "Make your own beat, or start from a pattern", () => { $("machine").hidden = !$("machine").hidden; }, { id: "machinebtn" }),
    button("Snap to bar", "On: Play and cues line up with the other song's bars. Off: with its nearest beat", () => send("snap", { on: !st.snapBar }), { id: "snapbtn", "aria-pressed": "true" }),
    row(name("Headphones"), out));
  drawMachine = buildMachine();
}

// ---------- the song list ----------

const KEYDIST = (a, b) => { const n = (k) => +k.slice(0, -1), d = Math.abs(n(a) - n(b)); return Math.min(d, 12 - d) + (a.at(-1) !== b.at(-1)); };
const shiftKey = (k, s) => `${(((+k.slice(0, -1) - 1 + 7 * s) % 12) + 12) % 12 + 1}${k.at(-1)}`;
let sort = { by: "title", up: true };
const COLS = [["title", "Song"], ["bpm", "BPM"], ["key", "Key"], ["duration", "Length"], ["fit", "Fits now"]];
function fit(s) { // how well it would mix with what is playing
  const live = [0, 1].filter((d) => engineDeck(d)?.playing && decks[d].info).sort((a, b) => engineDeck(b).par.vol - engineDeck(a).par.vol)[0];
  if (live === undefined || !s.bpm || s.id === engineDeck(live).id) return "";
  const r = st.bpm / s.bpm, t = Math.min(...[1, 2, 0.5].map((m) => Math.abs(r * m - 1))) <= 0.08;
  return [t && "tempo", KEYDIST(shiftKey(decks[live].info.key, engineDeck(live).key), s.key) <= 1 && "key"].filter(Boolean).join(" + ") || "no";
}
let listSig = "";
function drawSongs() {
  const q = $("find").value.trim().toLowerCase(), inSet = new Set(plan?.steps.map((s) => s.id)), live = [0, 1].map((d) => engineDeck(d)?.id);
  const promised = new Map(guests.wishes.filter((w) => w.state === "yes").map((w) => [w.id, asker(w)]));
  const rows = songs.map((s) => ({ ...s, fit: fit(s), by: promised.get(s.id) })).filter((s) => s.title.toLowerCase().includes(q))
    .sort((a, b) => (sort.up ? 1 : -1) * (sort.by === "key" ? (parseInt(a.key) || 99) - (parseInt(b.key) || 99) : typeof a[sort.by] === "number" ? a[sort.by] - (b[sort.by] ?? 1e9) : String(a[sort.by] ?? "").localeCompare(String(b[sort.by] ?? ""))));
  const sig = JSON.stringify([rows, [...inSet], live, sort, djOn()]);
  if (sig === listSig) return;
  listSig = sig;
  $("heads").replaceChildren(...COLS.map(([k, t]) => el("th", { "aria-sort": sort.by === k ? (sort.up ? "ascending" : "descending") : "none" }, button(t + (sort.by === k ? (sort.up ? " ↑" : " ↓") : ""), `Sort by ${t.toLowerCase()}`, () => { sort = { by: k, up: sort.by === k ? !sort.up : k !== "fit" }; drawSongs(); }))), el("th"));
  const wait = { waiting: "waiting its turn", analysing: "listening to it, about 3 minutes", failed: "couldn't be read", unusable: "too short to mix" };
  $("songs").replaceChildren(...rows.map((s) => {
    const ok = s.state === "ready", sub = ok ? (!s.mixable ? `Decks only: ${s.why}` : s.trust < 0.6 ? "unsure where its bars start" : inSet.has(s.id) ? (s.by ? `asked for by ${s.by}` : "") : "not in the set") : wait[s.state] + (s.why ? `: ${s.why}` : "");
    return el("tr", { className: live.includes(s.id) ? "live" : "" },
      el("td", { title: s.title + (sub ? ` (${sub})` : "") }, s.title, ...(sub ? [el("small", { textContent: sub })] : [])),
      el("td", { textContent: ok ? s.bpm.toFixed(0) : "" }), el("td", { textContent: ok ? s.key : "" }), el("td", { textContent: ok ? time(s.duration) : "" }), el("td", { textContent: s.fit }),
      el("td", { className: "acts" }, ...(ok ? [button("A", `Load ${s.title} on deck A`, () => manualLoad(0, s.id)), " ", button("B", `Load ${s.title} on deck B`, () => manualLoad(1, s.id)), " ",
        button(inSet.has(s.id) ? "Next" : "Add", inSet.has(s.id) ? `Play ${s.title} next in the set` : `Add ${s.title} to the set, next`, () => playNext(s.id), { disabled: !s.mixable })] : [])));
  }));
  const drums = $("loopsong"), was = drums.value, ready = songs.filter((s) => s.state === "ready");
  if (drums.options.length !== ready.length) { drums.replaceChildren(...ready.map((s) => el("option", { value: s.id, textContent: s.title }))); if (ready.some((s) => s.id === was)) drums.value = was; }
  const left = songs.filter((s) => s.state === "waiting" || s.state === "analysing").length;
  $("counts").textContent = left ? `${left} still to analyse` : `${songs.length}`;
}

let exporting = false, readyBefore = null;
async function poll() {
  let busy = false;
  try {
    const r = await (await api("/songs")).json();
    if (r.folder !== folder) { folder = r.folder; $("folder").textContent = folder.split("/").pop(); wish = store.get(wishKey(), wish); drawSaved(""); }
    songs = r.songs;
    const ready = songs.filter((s) => s.mixable).map((s) => s.id).join();
    if (!ready) drawSet();
    if (ready !== readyBefore && (!ready || await replan(true))) readyBefore = ready;
    const x = r.export;
    if (x.running) $("export").textContent = `Exporting ${x.done} of ${x.of}`;
    else if (exporting) {
      $("export").textContent = "Export set";
      if (x.error) toast(`The export failed: ${x.error}`);
      else toast(`Exported ${x.file.split("/").pop()}${x.notes.length ? `. Worth a listen: ${x.notes.join("; ")}` : ""}`, ["Show file", () => window.desktop?.reveal(x.file)]);
    }
    exporting = x.running; $("export").disabled = exporting;
    busy = exporting || songs.some((s) => s.state === "waiting" || s.state === "analysing");
    drawSongs();
  } catch (e) { oops(e); }
  setTimeout(poll, busy ? 1500 : 8000);
}

// ---------- drawing the decks ----------

/** Paint a song's four stems once, as strips of 4096 columns; each frame then only copies the visible part. */
function paint(peaks) {
  const n = peaks.length / 4, tiles = [];
  for (let from = 0; from < n; from += TILE) {
    const c = new OffscreenCanvas(TILE, LANE * 4), g = c.getContext("2d");
    STEMS.forEach((name, s) => {
      g.fillStyle = C[name];
      for (let i = 0; i < TILE && from + i < n; i++) { const h = Math.min(Math.pow(peaks[(from + i) * 4 + s] / 255, 0.8) * (LANE - 3) * 1.15, LANE - 2); g.fillRect(i, LANE * (s + 1) - h, 1, h); }
    });
    tiles.push(c);
  }
  return tiles;
}

let zoom = store.get("zoom", 24);
const view = [0, 1].map(() => ({ x0: 0, perSec: 100 }));
function drawWaves() {
  const [g, W, H] = sizeCanvas($("wave")), mid = W * 0.4, perBeat = W / zoom;
  g.fillStyle = C.bg; g.fillRect(0, 0, W, H);
  for (const d of [0, 1]) {
    const D = decks[d], s = engineDeck(d), top = d ? 4 * LANE + GAP : 0;
    if (!D.info || !s) continue;
    const info = D.info, pos = nowPos(d), speed = (s.playing && s.sync ? (info.beats, st.bpm * s.mul / info.bpm) : s.playing ? s.rate : 1) || 1;
    const beatSecs = s.playing ? (60 / st.bpm) * speed : 60 / info.bpm, perSec = perBeat / beatSecs, x = (t) => mid + (t - pos) * perSec;
    view[d] = { pos, perSec };
    // what the plan or a loop does here
    const step = plan?.steps.find((p) => p.id === info.id);
    if (step) { g.fillStyle = C.panel; const a = x(posAt(info, step.s)), b = x(posAt(info, step.e)); g.fillRect(a, top, b - a, 4 * LANE); }
    if (s.loop) { g.fillStyle = C.raise; const a = x(posAt(info, s.loop[0])), b = x(posAt(info, s.loop[1])); g.fillRect(a, top, b - a, 4 * LANE); }
    // beats and bars
    const b0 = Math.max(Math.floor(beatAt(info, pos - mid / perSec)), 0), b1 = Math.min(Math.ceil(beatAt(info, pos + (W - mid) / perSec)), info.beats.length - 1);
    const few = b1 - b0 < 80;
    for (let k = b0; k <= b1; k++) {
      const one = k % 4 === info.phase[k]; if (!one && !few) continue;
      g.fillStyle = one ? C.faint : C.line; g.fillRect(Math.round(x(info.beats[k])), top, 1, 4 * LANE);
    }
    // stems, each as tall as its fader (and the low EQ, for the bass) lets it be
    const wide = (TILE * HOP / SR) * perSec, first = Math.max(Math.floor((pos - mid / perSec) * SR / HOP / TILE), 0);
    for (let t = first; t < D.tiles.length; t++) {
      const tx = x((t * TILE * HOP) / SR); if (tx > W) break;
      LANES[d].forEach((name, row) => {
        const i = STEMS.indexOf(name), lvl = s.par[name] * s.par.vol * (name === "bass" ? Math.min(s.par.low, 1) : 1), y = top + row * LANE;
        g.globalAlpha = 0.18; copy(1); g.globalAlpha = 1; if (lvl > 0.01) copy(lvl);
        function copy(v) {
          const h = LANE * v;
          if (d) { g.save(); g.translate(0, y); g.scale(1, -1); g.drawImage(D.tiles[t], 0, i * LANE, TILE, LANE, tx, -h, wide + 0.5, h); g.restore(); }
          else g.drawImage(D.tiles[t], 0, i * LANE, TILE, LANE, tx, y + LANE - h, wide + 0.5, h);
        }
      });
    }
    g.font = "12px 'Roboto Condensed', sans-serif";
    info.cues.forEach((c, i) => { const cx = x(posAt(info, c)); if (cx < -80 || cx > W) return; flag(g, cx, top, 4 * LANE, `${i + 1} ${CUES[i]}`, d); });
  }
  g.fillStyle = C.ink; g.fillRect(mid - 1, 0, 2, H);
}
function flag(g, x, y, h, text, below) {
  const w = g.measureText(text).width + 8, fy = below ? y + h - 16 : y;
  g.fillStyle = C.ink; g.fillRect(x, y, 1, h); g.fillRect(x, fy, w, 16); g.fillStyle = C.bg; g.fillText(text, x + 4, fy + 12);
}

function drawOverview(d) {
  const D = decks[d], s = engineDeck(d); if (!D.info || !s) return;
  const [g, w, h] = sizeCanvas(D.over), info = D.info, X = (t) => (t / info.duration) * w;
  if (!D.overview || D.overview.width !== D.over.width) { // the still part is drawn once
    const c = (D.overview = new OffscreenCanvas(D.over.width, D.over.height)), o = c.getContext("2d");
    o.scale(devicePixelRatio, devicePixelRatio);
    const step = plan?.steps.find((p) => p.id === info.id), a = step ? step.s : info.slot[0], b = step ? step.e : info.slot[1];
    o.fillStyle = C.raise; o.fillRect(X(info.beats[a]), 0, X(info.beats[b]) - X(info.beats[a]), h);
    const n = D.peaks.length / 4, half = (h - 14) / 2;
    for (let px = 0; px < w; px++) {
      const from = Math.floor((px / w) * n), to = Math.max(Math.floor(((px + 1) / w) * n), from + 1), m = [0, 0, 0, 0];
      for (let i = from; i < to; i++) for (let k = 0; k < 4; k++) m[k] = Math.max(m[k], D.peaks[i * 4 + k]);
      const all = Math.min((Math.hypot(...m) / 330) * half, half), v = Math.min((m[0] / 330) * half, half);
      o.fillStyle = C.faint; o.fillRect(px, half - all, 1, all * 2);
      o.fillStyle = C.vocals; o.fillRect(px, half - v, 1, v * 2);
    }
    info.hook.forEach((v, k) => { o.globalAlpha = v * v; o.fillStyle = C.ink; o.fillRect(X(info.beats[k]), h - 12, X(info.beats[k + 1]) - X(info.beats[k]) + 0.5, 3); });
    o.globalAlpha = 1; o.font = "11px 'Roboto Condensed', sans-serif"; o.fillStyle = C.ink;
    info.cues.forEach((c, i) => { const x = X(posAt(info, c)); o.fillRect(x, 0, 1, h - 12); o.fillText(i + 1, x + 3, h - 0.5); });
  }
  g.drawImage(D.overview, 0, 0, w, h);
  const x = X(nowPos(d));
  g.fillStyle = C.bg; g.globalAlpha = 0.45; g.fillRect(0, 0, x, h - 12); g.globalAlpha = 1;
  g.fillStyle = C.ink; g.fillRect(x - 1, 0, 2, h);
}

const bins = new Uint8Array(spectrum.frequencyBinCount), scope = new Uint8Array(1024);
/** How loud the mix is now in `n` steps from 30 Hz to 16 kHz, each 0 to 1. */
function bands(n) {
  spectrum.getByteFrequencyData(bins);
  const bin = (i) => (30 * Math.pow(16000 / 30, i / n) * 4096) / SR;
  return Array.from({ length: n }, (_, i) => { let m = 0; for (let k = Math.floor(bin(i)), to = Math.max(Math.ceil(bin(i + 1)), k + 1); k < to; k++) m = Math.max(m, bins[k]); return m / 255; });
}
/** 128 points of the sound wave itself, -1 to 1, starting where it rises through zero so the picture stands still. */
function wavePoints() {
  spectrum.getByteTimeDomainData(scope);
  let a = 0; while (a < 500 && !(scope[a] < 128 && scope[a + 1] >= 128)) a++;
  return Array.from({ length: 128 }, (_, i) => scope[(a % 500) + i * 4] / 128 - 1);
}
function drawSpectrum() {
  const [g, w, h] = sizeCanvas($("spectrum"));
  const at = (hz) => (Math.log(hz / 30) / Math.log(16000 / 30)) * w;
  g.fillStyle = C.dim;
  bands(Math.floor(w / 5)).forEach((v, i) => { const y = v * (h - 2); g.fillRect(i * 5, h - y, 4, y); });
  g.fillStyle = C.faint; for (const hz of [200, 2500]) g.fillRect(at(hz), 0, 1, h); // where the EQ splits low, mid and high
}

function paintTop() {
  const on = djOn(), a = $("auto");
  a.textContent = preparing ? "Loading…" : on ? "Take over" : [0, 1].some((d) => engineDeck(d)?.playing) ? "Give to Auto DJ" : "Start Auto DJ";
  a.title = on ? "Turn Auto DJ off. The music carries on and every control is yours" : "Let automix play the set, moving these controls itself";
  a.disabled = preparing || !plan || st?.auto === "change"; $("mixnow").disabled = !on;
}

const press2 = (b, on) => { const v = String(!!on); if (b.getAttribute("aria-pressed") !== v) b.setAttribute("aria-pressed", v); };
const text = (e, t) => { if (e.textContent !== t) e.textContent = t; };
let frame = 0;
function draw() {
  requestAnimationFrame(draw);
  if (!st) return;
  frame++;
  drawWaves(); drawSpectrum(); drawMachine();
  const now = performance.now();
  for (const c of controls) {
    const d = c.d === null ? st : st.decks[c.d], v = d.par[c.k];
    c.wrap.classList.toggle("held", st.auto && c.d !== null && d.held.includes(c.k));
    if (now > c.until && Math.abs(v - c.input.value) > 0.004) { c.input.value = v; c.show(v); }
  }
  const lead = [0, 1].filter((d) => engineDeck(d).playing && decks[d].info).sort((a, b) => engineDeck(b).par.low * engineDeck(b).par.vol - engineDeck(a).par.low * engineDeck(a).par.vol)[0];
  const beat = lead === undefined ? -1 : (() => { const i = decks[lead].info, b = beatAt(i, nowPos(lead)), k = clamp(Math.floor(b), 0, i.phase.length - 1); return (((k - i.phase[k]) % 4) + 4) % 4; })();
  [...$("bar").children].forEach((e, i) => e.classList.toggle("on", i === beat));
  decks.master.style.transform = `scaleY(${1 - Math.min(Math.max(...st.level), 1)})`;
  for (const d of [0, 1]) decks[d].meter.style.transform = `scaleY(${1 - Math.min(engineDeck(d).level, 1)})`;
  if (frame % 2) { drawOverview(0); drawOverview(1); }
  if (frame % 6) return;
  text($("bpm"), st.bpm.toFixed(1)); press2($("pause"), st.frozen); paintTop();
  for (const d of [0, 1]) {
    const D = decks[d], s = engineDeck(d), I = D.info;
    press2(D.play, s.playing); text(D.play, s.playing ? "Stop" : "Play"); press2(D.syncBtn, s.sync); press2(D.lockBtn, s.keylock); press2(D.phonesBtn, s.cueOn);
    D.loops.forEach((b) => b.classList.toggle("on", !!s.loop && !s.slip && Math.abs(s.loop[1] - s.loop[0] - b.dataset.len) < 1e-6));
    D.back.hidden = !(djOn() && s.held.length);
    D.parts.forEach((b) => b.classList.toggle("on", !!I && STEMS.every((k, i) => (s.par[k] > 0.02) === !!b.on[i])));
    if (document.activeElement !== D.echoBeats && +D.echoBeats.value !== s.echoBeats) D.echoBeats.value = s.echoBeats;
    if (!I) continue;
    const rate = s.playing && s.sync ? (st.bpm * s.mul) / I.bpm : s.rate || 1, p = (rate - 1) * 100;
    if (now > (D.tempoUntil || 0)) D.tempo.value = p;
    text(D.tempoOut, `${p >= 0 ? "+" : ""}${p.toFixed(1)}%`); text(D.bpm, (I.bpm * rate).toFixed(1));
    text(D.keyOut, s.key ? `${s.key > 0 ? "+" : ""}${s.key} st` : "original");
    const pos = nowPos(d), k = beatAt(I, pos), step = plan?.steps.find((x) => x.id === I.id), left = step && djOn() && s.playing ? (clockAt(step.leave) - clockAt(st.beat)) : null;
    const facts = [["Key", shiftKey(I.key, s.key)], ["At", `${time(pos)} of ${time(I.duration)}`], ["Bar", String(Math.max(Math.floor((k - I.phase[0]) / 4) + 1, 1))], left !== null && left > 0 ? ["Hands over in", time(left)] : ["Song's own tempo", I.bpm.toFixed(1)]];
    const sig = facts.join(); if (D.sig !== sig) { D.sig = sig; D.facts.replaceChildren(...facts.map(([n, v]) => el("span", {}, n + " ", el("b", { textContent: v })))); }
    if (Math.abs(p) > 8.5 && s.playing) D.tempoOut.title = "More than 8% from its own speed: people will notice"; else D.tempoOut.title = "";
  }
  const on = louder(), other = on === undefined ? null : decks[1 - on].info;
  text($("into"), changing ? `Changing to ${decks[changing.to].info.title}…` : other ? `Mix into ${other.title}` : on === undefined ? "Mix into the other deck" : `Load the next song on deck ${"AB"[1 - on]}`);
  press2($("snapbtn"), st.snapBar);
  press2($("loopbtn"), st.decks[2].playing); text($("loopbtn"), st.decks[2].playing ? "Stop loop" : "Play loop");
  const n = $("now"); if (n) { n.hidden = !djOn(); if (djOn()) { const x = clockAt(st.beat) / clockAt(plan.steps.at(-1).leave); n.style.left = `${x * 100}%`; const view = n.parentElement.parentElement; if (frame % 120 === 0 && view.scrollWidth > view.clientWidth) view.scrollTo({ left: x * view.scrollWidth - view.clientWidth / 3 }); } }
  if (frame % 60 === 0) drawSongs();
}

// ---------- hands on the waveform, top bar, keyboard ----------

$("wave").onpointerdown = (e) => {
  const r = $("wave").getBoundingClientRect(), d = e.clientY - r.top > 4 * LANE + GAP / 2 ? 1 : 0;
  if (!decks[d].info || !st) return;
  const x0 = e.clientX, { pos, perSec } = view[d]; let moved = false;
  $("wave").setPointerCapture(e.pointerId);
  $("wave").onpointermove = (m) => { if (!moved && Math.abs(m.clientX - x0) < 3) return; moved = true; $("wave").className = "grab"; send("scrub", { d, pos: pos - (m.clientX - x0) / perSec }); };
  $("wave").onpointerup = $("wave").onpointercancel = () => { $("wave").onpointermove = $("wave").onpointerup = null; $("wave").className = ""; if (moved) send("scrub", { d, pos: null }); };
};
$("wave").onwheel = (e) => { e.preventDefault(); zoom = clamp(zoom * (e.deltaY > 0 ? 1.15 : 1 / 1.15), 6, 128); store.set("zoom", zoom); };

$("auto").onclick = () => { ctx.resume(); if (djOn()) { send("autoOff"); toast("Auto DJ is off: the decks are yours.", ["Give it back", () => resumeAuto().catch(oops)]); } else resumeAuto().catch(oops); };
$("mixnow").onclick = () => mixNow().catch(oops);
$("pause").onclick = () => send("freeze", { on: !st.frozen });
$("folder").onclick = () => { if (![0, 1].some((d) => engineDeck(d)?.playing) || confirm("Changing the folder stops the music. Go on?")) window.desktop?.pickFolder(); };
// ---------- adding songs from YouTube Music (ytmusic.py) ----------

let found = null, adds = new Map(), addTimer;
const addState = (s) => adds.get(s.id)?.state, addable = (s) => !s.why && !s.have && [undefined, "failed"].includes(addState(s));
const WHERE = { waiting: "Waiting", downloading: "Downloading", done: "Added" };
function drawFound() {
  for (const s of found?.songs || []) {
    const now = addState(s), text = s.why || (s.have ? "In your songs" : WHERE[now] || (now === "failed" ? "Try again" : "Add"));
    if (s.cell.dataset.text === text) continue;
    s.cell.dataset.text = text;
    s.cell.replaceChildren(addable(s) ? button(text, `${text}: ${s.title}`, () => addSongs([s])) : text);
    s.note.textContent = now === "failed" ? adds.get(s.id).why : s.artist;
  }
  const left = found?.name ? found.songs.filter(addable) : []; // a search shows versions to pick from, not a set to take whole
  $("ytall").hidden = left.length < 2; $("ytall").textContent = `Add all ${left.length}`;
  $("ytall").onclick = () => addSongs(left);
}
async function watchAdds() {
  clearTimeout(addTimer);
  try { adds = new Map((await (await api("/adding")).json()).map((a) => [a.id, a])); } catch (e) { return oops(e); }
  drawFound();
  const all = [...adds.values()], busy = all.filter((a) => a.state === "waiting" || a.state === "downloading").length;
  $("addsongs").textContent = busy ? `Adding ${busy}` : "Add songs";
  if (busy) addTimer = setTimeout(watchAdds, 1000);
}
async function addSongs(list) {
  try {
    await api("/add", { ids: list.map((s) => s.id) });
    $("ytsum").textContent = "You can close this. Each new song takes a few minutes to analyse before it can be mixed.";
  } catch (e) { $("ytsum").textContent = e.message; }
  watchAdds();
}
$("ytform").onsubmit = async (e) => {
  e.preventDefault();
  $("ytgo").disabled = true; $("ytsum").textContent = "Looking...";
  try {
    found = await (await api("/find", { q: $("ytq").value })).json();
    $("ytlist").replaceChildren(...found.songs.map((s) => {
      s.note = el("small", { textContent: s.artist }); s.cell = el("td");
      return el("tr", {}, el("td", { title: `${s.title}, ${s.artist}` }, s.title, s.note), el("td", { textContent: s.secs ? time(s.secs) : "" }), s.cell);
    }));
    $("ytsum").textContent = !found.songs.length ? "Nothing found." : !found.name ? "" : `${found.name}: ${found.songs.length} songs` + (found.more ? `, and ${found.more} more that aren't shown` : "");
    drawFound();
  } catch (err) { $("ytsum").textContent = err.message; }
  $("ytgo").disabled = false;
};
$("addsongs").onclick = () => { $("yt").showModal(); $("ytq").select(); watchAdds(); };
$("help").onclick = () => $("keys").showModal();
$("find").oninput = drawSongs;
$("export").onclick = async () => { try { await api("/export", plan.body); exporting = true; $("export").disabled = true; toast("Exporting in the background. You can keep playing."); setTimeout(poll, 300); } catch (e) { oops(e); } };

// ---------- song requests from phones ----------

let guests = { url: "", wifi: "", wishes: [] }, guestTimer, guestCall = 0, wishSig = "";
const playingNow = () => (djOn() ? plan.steps[stepNow()].title : louder() === undefined ? "" : decks[louder()].info.title);
const asker = (w) => { const named = w.names.filter(Boolean), n = w.names.length - 1; return (named[0] || "Someone") + (n ? ` and ${n} more` : ""); };
/** Tell the request page what is playing (and `m`: opened, closed, or an answer), and show what guests want. */
async function tellGuests(m = {}) {
  const mine = ++guestCall, on = louder();
  clearTimeout(guestTimer);
  try {
    const played = djOn() ? plan.steps.slice(0, stepNow() + 1).map((s) => s.id) : on === undefined ? [] : [engineDeck(on).id];
    const r = await (await api("/guests", { ...m, now: playingNow(), played })).json();
    if (mine !== guestCall) return;
    const fresh = r.wishes.filter((w) => w.state === "waiting" && !guests.wishes.some((o) => o.id === w.id));
    guests = r;
    if (fresh.length) toast(fresh.length > 1 ? `${fresh.length} new song requests.` : `${asker(fresh[0])} asked for ${fresh[0].title}.`, ["Show", () => $("wishes").scrollIntoView({ block: "center" })]);
    drawWishes();
  } catch (e) { if (Object.keys(m).length) oops(e); else console.error(e); }
  if (guests.url) guestTimer = setTimeout(tellGuests, 3000);
}
function drawWishes() {
  const rows = guests.wishes.filter((w) => w.state === "waiting").map((w) => ({ ...w, fit: fit(songs.find((s) => s.id === w.id) || {}) })), sig = JSON.stringify([rows, guests.url]);
  if (sig === wishSig) return;
  wishSig = sig;
  $("requests").textContent = rows.length ? `Requests ${rows.length}` : "Requests"; $("requests").classList.toggle("on", !!guests.url);
  $("wishes").hidden = !rows.length;
  $("wishes").replaceChildren(...rows.map((w) => el("div", { className: "wish" },
    el("span", { title: `${w.title}, asked for by ${w.names.filter(Boolean).join(", ") || "someone"}` }, w.title, el("small", { textContent: `${asker(w)} asked` + (w.fit === "no" ? ", doesn't fit what's playing" : w.fit ? `, fits now: ${w.fit}` : "") })),
    button("Play soon", `Play ${w.title} after this song and the requests before it`, () => { if (playNext(w.id, true)) tellGuests({ answer: w.id, state: "yes" }); }, { className: "main" }),
    button("No", `Turn down ${w.title}`, () => { tellGuests({ answer: w.id, state: "no" }); toast(`Turned down ${w.title}.`, ["Undo", () => tellGuests({ answer: w.id, state: "waiting" })]); }))));
  const open = !!guests.url;
  $("guestinfo").textContent = open ? `Guests on ${guests.wifi ? `the Wi-Fi “${guests.wifi}”` : "the same network"} can scan this. It's on the party screen too. Nothing joins the set until you say yes, above the song list.`
    : "Guests scan a code with their phone and ask for songs from this folder. You say yes or no to each one. They have to be on the same Wi-Fi as this computer.";
  $("guestway").hidden = !open; $("guesturl").textContent = guests.url;
  if (open) { $("guestcode").hidden = false; $("guestcode").src = "/qr.svg?" + guests.url; }
  $("guestgo").textContent = open ? "Stop requests" : "Take requests"; $("guestgo").title = open ? "Closes the page on every phone and clears the list" : "";
}
$("guestcode").onerror = () => ($("guestcode").hidden = true); // no QR program: the address still works
$("guestgo").onclick = async () => { $("guestgo").disabled = true; await tellGuests({ open: !guests.url }); $("guestgo").disabled = false; };
$("requests").onclick = () => { did.add("requests"); $("guests").showModal(); };

/** The lyrics around this moment, of the song whose singer is heard: two lines back, the one being sung, two ahead. */
function sungNow() {
  const voice = (d) => engineDeck(d).par.vocals * engineDeck(d).par.vol, d = [0, 1].filter((d) => engineDeck(d)?.playing && decks[d].info).sort((a, b) => voice(b) - voice(a))[0];
  if (d === undefined) return null;
  const { title, lines = [] } = decks[d].info, at = nowPos(d), n = lines.filter(([s]) => s <= at).length - 1;
  return { title, lines: lines.length ? [-2, -1, 0, 1, 2].map((k) => lines[n + k]?.slice(1)) : null }; // each [words, the same in English letters]
}

const channel = new BroadcastChannel("automix-show");
/** What the party screen needs, on every engine report so it keeps moving while this window is hidden: how loud each part is right now, the beat, and the titles. */
function tellScreen() {
  const levels = { vocals: 0, drums: 0, bass: 0, melody: 0 }, on = louder();
  for (const d of [0, 1]) {
    const s = engineDeck(d), D = decks[d]; if (!s.playing || !D.peaks || st.frozen) continue;
    const at = Math.floor((nowPos(d) * SR) / HOP) * 4;
    STEMS.forEach((k, i) => { levels[k] = Math.max(levels[k], ((Math.max(D.peaks[at + i] || 0, D.peaks[at + i - 4] || 0)) / 255) * s.par[k] * s.par.vol * (k === "bass" ? Math.min(s.par.low, 1) : 1)); });
  }
  const i = djOn() ? stepNow() : -1, next = i >= 0 ? plan.steps[i + 1] : changing ? decks[changing.to].info : null;
  channel.postMessage({ levels, bands: bands(40), wave: wavePoints(), beat: on === undefined ? null : beatAt(decks[on].info, nowPos(on)) - decks[on].info.phase[0], title: playingNow(), sung: sungNow(), ask: guests.url, wifi: guests.wifi,
    next: next?.title || "", left: next ? (i >= 0 ? clockAt(plan.steps[i].leave) - clockAt(st.beat) : 0) : null });
}
$("screen").onclick = () => { did.add("screen"); window.open("/show", "automix-show"); };

let recorder = null;
$("rec").onclick = () => {
  if (recorder) return recorder.stop();
  const tap = ctx.createMediaStreamDestination(), pad = (n) => String(n).padStart(2, "0"), t = new Date();
  const file = `live_${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}_${pad(t.getHours())}${pad(t.getMinutes())}${pad(t.getSeconds())}`;
  let queue = Promise.resolve();
  node.connect(tap, 0);
  recorder = new MediaRecorder(tap.stream, { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 320000 });
  recorder.ondataavailable = (e) => { queue = queue.then(() => e.data.size && api("/record/" + file, e.data)).catch((err) => toast(`A piece of the recording was not saved: ${err.message}`)); };
  recorder.onstop = async () => {
    recorder = null; press2($("rec"), false); node.disconnect(tap, 0);
    try { await queue; const r = await (await api(`/record/${file}/end`, new Blob([]))).json(); toast(`Saved ${r.file.split("/").pop()}`, ["Show file", () => window.desktop?.reveal(r.file)]); } catch (e) { oops(e); }
  };
  recorder.start(3000); press2($("rec"), true);
};

const KEYS = {};
for (const [d, map] of [[0, { q: "play", w: "cue", e: "loop", a: "back", s: "on", hot: "1234", mute: "zxcv" }], [1, { p: "play", o: "cue", i: "loop", k: "back", l: "on", hot: "7890", mute: "nm,." }]]) {
  const P = press(d), does = { play: P.play, cue: P.cue, loop: () => P.loop(4), back: () => P.jump(-4), on: () => P.jump(4) };
  for (const [k, v] of Object.entries(map)) if (does[v]) KEYS[k] = does[v];
  [...map.hot].forEach((k, i) => (KEYS[k] = (e) => P.hot(i, e.shiftKey)));
  [...map.mute].forEach((k, i) => (KEYS[k] = () => lanes[d][["vocals", "melody", "bass", "drums"][i]].click()));
}
addEventListener("keydown", (e) => {
  const t = e.target, typing = t.matches("input[type=search], select") || document.querySelector("dialog[open]");
  if (e.ctrlKey && e.key.toLowerCase() === "z" && !typing) { e.preventDefault(); $(e.shiftKey ? "redo" : "undo").click(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey || typing || !st) return;
  const onButton = t.matches("button"), range = t.matches("input[type=range]");
  if (e.key === " " && !onButton) { e.preventDefault(); $("pause").click(); }
  else if (e.key === "Enter" && !onButton) $("mixnow").click();
  else if (e.key === "?") $("help").click();
  else if (!range && ["ArrowLeft", "ArrowDown", "ArrowRight"].includes(e.key)) { e.preventDefault(); slide({ ArrowLeft: -1, ArrowDown: 0, ArrowRight: 1 }[e.key]); }
  else if (!e.repeat) KEYS[e.key.toLowerCase()]?.(e);
});
// after a click, give the keyboard back to the shortcuts
addEventListener("pointerup", () => setTimeout(() => { if (document.activeElement?.matches("button, input[type=range]")) document.activeElement.blur(); }));
addEventListener("resize", () => { drawSet(); drawInspect(); });

buildLanes(); buildMixer(); buildDeck(0); buildDeck(1); buildBeats(); drawSet(); drawWishes(); poll(); tellGuests(); draw();
const tour = startLessons({ $, el, button, store, toast, send, load, decks, did, louder, djOn, startAuto, picked: () => picked, plan: () => plan, state: () => st, deck: engineDeck, songs: () => songs, undo: () => history.length });
$("learn").onclick = tour.menu;
window.__automix = { tour, ctx, get st() { return st; }, get plan() { return plan; }, decks, send, startAuto, mixNow, resumeAuto }; // for checks from the outside
