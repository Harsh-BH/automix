"use strict";
// node app/test_engine.js: checks what the live engine actually sounds like, on made-up songs
const assert = require("assert");
const { Engine, Isolator, Sweep, SR, automation } = require("./engine.js");

/** A song with a click on every beat (in the drums), and a steady tone in the other stems. */
function song(id, bpm, secs, { lead = 0.5, tone = 0 } = {}) {
  const n = Math.round(secs * SR), pcm = new Int16Array(n * 8), beats = [];
  for (let t = lead; t < secs; t += 60 / bpm) beats.push(t);
  for (const b of beats) for (let i = 0; i < 300; i++) {
    const at = (Math.round(b * SR) + i) * 8, v = 20000 * Math.exp(-i / 60) * Math.sin(i * 0.4);
    if (at + 8 <= pcm.length) pcm[at + 2] = pcm[at + 3] = v;
  }
  if (tone) for (let i = 0; i < n; i++) for (const s of [0, 4, 6]) pcm[i * 8 + s] = pcm[i * 8 + s + 1] = 5000 * Math.sin((2 * Math.PI * tone * i) / SR);
  return { t: "load", id, pcm, beats, phase: beats.map(() => 0), bpm, gain: 0.7 };
}
function render(e, secs, each) {
  const n = Math.round((secs * SR) / 128), out = new Float32Array(n * 128), r = new Float32Array(128);
  for (let b = 0; b < n; b++) { if (each) each(b * 128 / SR); e.process(out.subarray(b * 128, b * 128 + 128), r); }
  return out;
}
/** Times of the clicks: first sample over the threshold after at least 100 ms without one. */
function clicks(x, thr = 0.08) {
  const at = []; let last = -1e9;
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > thr) { if (i - last > 0.1 * SR) at.push(i / SR); last = i; }
  return at;
}
const offBeat = (ts, period) => { const t0 = ts[0]; return Math.max(...ts.map((t) => { const d = (t - t0) / period; return Math.abs(d - Math.round(d)) * period; })); };

const tests = {
  eq_is_flat_and_kills() {
    const gain = (f, g) => {
      const iso = new Isolator(), L = new Float32Array(128), R = new Float32Array(128); let a = 0, b = 0;
      for (let k = 0; k < 400; k++) {
        for (let i = 0; i < 128; i++) L[i] = R[i] = Math.sin((2 * Math.PI * f * (k * 128 + i)) / SR);
        if (k > 200) for (const v of L) a += v * v;
        iso.run(L, R, 128, g, g);
        if (k > 200) for (const v of L) b += v * v;
      }
      return 10 * Math.log10(b / a + 1e-12);
    };
    const flat = { low: 1, mid: 1, high: 1 };
    for (const f of [40, 200, 500, 2500, 9000]) assert(Math.abs(gain(f, flat)) < 0.1, `${f} Hz is off by ${gain(f, flat)} dB`);
    assert(gain(60, { ...flat, low: 0 }) < -35 && gain(1000, { ...flat, low: 0 }) > -0.5);
    assert(gain(8000, { ...flat, high: 0 }) < -35 && gain(700, { ...flat, mid: 0 }) < -15);
    assert(Math.abs(Sweep.hz(Sweep.knob(700)) - 700) < 1);
  },
  synced_songs_beat_together() {
    const e = new Engine();
    e.msg({ ...song("a", 120, 40), d: 0 }); e.msg({ ...song("b", 126, 40, { lead: 0.83 }), d: 1 });
    e.msg({ t: "play", d: 0 });
    render(e, 3.21);
    e.msg({ t: "play", d: 1 }); // pressed at a sloppy moment
    e.msg({ t: "tempo", d: 0, rate: 1.04 });
    render(e, 1);
    e.msg({ t: "set", d: 1, k: "vol", v: 0 }); render(e, 0.2);
    const t0 = e.beat, a = clicks(render(e, 10)), beatA = a.map((t) => t0 + t * e.bpm / 60);
    e.msg({ t: "set", d: 1, k: "vol", v: 1 }); e.msg({ t: "set", d: 0, k: "vol", v: 0 }); render(e, 0.2);
    const t1 = e.beat, b = clicks(render(e, 10)), beatB = b.map((t) => t1 + t * e.bpm / 60);
    const miss = [...beatA, ...beatB].map((x) => Math.abs(x - Math.round(x)) * 60 / e.bpm * 1000);
    assert(a.length > 18 && b.length > 18 && Math.max(...miss) < 5, `worst beat is ${Math.max(...miss)} ms off, ${a.length}/${b.length}`);
  },
  stretching_keeps_pitch_and_has_no_holes() {
    const e = new Engine();
    e.msg({ ...song("a", 120, 30, { tone: 220 }), d: 0 });
    e.msg({ t: "set", d: 0, k: "drums", v: 0 });
    e.msg({ t: "play", d: 0 }); e.msg({ t: "tempo", d: 0, rate: 1.07 });
    render(e, 0.5);
    const x = render(e, 8);
    let ups = 0, jump = 0;
    for (let i = 1; i < x.length; i++) { if (x[i - 1] < 0 && x[i] >= 0) ups++; jump = Math.max(jump, Math.abs(x[i] - x[i - 1])); }
    assert(Math.abs(ups / 8 - 220) < 2, `pitch went to ${ups / 8} Hz`);
    const lv = []; for (let i = 0; i + 1024 < x.length; i += 1024) { let s = 0; for (let j = 0; j < 1024; j++) s += x[i + j] ** 2; lv.push(Math.sqrt(s / 1024)); }
    assert(Math.min(...lv) > 0.85 * Math.max(...lv), "level dips where the song is corrected");
    assert(jump < x.reduce((a, v) => Math.max(a, v), 0) * 0.05, "clicks");
  },
  loops_jumps_and_rolls_stay_on_the_clock() {
    const e = new Engine();
    e.msg({ ...song("a", 100, 60), d: 0 });
    e.msg({ t: "play", d: 0 });
    let did = 0;
    const x = render(e, 20, (t) => {
      if (t > 3 && did === 0) { e.msg({ t: "loop", d: 0, len: 4 }); did++; }
      if (t > 9 && did === 1) { assert(e.decks[0].beat < 10); e.msg({ t: "loop", d: 0, len: 0 }); did++; }
      if (t > 11 && did === 2) { e.msg({ t: "jump", d: 0, beats: 16 }); did++; }
      if (t > 13 && did === 3) { e.msg({ t: "loop", d: 0, len: 1, slip: true }); did++; }
      if (t > 16 && did === 4) { e.msg({ t: "loop", d: 0, len: 0 }); did++; }
    });
    const c = clicks(x);
    assert(c.length >= 32 && offBeat(c, 0.6) < 0.004, `${c.length} clicks, ${offBeat(c, 0.6)} s off`);
    assert(Math.abs(e.decks[0].off % 1) < 1e-9);
  },
  drum_loop_joins_on_the_bar() {
    const e = new Engine(), a = song("a", 120, 40), l = song("loop", 125, 4.5, { lead: 0.01 });
    a.phase = a.phase.map(() => 2); // bars start on beats 2, 6, 10...
    e.msg({ ...a, d: 0 }); e.msg({ ...l, d: 2 });
    e.msg({ t: "play", d: 0 }); render(e, 3.3); e.msg({ t: "play", d: 2 }); render(e, 7);
    const diff = (((e.decks[0].beat - 2 - e.decks[2].beat) % 4) + 4) % 4;
    assert(Math.min(diff, 4 - diff) < 0.02, `loop is ${diff} beats off the bar`);
  },
  snap_lines_up_the_bars() {
    for (const [press, on] of [[2.1, true], [3.4, true], [2.6, false]]) {
      const e = new Engine(), a = song("a", 120, 40), b = song("b", 122, 40);
      a.phase = a.phase.map(() => 1); b.phase = b.phase.map(() => 3);
      e.msg({ ...a, d: 0 }); e.msg({ ...b, d: 1, cue: 3 }); e.msg({ t: "snap", on });
      e.msg({ t: "play", d: 0 }); render(e, press); e.msg({ t: "play", d: 1 }); render(e, 5);
      const off = () => { const x = (((e.decks[0].beat - 1 - (e.decks[1].beat - 3)) % 4) + 4) % 4; return Math.min(x, 4 - x); };
      assert(on ? off() < 0.01 : Math.abs(off() % 1) < 0.01, `pressed at ${press}: bars ${off()} beats apart`);
      if (on) { e.msg({ t: "go", d: 1, beat: 22 }); render(e, 0.1); assert(off() < 0.01, "a cue jump left the bar"); }
    }
  },
  brake_and_reverse_land_back_in_time() {
    for (const sync of [true, false]) {
      const e = new Engine(); e.msg({ ...song("a", 120, 40), d: 0 }); e.msg({ t: "sync", d: 0, on: sync }); e.msg({ t: "play", d: 0 });
      render(e, 5); const before = e.decks[0].ideal;
      e.msg({ t: "trick", d: 0, kind: "reverse" }); render(e, 1); assert(e.decks[0].ideal < before - 0.9 * SR, "it did not play backwards");
      e.msg({ t: "trick", d: 0, kind: null }); render(e, 0.5);
      assert(Math.abs(e.decks[0].ideal - before - 1.5 * SR) < 300, `${(e.decks[0].ideal - before) / SR} s on after 1.5 s`);
      e.msg({ t: "trick", d: 0, kind: "brake" }); render(e, 1);
      assert(Math.max(...render(e, 0.3).map(Math.abs)) < 1e-3, "a stopped record is silent");
      e.msg({ t: "trick", d: 0, kind: null }); const c = clicks(render(e, 4)); assert(c.length >= 7 && offBeat(c, 0.5) < 0.004);
    }
  },
  gate_chops_and_flanger_stays_in_range() {
    const e = new Engine(); e.msg({ ...song("a", 120, 30, { tone: 220 }), d: 0 }); e.msg({ t: "play", d: 0 }); render(e, 1);
    const level = (x) => { const o = []; for (let i = 0; i + 256 < x.length; i += 256) o.push(Math.max(...x.subarray(i, i + 256).map(Math.abs))); return o; };
    e.msg({ t: "set", d: 0, k: "gate", v: true }); render(e, 0.2); const g = level(render(e, 2));
    assert(Math.min(...g) < 0.03 && Math.max(...g) > 0.2, "the gate does not chop");
    e.msg({ t: "set", d: 0, k: "gate", v: false }); e.msg({ t: "set", d: 0, k: "flange", v: true }); render(e, 0.2);
    const f = level(render(e, 4)); assert(Math.max(...f) < 0.89 && Math.min(...f) > 0.02 && f.every(Number.isFinite));
  },
  drum_machine_keeps_the_bar_and_swings() {
    const at = (e, secs) => clicks(render(e, secs), 0.05), tick = Float32Array.from({ length: 200 }, (_, i) => Math.exp(-i / 30));
    const e = new Engine(); e.msg({ t: "pads", pads: { kick: tick } });
    const a = song("a", 120, 40); a.phase = a.phase.map(() => 2);
    e.msg({ ...a, d: 0 }); e.msg({ t: "set", d: 0, k: "vol", v: 0 }); e.msg({ t: "play", d: 0 }); render(e, 3.3);
    e.msg({ t: "seq", seq: { on: true, rows: { kick: [1, ...Array(15).fill(0)] } } });
    const t0 = e.beat, c = at(e, 9).map((t) => t0 + t * 2), bar = e.decks[0].off; // clock beats of the hits
    assert(c.length >= 4 && c.every((b) => { const x = (((b + bar - 2) % 4) + 4) % 4; return Math.min(x, 4 - x) < 0.02; }), `hits on ${c.map((b) => (b + bar - 2) % 4)}`);
    e.msg({ t: "seq", seq: { rows: { kick: Array.from({ length: 16 }, (_, i) => +(i % 2 === 0)) }, swing: 1, unit: 2 } });
    const s = at(e, 6), gaps = s.slice(1).map((t, i) => t - s[i]);
    assert(gaps.slice(2).every((g) => Math.min(Math.abs(g - 1 / 3), Math.abs(g - 1 / 6)) < 0.006), `gaps ${gaps.slice(0, 5)}`);
  },
  one_button_change_keeps_playing_and_hands_over() {
    const said = [], e = new Engine((m) => said.push(m.t));
    e.msg({ ...song("a", 120, 60), d: 0 }); e.msg({ ...song("b", 124, 60), d: 1 });
    e.msg({ t: "play", d: 0 }); render(e, 6.03);
    e.msg({ t: "set", d: 0, k: "melody", v: 0.5 }); render(e, 0.1);
    const src = e.decks[0].beat, s = Math.floor(src / 4) * 4, st = (o) => ({ shift: 0, gain: 0.7, tail: 16, lead: 16, clash: false, clash_out: false, layer: null, ...o });
    const was = e.decks[0].ideal;
    e.msg({ t: "auto", change: true, side: 0, keep: [0], spb: Array(90).fill(0.5), steps: [
      st({ id: "a", in: "stay", out: "blend", start: 0, take: 0, leave: 24, s: s - 0.04, pieces: [[s - 0.04, s + 40]] }), // 0.04: the window's stale idea of where it is
      st({ id: "b", in: "blend", out: "stay", start: 8, take: 24, leave: Infinity, s: 32, pieces: [[16, Infinity]] })] });
    render(e, 0.05); assert(Math.abs(e.decks[0].ideal - was - 0.05 * SR) < 200, "the playing song jumped");
    assert(Math.abs(e.decks[0].par.melody - 0.5) < 1e-6, "the user's own setting was lost");
    render(e, 8); assert(e.decks[1].playing && e.decks[1].par.low === 0 && e.decks[0].par.low === 1);
    render(e, 14); assert(said.includes("changed") && !e.auto && e.decks[1].playing && !e.decks[0].playing && e.decks[1].par.low === 1);
    const p = e.decks[1].beat; render(e, 1); assert(Math.abs(e.decks[1].beat - p - 2) < 0.02);
    const k = e.decks[0].par; assert(k.low === 1 && k.drums === 1 && k.melody === 0.5 && k.echo === 0 && k.vol === 1, `the next song on A would start with ${JSON.stringify(k)}`);
  },
  fades_match_automix_py() { // LEAD = 16 beats into a blend, PHRASE = 32 into a mashup; an export must sound like the app
    const at = (kind, u) => automation({ in: kind, out: "last", take: 100, leave: 300, clash: false }, u), is = (a, b) => assert(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);
    is(at("blend", 84).drums, 0); is(at("blend", 84).melody, 0); is(at("blend", 92).drums, 0.8); is(at("blend", 96).melody, 0.7); is(at("blend", 99.8).bass, 0); is(at("blend", 101).low, 1);
    is(at("mashup", 67.7).vocals, 0); is(at("mashup", 68).vocals, 1); is(at("mashup", 99).drums, 0);
    const sung = (kin, out, u) => automation({ in: kin, out, take: 100, leave: 300, tail: 32, clash: false, sing_in: -2, sing_out: out === "blend" ? 2 : -1 }, u).vocals; // a line that starts before its song's bar, or runs past the end
    is(sung("blend", "last", 97.75), 0); is(sung("blend", "last", 98), 1); is(sung("mashup", "last", 65.75), 0); is(sung("mashup", "last", 66), 1); is(sung("build", "last", 97.9), 0); is(sung("build", "last", 98), 1);
    is(at("build", 99.9).melody, 0); is(at("build", 99.9).low, 0); is(at("build", 100).drums, 1); is(sung("first", "blend", 301.7), 1); is(sung("first", "blend", 302.5), 0); is(sung("first", "mashup", 266.7), 1); is(sung("first", "mashup", 267.3), 0);
  },
  auto_dj_plays_a_plan_and_lets_go() {
    const said = [], e = new Engine((m) => said.push(m.t));
    const st = (o) => ({ shift: 0, gain: 0.7, tail: 16, clash: false, clash_out: false, layer: null, ...o });
    const steps = [
      st({ id: "a", in: "first", out: "blend", start: 0, take: 8, leave: 40, pieces: [[0, 56]] }),
      st({ id: "b", in: "blend", out: "build", start: 8, take: 40, leave: 96, pieces: [[4, 60], ...Array(8).fill([56, 60])] }),
      st({ id: "c", in: "build", out: "last", start: 96, take: 96, leave: 112, pieces: [[8, 20]] }),
    ];
    e.msg({ ...song("a", 120, 40), d: 0 }); e.msg({ ...song("b", 124, 60), d: 1 });
    e.msg({ t: "auto", steps, spb: Array(200).fill(0.5), beat: 0 });
    let loaded = false;
    const seen = [], x = render(e, 58, (t) => {
      const [a, b] = e.decks;
      if (Math.abs(t - 15) < 0.0015) seen.push([a.par.low, b.par.low]);
      if (Math.abs(t - 25) < 0.0015) seen.push([a.par.low, b.par.low]);
      if (t > 30 && !loaded) { loaded = true; e.msg({ ...song("c", 118, 30), d: 0 }); }
      if (Math.abs(t - 35) < 0.0015) e.msg({ t: "set", d: 1, k: "high", v: 0.2, user: true });
      if (Math.abs(t - 46) < 0.0015) seen.push([b.par.high, b.par.filter > 0.4]);
    });
    const deduped = seen.filter((v, i) => !i || v.join() !== seen[i - 1].join());
    assert.deepStrictEqual(deduped.map((v) => v.map((n) => +(+n).toFixed(3))), [[1, 0], [0, 1], [0.2, 1]], JSON.stringify(deduped)); // one bass at a time; the grabbed knob stays
    assert(said.includes("autoEnd") && said.filter((t) => t === "free").length === 3 && !e.auto);
    const c = clicks(x.subarray(0, 40 * SR));
    assert(offBeat(c, 0.5) < 0.006, `${offBeat(c, 0.5)} s off`);
    e.msg({ t: "auto", steps, spb: Array(200).fill(0.5), beat: 8 }); render(e, 0.1);
    e.msg({ t: "jump", d: 0, beats: 4 });
    assert(!e.auto && said.includes("takeover"));
  },
};

const only = process.argv[2];
for (const [name, fn] of Object.entries(tests)) if (!only || only === name) { const t = Date.now(); fn(); console.log("ok", name, Date.now() - t, "ms"); }
