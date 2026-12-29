"use strict";
// The live sound engine: two decks and a drum-loop deck on one shared beat clock. Runs in the audio thread
// (AudioWorklet) and in plain node for test_engine.js. Auto DJ moves the same parameters the on-screen controls do.

const SR = 44100;
const FADE = 441; // samples of crossfade when the play position is corrected
const SEEK = 353; // how far (8 ms) a correction may move to find a matching waveform
const PRE = 0.01; // seconds kept before a beat when jumping, so the kick's attack survives (same as automix.py)
const STEM_SCALE = 1 / 32767 / 0.7; // server.py stores stems at 0.7 so peaks above full scale survive 16 bits
const STEMS = ["vocals", "drums", "bass", "melody"]; // channel pairs 0-7 of a song's audio
const NEUTRAL = { vocals: 1, drums: 1, bass: 1, melody: 1, low: 1, mid: 1, high: 1, filter: 0, echo: 0, reverb: 0, vol: 1 };
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

// ---------- filters ----------

function biquad(type, f, q = Math.SQRT1_2) { // RBJ cookbook
  const w = (2 * Math.PI * f) / SR, c = Math.cos(w), al = Math.sin(w) / 2 / q, a0 = 1 + al;
  const b = { low: [(1 - c) / 2, 1 - c, (1 - c) / 2], high: [(1 + c) / 2, -1 - c, (1 + c) / 2], all: [1 - al, -2 * c, 1 + al] }[type];
  return { b0: b[0] / a0, b1: b[1] / a0, b2: b[2] / a0, a1: (-2 * c) / a0, a2: (1 - al) / a0, z: new Float64Array(4) };
}

function run(q, L, R, n) {
  const { b0, b1, b2, a1, a2, z } = q;
  for (let ch = 0; ch < 2; ch++) {
    const x = ch ? R : L;
    let z1 = z[2 * ch], z2 = z[2 * ch + 1];
    for (let i = 0; i < n; i++) {
      const v = x[i], y = b0 * v + z1;
      z1 = b1 * v - a1 * y + z2;
      z2 = b2 * v - a2 * y;
      x[i] = y;
    }
    z[2 * ch] = Math.abs(z1) < 1e-20 ? 0 : z1; // denormals are slow
    z[2 * ch + 1] = Math.abs(z2) < 1e-20 ? 0 : z2;
  }
}

/** DJ isolator: Linkwitz-Riley crossovers at 200 Hz and 2.5 kHz. Every band can be killed; all at 1 is flat. */
class Isolator {
  constructor() {
    this.low = [biquad("low", 200), biquad("low", 200), biquad("all", 2500)]; // the allpass matches the mid/high split's phase
    this.rest = [biquad("high", 200), biquad("high", 200)];
    this.mid = [biquad("low", 2500), biquad("low", 2500)];
    this.high = [biquad("high", 2500), biquad("high", 2500)];
    this.buf = Array.from({ length: 4 }, () => new Float32Array(128));
  }
  run(L, R, n, from, to) {
    const [lL, lR, hL, hR] = this.buf;
    lL.set(L); lR.set(R);
    for (const q of this.low) run(q, lL, lR, n);
    for (const q of this.rest) run(q, L, R, n);
    hL.set(L); hR.set(R);
    for (const q of this.mid) run(q, L, R, n);
    for (const q of this.high) run(q, hL, hR, n);
    for (let i = 0; i < n; i++) {
      const t = (i + 1) / n;
      const gl = from.low + (to.low - from.low) * t, gm = from.mid + (to.mid - from.mid) * t, gh = from.high + (to.high - from.high) * t;
      L[i] = lL[i] * gl + L[i] * gm + hL[i] * gh;
      R[i] = lR[i] * gl + R[i] * gm + hR[i] * gh;
    }
  }
}

/** One-knob filter: left closes a low-pass, right opens a high-pass (24 dB/oct, stable while it moves). */
class Sweep {
  constructor() { this.z = new Float64Array(8); }
  static hz(v) { return v < 0 ? 18000 * Math.pow(80 / 18000, -v) : 20 * Math.pow(450, v); }
  static knob(hz) { return Math.log(hz / 20) / Math.log(450); }
  run(L, R, n, v) {
    const wet = clamp(Math.abs(v) * 25, 0, 1);
    if (!wet) return this.z.fill(0);
    const g = Math.tan((Math.PI * clamp(Sweep.hz(v), 20, 18000)) / SR), z = this.z;
    for (let stage = 0; stage < 2; stage++) {
      const k = stage ? 0.9 : 1.6, a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
      for (let ch = 0; ch < 2; ch++) {
        const x = ch ? R : L, o = 4 * stage + 2 * ch;
        let s1 = z[o], s2 = z[o + 1];
        for (let i = 0; i < n; i++) {
          const v3 = x[i] - s2, v1 = a1 * s1 + a2 * v3, v2 = s2 + a2 * s1 + a3 * v3;
          s1 = 2 * v1 - s1;
          s2 = 2 * v2 - s2;
          x[i] += wet * ((v < 0 ? v2 : x[i] - k * v1 - v2) - x[i]);
        }
        z[o] = s1; z[o + 1] = s2;
      }
    }
  }
}

/** Beat-timed echo. It is fed after the channel fader, so pulling the fader down leaves the tail ringing. */
class Echo {
  constructor() {
    this.line = [new Float32Array(4 * SR), new Float32Array(4 * SR)];
    this.w = 0; this.d = SR / 2; this.lp = [0, 0]; this.quiet = 1e9;
  }
  clear() { this.line[0].fill(0); this.line[1].fill(0); this.quiet = 1e9; }
  run(L, R, n, s0, s1, delay, outL, outR) {
    if (s0 || s1) this.quiet = 0;
    else if ((this.quiet += n) > 12 * SR) return; // nothing left to hear
    delay = clamp(delay, 200, 4 * SR - 200);
    const N = 4 * SR, step = Math.abs(delay - this.d) > SR / 8 ? ((this.d = delay), 0) : ((delay - this.d) * 0.05) / n;
    for (let i = 0; i < n; i++) {
      this.d += step;
      let r = this.w - this.d; if (r < 0) r += N;
      const j = r | 0, f = r - j, k = j + 1 === N ? 0 : j + 1, send = s0 + ((s1 - s0) * i) / n;
      for (let ch = 0; ch < 2; ch++) {
        const b = this.line[ch], y = 0.62 * (b[j] + f * (b[k] - b[j])), x = (ch ? R : L)[i] * send + y;
        this.lp[ch] += 0.021 * (x - this.lp[ch]); // the bass stays out of the echo (150 Hz)
        b[this.w] = x - this.lp[ch];
        (ch ? outR : outL)[i] += y;
      }
      if (++this.w === N) this.w = 0;
    }
  }
}

class Flanger { // a copy a few ms late, drifting back and forth once every 8 beats
  constructor() { this.line = [new Float32Array(512), new Float32Array(512)]; this.w = 0; this.wet = 0; }
  run(L, R, n, on, beat) {
    if (!on && this.wet < 1e-4) { this.wet = 0; return; }
    const d = 20 + 190 * (0.5 - 0.5 * Math.cos((beat / 8) * 2 * Math.PI));
    this.d ??= d;
    const step = (d - this.d) / n;
    for (let i = 0; i < n; i++) {
      this.wet += ((on ? 0.8 : 0) - this.wet) * 0.002; this.d += step;
      const r = this.w - this.d + 512, j = Math.floor(r), f = r - j;
      for (let ch = 0; ch < 2; ch++) {
        const x = ch ? R : L, b = this.line[ch], y = b[j & 511] + f * (b[(j + 1) & 511] - b[j & 511]);
        b[this.w] = x[i] + 0.55 * this.wet * y;
        x[i] = (x[i] + this.wet * y) / (1 + 0.5 * this.wet);
      }
      this.w = (this.w + 1) & 511;
    }
  }
}

class Reverb { // Freeverb with half the combs
  constructor() {
    this.combs = [0, 23].map((s) => [1116, 1277, 1422, 1557].map((n) => ({ b: new Float32Array(n + s), i: 0, lp: 0 })));
    this.aps = [0, 23].map((s) => [556, 341].map((n) => ({ b: new Float32Array(n + s), i: 0 })));
  }
  run(inL, inR, n, outL, outR) {
    for (let ch = 0; ch < 2; ch++) {
      const out = ch ? outR : outL;
      for (let i = 0; i < n; i++) {
        const x = (inL[i] + inR[i]) * 0.06;
        let y = 0;
        for (const c of this.combs[ch]) {
          const v = c.b[c.i];
          c.lp = v * 0.75 + c.lp * 0.25;
          c.b[c.i] = x + c.lp * 0.86 + 1e-20;
          if (++c.i === c.b.length) c.i = 0;
          y += v;
        }
        for (const a of this.aps[ch]) {
          const v = a.b[a.i];
          a.b[a.i] = y + v * 0.5;
          if (++a.i === a.b.length) a.i = 0;
          y = v - y;
        }
        out[i] += y;
      }
    }
  }
}

// ---------- a deck ----------

class Deck {
  constructor(eng) {
    this.eng = eng;
    this.eq = new Isolator(); this.sweep = new Sweep(); this.echo = new Echo(); this.flanger = new Flanger();
    this.L = new Float32Array(128); this.R = new Float32Array(128);
    this.par = { ...NEUTRAL }; this.cur = { ...NEUTRAL };
    this.held = new Set(); // controls the user has grabbed: Auto DJ leaves these alone until the deck's next song
    this.id = null; this.pcm = null; this.frames = 0; this.beats = new Float64Array([0, SR / 2]); this.phase = [0, 0];
    this.sync = true; this.keylock = true; this.key = 0; this.rate = 1; this.cueOn = false; this.echoBeats = 0.5; this.gain = 1; this.gate = false; this.flange = false; this.open = 1;
    this.reset();
  }

  reset() {
    Object.assign(this, { playing: false, amp: 0, ideal: 0, p: 0, old: 0, oldStep: 1, fade: 0, fadeLen: FADE, jumped: true, off: 0, mul: 1,
      nud: 0, loop: null, slip: null, scrub: null, cue: 0, after: null, ratio: 1, makeup: 1, boost: 0, ms: 0, level: 0, half: 0, trick: null, rest: null });
  }

  load(m) {
    const spent = this.pcm;
    this.reset();
    this.id = m.id; this.pcm = m.pcm; this.frames = m.pcm.length >> 3;
    this.beats = Float64Array.from(m.beats, (b) => b * SR);
    this.phase = m.phase; this.bpm = m.bpm; this.gain = m.gain;
    this.par = { ...NEUTRAL, vol: m.vol ?? 1 }; this.held.clear(); this.key = 0; this.rate = 1; this.echoBeats = 0.5;
    this.cue = this.ideal = this.p = clamp(this.posAt(m.cue ?? 0), 0, this.frames);
    return spent;
  }

  posAt(b) {
    const g = this.beats, i = clamp(Math.floor(b), 0, g.length - 2);
    return g[i] + (b - i) * (g[i + 1] - g[i]);
  }
  beatAt(p) {
    const g = this.beats;
    let lo = 0, hi = g.length - 2;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (g[m] <= p) lo = m; else hi = m - 1; }
    return lo + (p - g[lo]) / (g[lo + 1] - g[lo]);
  }
  get beat() { return this.sync && this.playing ? this.eng.beat * this.mul + this.off + this.nud : this.beatAt(this.ideal); }

  /** Which beat (0-3) starts the bar around beat b. */
  bar(b) { return this.phase[clamp(Math.floor(b), 0, this.phase.length - 1)] || 0; }
  /** The other song deck, if it plays. */
  partner() { return this.eng.decks.find((d, i) => i < 2 && d !== this && d.playing); }
  /** Clock offset that plays beat b about now, in time: on the partner's bars when snap is on, else on its beats. */
  fit(b) {
    const raw = b - this.eng.beat * this.mul, p = this.partner();
    if (!this.eng.snapBar || this.mul !== 1 || (p && (!p.sync || p.mul !== 1))) return Math.round(raw);
    const want = (p ? Math.round(p.off) - p.bar(p.beat) : 0) + this.bar(b);
    return want + 4 * Math.round((raw - want) / 4);
  }

  /** Lock onto the shared clock. With nothing else playing, the clock moves to this song instead. */
  lock() {
    const b = this.beatAt(this.ideal), e = this.eng;
    if (e.decks.some((d) => d !== this && d.playing) || (e.seq.on && Math.abs(Math.log(e.bpm / this.bpm)) < 0.1)) {
      this.mul = [1, 0.5, 2].reduce((a, m) => (Math.abs(Math.log((e.bpm * m) / this.bpm)) < Math.abs(Math.log((e.bpm * a) / this.bpm)) - 1e-6 ? m : a));
      this.off = this.fit(b);
      this.jumped = true;
    } else {
      this.mul = 1; this.off = this.bar(b);
      e.beat = b - this.off; e.bpm = this.bpm * this.rate; // so beat 0, 4, 8... of the clock is a bar line
    }
    this.nud = 0;
  }
  /** After an automatic change the knobs of the finished song go back, or the next song here would start without its bass. */
  settle() {
    if (!this.rest) return;
    this.par = { ...this.rest }; this.cur = { ...this.rest }; this.rest = null; this.held.clear();
  }
  play() {
    if (!this.pcm || this.playing) return;
    this.settle();
    if (this.after !== null) { this.ideal = this.after; this.after = null; this.jumped = true; }
    if (this.sync) this.lock();
    const lead = this.partner();
    if (this === this.eng.decks[2] && lead) { // the drum loop joins in time with the bars of the song that plays
      const b = lead.beat, into = (((b - lead.bar(b)) % 8) + 8) % 8;
      this.mul = lead.mul; this.off = Math.round(into - this.eng.beat * this.mul); this.loop = [0, 8];
    }
    this.playing = true;
  }
  stop(then = null) { // the 5 ms fade in render() finishes first
    if (this.playing) this.ideal = this.posAt(this.beat);
    this.playing = false; this.loop = this.slip = this.trick = null; this.after = then;
    if (!this.amp && then !== null) { this.ideal = then; this.after = null; this.jumped = true; }
  }
  /** Jump to a beat. A playing synced deck lands on the nearest spot that stays on the clock. */
  go(b) {
    if (this.playing && this.sync) this.off = this.fit(b);
    else { this.ideal = clamp(this.posAt(b), 0, this.frames); if (!this.playing) this.after = null; }
    this.jumped = true;
  }
  setLoop(len, slip) {
    if (!len) {
      if (this.slip !== null) { if (this.sync) this.off = this.slip; else this.ideal = this.posAt(this.beatAt(this.ideal) + this.slip); this.jumped = true; }
      else if (this.sync && this.off % 1) { this.off = Math.round(this.off); this.jumped = true; }
      this.loop = this.slip = null;
      return;
    }
    const a = this.loop ? this.loop[0] : Math.floor(this.beat / Math.min(len, 1) + 0.02) * Math.min(len, 1);
    if (slip && this.slip === null) this.slip = this.sync ? this.off : 0;
    this.loop = [a, a + len];
  }
  setTrick(kind) {
    if (kind && this.playing && this.scrub === null) {
      if (!this.trick) this.trick = { ghost: this.ideal, rate: this.ratio || 1 };
      Object.assign(this.trick, { kind, t: 0 });
    } else if (this.trick) { if (!this.sync) this.ideal = this.trick.ghost; this.trick = null; this.jumped = true; }
  }
  setSync(on) {
    if (on === this.sync) return;
    if (this.playing) this.ideal = this.posAt(this.beat);
    this.rate = this.playing ? this.ratio : this.rate;
    this.sync = on;
    if (on && this.playing) this.lock();
  }

  /** One stereo frame at a fractional position, stems weighted by g. */
  read(p, g) {
    const i = Math.floor(p), f = p - i, x = this.pcm;
    let l = 0, r = 0;
    if (i >= 1 && i < this.frames - 2) {
      let o = i * 8;
      if (f < 1e-6) for (let s = 0; s < 4; s++, o += 2) { l += x[o] * g[s]; r += x[o + 1] * g[s]; }
      else {
        const c0 = f * (-0.5 + f * (1 - 0.5 * f)), c1 = 1 + f * f * (1.5 * f - 2.5), c2 = f * (0.5 + f * (2 - 1.5 * f)), c3 = f * f * (0.5 * f - 0.5);
        for (let s = 0; s < 4; s++, o += 2) {
          l += g[s] * (c0 * x[o - 8] + c1 * x[o] + c2 * x[o + 8] + c3 * x[o + 16]);
          r += g[s] * (c0 * x[o - 7] + c1 * x[o + 1] + c2 * x[o + 9] + c3 * x[o + 17]);
        }
      }
    }
    this.l = l; this.r = r;
  }
  mono(p, g) {
    const o = Math.round(p) * 8, x = this.pcm;
    if (o < 0 || o + 8 > x.length) return 0;
    return g[0] * (x[o] + x[o + 1]) + g[1] * (x[o + 2] + x[o + 3]) + g[2] * (x[o + 4] + x[o + 5]) + g[3] * (x[o + 6] + x[o + 7]);
  }

  /** Near `target`, where does the song sound most like what would play next from p? (WSOLA) */
  match(p, target, step, g) {
    const N = 110, ref = new Float32Array(N), cand = new Float32Array(2 * SEEK / 4 + N + 2);
    for (let i = 0; i < N; i++) ref[i] = this.mono(p + 4 * i * step, g);
    for (let i = 0; i < cand.length; i++) cand[i] = this.mono(target - SEEK + 4 * i * step, g);
    let best = -9, at = 0, xx = 1e-3;
    for (const v of ref) xx += v * v;
    xx = Math.sqrt(xx);
    for (let k = 0; k * 4 <= 2 * SEEK; k++) {
      let xy = 0, yy = 1e-3;
      for (let i = 0; i < N; i++) { xy += ref[i] * cand[k + i]; yy += cand[k + i] * cand[k + i]; }
      const d = (4 * k * step - SEEK) / SEEK, score = xy / Math.sqrt(yy) / xx - 0.35 * d * d; // prefer staying on time
      if (score > best) { best = score; at = 4 * k * step - SEEK; }
    }
    best = -9;
    let fine = at;
    for (let d = at - 3; d <= at + 3; d++) {
      let xy = 0, yy = 1e-3;
      for (let i = 0; i < N; i++) { const v = this.mono(target + d + 4 * i * step, g); xy += ref[i] * v; yy += v * v; }
      if (xy / Math.sqrt(yy) > best) { best = xy / Math.sqrt(yy); fine = d; }
    }
    return target + fine;
  }

  splice(to, step, len) {
    this.old = this.p; this.oldStep = step; this.fade = this.fadeLen = len;
    this.p = step === 1 ? Math.round(to) : to;
  }

  render(n, beat0, beat1) {
    const { L, R, par, cur } = this, from = { ...cur };
    for (const k in par) { const d = par[k] - cur[k]; cur[k] = Math.abs(d) < 1e-4 ? par[k] : cur[k] + d * 0.3; }
    if (!this.pcm || (!this.playing && !this.amp && this.scrub === null)) {
      if (this.after !== null) { this.ideal = this.after; this.after = null; this.jumped = true; }
      this.settle();
      L.fill(0); R.fill(0); this.level = 0; this.ratio = 0;
      return this.effects(n, from);
    }
    // where the song should be when this block starts and ends
    let end;
    if (this.scrub !== null) {
      end = this.ideal + clamp((this.scrub - this.ideal) * 0.06, -8 * n, 8 * n);
    } else if (this.trick && this.playing) {
      const T = this.trick, stop = 1.5 * (60 / this.eng.bpm) * SR;
      T.t += n; T.ghost += T.rate * n;
      end = this.ideal + n * T.rate * (T.kind === "brake" ? Math.max(1 - T.t / stop, 0) : -1);
    } else if (this.playing && this.sync) {
      const base = this.off + this.nud, pre = (PRE * this.eng.bpm / 60) * this.mul;
      let b0 = beat0 * this.mul + base, b1 = beat1 * this.mul + base;
      if (this.loop && b0 >= this.loop[1] - pre) {
        const len = this.loop[1] - this.loop[0], k = Math.max(1, Math.ceil((b0 - this.loop[1] + pre) / len));
        this.off -= k * len; b0 -= k * len; b1 -= k * len; this.jumped = true;
      }
      this.ideal = this.posAt(b0); end = this.posAt(b1);
    } else {
      if (this.loop && this.ideal >= this.posAt(this.loop[1])) {
        this.ideal -= this.posAt(this.loop[1]) - this.posAt(this.loop[0]); this.jumped = true;
        if (this.slip !== null) this.slip += this.loop[1] - this.loop[0];
      }
      end = this.ideal + n * (this.playing ? this.rate : this.ratio);
    }
    const ratio = (end - this.ideal) / n, vinyl = !this.keylock || this.scrub !== null || !!this.trick;
    this.ratio = ratio;
    const g = STEMS.map((k) => from[k]), g1 = STEMS.map((k) => (cur[k] - from[k]) / n);
    let step = vinyl ? ratio : Math.pow(2, this.key / 12);
    if (this.jumped) { this.splice(this.ideal, this.lastStep || step, this.amp ? 220 : 1); this.jumped = false; }
    else if (vinyl) step = Math.abs(end - this.p) < 4 * n * (1 + Math.abs(ratio)) ? (end - this.p) / n : (this.splice(this.ideal, step, FADE), ratio);
    else if (!this.fade && ratio > 0) {
      // keep the pitch: play at the song's own speed and hop to stay on the clock. One hop per half beat, between
      // the drum hits, aimed so the next half beat lands on time.
      const h = (this.beatAt(this.ideal) * 2) % 1, due = this.half < 0.4 && h >= 0.4, err = this.p - this.ideal;
      this.half = h;
      if ((due && (Math.abs(err) > 8 || Math.abs(ratio - step) > 1e-4)) || Math.abs(err) > 0.025 * SR) {
        const next = this.posAt((Math.floor(this.beatAt(this.ideal) * 2) + 1) / 2);
        const target = Math.round(this.ideal + clamp((next - this.ideal) * (1 - step / ratio), -0.012 * SR, 0.012 * SR));
        const to = this.match(this.p, target, step, g);
        if (Math.abs(to - this.p) >= 1) this.splice(to, step, FADE);
      }
    }
    this.lastStep = step;
    const still = this.trick && Math.abs(ratio) < 0.02; // a stopped record is silent, not a held sample
    const want = (this.playing || this.scrub !== null) && !still ? 1 : 0, k = this.gain * STEM_SCALE;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      this.read(this.p, g);
      let l = this.l, r = this.r;
      if (this.fade > 0) {
        const t = this.fade-- / this.fadeLen;
        this.read(this.old, g);
        l += t * (this.l - l); r += t * (this.r - r);
        this.old += this.oldStep;
      }
      if (this.amp !== want) this.amp = clamp(this.amp + (want ? 1 / 88 : -1 / 220), 0, 1);
      L[i] = l * k * this.amp; R[i] = r * k * this.amp;
      this.p += step;
      for (let s = 0; s < 4; s++) g[s] += g1[s];
    }
    this.ideal = end;
    if (this.playing && this.ideal >= this.frames) { this.stop(); this.eng.say({ t: "ended", id: this.id }); }
    this.effects(n, from);
  }

  effects(n, from) {
    const { L, R, cur, eng } = this;
    this.eq.run(L, R, n, from, cur);
    this.sweep.run(L, R, n, cur.filter);
    this.flanger.run(L, R, n, this.flange, eng.beat);
    if (this.gate || this.open < 0.999) for (let i = 0; i < n; i++) { // chops in quarter beats
      const goal = this.gate && ((eng.beat + (i / SR) * (eng.bpm / 60)) * 4) % 1 >= 0.55 ? 0 : 1;
      this.open += (goal - this.open) * 0.012;
      L[i] *= this.open; R[i] *= this.open;
    }
    let sq = 0, peak = 0;
    for (let i = 0; i < n; i++) sq += L[i] * L[i] + R[i] * R[i];
    this.ms += ((sq / 2 / n) - this.ms) * clamp((n / SR) * (eng.bpm / 60), 0, 1);
    // a rising filter eats the energy just when a build-up should be growing; win it back (automix.py does the same)
    const mk = this.boost ? clamp(this.boost / Math.sqrt(this.ms + 1e-9), 0.5, 4) : 1, m0 = this.makeup;
    this.makeup += (mk - m0) * 0.1;
    const side = eng.decks.indexOf(this), x = eng.cur.xfade;
    const v0 = from.vol, v1 = cur.vol, xf = side === 2 ? 1 : Math.cos(clamp(side ? -x : x, 0, 1) * Math.PI / 2);
    if (this.cueOn) for (let i = 0; i < n; i++) { eng.cueL[i] += L[i]; eng.cueR[i] += R[i]; }
    for (let i = 0; i < n; i++) {
      const t = i / n, v = (v0 + (v1 - v0) * t) * (m0 + (this.makeup - m0) * t) * (this.xf + (xf - this.xf) * t || 0);
      L[i] *= v; R[i] *= v;
      const a = Math.max(Math.abs(L[i]), Math.abs(R[i])); if (a > peak) peak = a;
    }
    this.xf = xf;
    this.level = Math.max(peak, this.level * 0.97);
    for (let i = 0; i < n; i++) {
      eng.L[i] += L[i]; eng.R[i] += R[i];
      const s = from.reverb + ((cur.reverb - from.reverb) * i) / n;
      eng.revL[i] += L[i] * s; eng.revR[i] += R[i] * s;
    }
    this.echo.run(L, R, n, from.echo, cur.echo, (this.echoBeats * 60 / eng.bpm) * SR, eng.L, eng.R);
  }
}
Deck.prototype.xf = 1;

// ---------- Auto DJ: automix.py's transitions as control moves ----------

const HP_CURVE = [40, 150, 350, 700, 1200, 1800]; // Hz over a build-up

/** What every control should be at clock beat u. Mirrors render_track() in automix.py; `lead` is the fade-in's length
 *  (left out: automix.py's own, 16 beats for a blend and 32 for a mashup).
 *  A change made with one button also uses "cut" and "stay", which move nothing. */
function automation(st, u) {
  const s = (a, b) => clamp((u - a) / Math.max(b - a, 1e-9), 0, 1);
  const up = (a, b) => Math.sin((s(a, b) * Math.PI) / 2), down = (a, b) => Math.cos((s(a, b) * Math.PI) / 2);
  const T = st.take, E = st.leave, P = st.lead ?? 32, B = st.lead ?? 16, v = { ...NEUTRAL, echoBeats: 0.5, boost: 0 };
  const sing = T + (st.sing_in ?? 0), hush = E + (st.sing_out ?? 0); // singers come in and stop between two lines, not on the bar line
  delete v.mid; delete v.high; delete v.reverb; // the plan has no opinion on these
  if (st.in === "blend") {
    v.low = v.bass = up(T - 0.125, T + 0.125);
    v.vocals = up(sing - 0.25, sing);
    v.drums = 0.8 * up(T - B, T - B / 2) + 0.2 * up(T - 0.125, T);
    v.melody = st.clash ? up(T - 1, T) : 0.7 * up(T - B, T - 4) + 0.3 * up(T - 0.125, T);
  } else if (st.in === "mashup") {
    v.low = v.bass = v.drums = v.melody = up(T - 0.125, T + 0.125);
    v.vocals = up(sing - P - 0.25, sing - P);
  } else if (st.in === "build") { // the first words may come in over the last beats of the build-up
    v.low = v.bass = v.drums = v.melody = up(T - 0.02, T);
    v.vocals = up(sing - 0.05, sing);
  } else if (st.in === "first") v.vol = up(st.start, st.start + 2);
  if (st.out === "blend" || st.out === "mashup") {
    const n = Math.min(st.tail, st.out === "blend" ? 32 : 16);
    v.low *= down(E - 0.125, E + 0.125);
    v.bass *= down(E - 0.125, E + 0.125);
    v.vocals *= st.out === "blend" ? down(hush - 0.25, hush + 0.5) : down(hush - P - 0.25, hush - P + 0.25);
    v.melody *= down(E, E + (st.clash_out ? Math.floor(n / 4) : n));
    v.drums *= down(E + Math.floor(n / 4), E + n);
  } else if (st.out === "build") {
    v.drums *= down(E - 32.05, E - 31.95);
    v.bass *= down(E - 32.05, E - 31.95);
    if (u >= E - 32) {
      const x = s(E - 32, E), j = Math.min(Math.floor(x * 5), 4);
      v.filter = Sweep.knob(HP_CURVE[j] + (x * 5 - j) * (HP_CURVE[j + 1] - HP_CURVE[j]));
      v.echo = 0.8 * x;
      v.boost = Math.pow(10, (-19 + 3 * x) / 20);
    }
  } else if (st.out === "echo" || st.out === "last") { // one beat into a one-beat echo, then nothing but the echo
    v.echoBeats = u >= E - 8 ? 1 : 0.5;
    v.echo = u >= E - 5 && u < E - 4 ? 1 : 0;
    v.vol *= u >= E - 4 ? 0 : 1;
  }
  return v;
}

/** Drum hits of a build-up and its landing: [beat, pad, level]. */
function hits(steps) {
  const out = [];
  for (const st of steps) {
    if (st.in === "build") out.push([st.take, "impact", 0.45]);
    if (st.out !== "build") continue;
    const a = st.leave - 32;
    for (let g = 0; g < 16; g++) out.push([a + g, "kick", 0.5]);
    for (const [g0, g1, div] of [[8, 16, 1], [16, 24, 2], [24, 31, 4]])
      for (let g = g0; g < g1; g += 1 / div) out.push([a + g, "snare", 0.15 + (0.35 * g) / 32]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// ---------- everything together ----------

class Engine {
  constructor(say = () => {}) {
    this.say = say;
    this.beat = 0; this.bpm = 120; this.par = { xfade: 0, master: 1 }; this.cur = { ...this.par };
    for (const k of ["L", "R", "revL", "revR", "cueL", "cueR"]) this[k] = new Float32Array(128);
    this.decks = [new Deck(this), new Deck(this), new Deck(this)]; // A, B, drum loop
    this.reverb = new Reverb(); this.pads = {}; this.voices = [];
    this.auto = null; this.frozen = false; this.air = 1; this.level = [0, 0]; this.snapBar = true;
    this.seq = { on: false, level: 1, swing: 0, unit: 1, rows: {}, step: -1 }; // the drum machine: 16 steps to a bar
    this.riser = null; this.noise = biquad("high", 2500); this.nL = new Float32Array(128); this.nR = new Float32Array(128);
  }

  msg(m) {
    const d = this.decks[m.d];
    const hands = ["play", "stop", "cue", "go", "jump", "loop", "sync", "scrub", "nudge"];
    if (this.auto && hands.includes(m.t) && m.d < 2) { this.auto = null; this.say({ t: "takeover" }); }
    switch (m.t) {
      case "load": { const spent = d.load(m); if (spent) this.say({ t: "spent", pcm: spent }, [spent.buffer]); break; } // free it off the audio thread
      case "pads": this.pads = m.pads; break;
      case "play": this.frozen = false; d.play(); break;
      case "stop": d.stop(); break;
      case "cue":
        if (d.playing) d.stop(d.cue);
        else { d.go(Math.round(d.beatAt(d.ideal))); d.cue = d.ideal; }
        break;
      case "go": d.go(m.beat); if (!d.playing) d.cue = d.ideal; break;
      case "jump": d.go(d.beat + m.beats); break;
      case "loop": if (d.pcm) d.setLoop(m.len, m.slip); break;
      case "sync": d.setSync(m.on); break;
      case "nudge": if (d.playing && d.sync) d.nud += (m.ms / 1000) * (this.bpm / 60) * d.mul; else { d.ideal += (m.ms / 1000) * SR; } break;
      case "scrub":
        if (m.pos !== null) { if (d.scrub === null && d.playing) d.ideal = d.posAt(d.beat); d.scrub = clamp(m.pos * SR, 0, d.frames); }
        else if (d.scrub !== null) { d.scrub = null; if (d.playing && d.sync) d.go(d.beatAt(d.ideal)); }
        break;
      case "tempo": { // synced decks share one tempo, so either fader moves both
        const bpm = d.bpm * m.rate;
        if (this.auto) this.auto.trim = clamp(bpm / d.mul * this.auto.spb[this.spot()] / 60, 0.8, 1.25);
        else if (d.sync && this.decks.some((x) => x.playing)) this.bpm = bpm / d.mul;
        d.rate = m.rate;
        break;
      }
      case "set":
        if (m.d === undefined) this.par[m.k] = m.v;
        else if (m.k in NEUTRAL) { d.par[m.k] = m.v; if (this.auto && m.user) d.held.add(m.k); }
        else d[m.k] = m.v; // key, keylock, cueOn, echoBeats, gain
        break;
      case "release": d.held.clear(); break;
      case "trick": d.setTrick(m.kind); break;
      case "snap": this.snapBar = m.on; break;
      case "seq": Object.assign(this.seq, m.seq); break;
      case "pad": this.hit(m.name, m.level ?? 0.6, 0); break;
      case "riser": this.riser = m.on ? { from: this.beat, len: 16, t: 0 } : null; break;
      case "freeze": this.frozen = m.on; break;
      case "auto": this.startAuto(m); break;
      case "plan": // the plan changed while it plays; what has been heard so far is the same in both
        if (this.auto) this.setPlan(m); break;
      case "autoOff": this.auto = null; break;
    }
  }

  // ----- Auto DJ -----
  setPlan(m) {
    for (const st of m.steps) {
      let g = st.start;
      st.map = st.pieces.map(([a, b]) => { const r = [g, a]; g += b - a; return r; });
      st.end = g;
    }
    Object.assign(this.auto, { steps: m.steps, spb: m.spb, hits: hits(m.steps) });
    this.auto.next = this.auto.hits.findIndex((h) => h[0] >= this.beat);
  }
  startAuto(m) {
    // m.keep: steps whose songs already play and carry on without a break; the clock is set by the first of them.
    // m.change: a single change from one deck to the other, after which the decks are the user's again
    const keep = m.keep ?? [];
    this.auto = { trim: 1, side: m.side ?? 0, going: new Set(keep), change: !!m.change };
    const at = keep.map((i) => this.deckOf(i).beat);
    this.beat = keep.length ? m.steps[keep[0]].take + at[0] - m.steps[keep[0]].s : m.beat;
    this.frozen = false; this.riser = null;
    this.setPlan(m);
    this.decks.forEach((d, i) => { if (i < 2 ? !keep.some((k) => this.deckOf(k) === d) : !m.change) d.stop(); });
    keep.forEach((k, j) => {
      const st = m.steps[k], d = this.deckOf(k);
      if (d.trick) d.setTrick(null);
      Object.assign(d, { sync: true, mul: 1, nud: 0, loop: null, slip: null });
      d.held.clear();
      d.off = at[j] - this.beat;
      const miss = d.off - this.offset(st);
      for (const p of st.map) p[1] += miss; // the window knew the position a few ms ago; this is where it really is
      if (m.change) st.base = { ...d.par };
    });
  }
  spot() { return clamp(Math.floor(this.beat), 0, this.auto.spb.length - 1); }
  deckOf(i) { return this.decks[(i + this.auto.side) % 2]; }
  offset(st) { // song beat minus clock beat, in the piece that plays now
    const u = this.beat + (PRE * this.bpm) / 60;
    let k = st.map.length - 1;
    while (k > 0 && st.map[k][0] > u) k--;
    return st.map[k][1] - st.map[k][0];
  }
  runAuto() {
    const A = this.auto, u = this.beat, early = (PRE * this.bpm) / 60;
    this.bpm = (60 / A.spb[this.spot()]) * A.trim;
    this.riser = null;
    let layer = null;
    for (let i = 0; i < A.steps.length; i++) {
      const st = A.steps[i];
      if (u < st.start - early || u >= st.end - early) {
        if (A.going.has(i) && u >= st.end - early) {
          A.going.delete(i);
          const d = this.deckOf(i);
          d.stop(); d.boost = 0; d.rest = { ...(st.base ?? NEUTRAL) };
          if (st.out === "build") d.echo.clear();
          this.say({ t: "free", d: this.decks.indexOf(d) });
        }
        continue;
      }
      const d = this.deckOf(i);
      if (d.id !== st.id) continue; // still loading: it joins as soon as it arrives
      const off = this.offset(st);
      if (!A.going.has(i)) {
        A.going.add(i);
        d.held.clear(); d.par = A.change ? { ...NEUTRAL, mid: d.par.mid, high: d.par.high, reverb: d.par.reverb } : { ...NEUTRAL };
        d.cur = { ...d.par, ...this.pick(automation(st, u)) };
        Object.assign(d, { sync: true, mul: 1, nud: 0, loop: null, slip: null, after: null, rest: null, keylock: true, key: st.shift, gain: st.gain, off, playing: true, jumped: true });
      } else if (d.off !== off) { d.off = off; d.jumped = true; }
      const v = automation(st, u);
      if (st.base) { // start from how the user had set the deck, not from neutral
        for (const k of [...STEMS, "low", "vol"]) v[k] *= st.base[k];
        v.filter ||= st.base.filter; v.echo = Math.max(v.echo, st.base.echo);
      }
      for (const k in NEUTRAL) if (k in v && !d.held.has(k)) d.par[k] = v[k];
      if (!d.held.has("echo")) d.echoBeats = v.echoBeats;
      d.boost = v.boost;
      if (st.out === "build" && u >= st.leave - 32) this.riser = { from: st.leave - 32, len: 32, t: 0 };
      if (st.layer && u >= st.layer.from - early && u < st.layer.from + st.layer.beats - early) layer = st.layer;
    }
    const x = this.decks[2];
    if (layer && x.id === layer.id && !x.playing) {
      Object.assign(x, { sync: true, mul: 1, nud: 0, loop: [0, 8], off: -layer.from - 8 * Math.floor((u + early - layer.from) / 8), playing: true, jumped: true });
      A.layered = true;
    } else if (!layer && A.layered) { x.stop(); A.layered = false; }
    while (A.next >= 0 && A.next < A.hits.length && A.hits[A.next][0] <= u + early * 0.3) {
      const [b, name, level] = A.hits[A.next++];
      if (b > u - 0.1) this.hit(name, level, Math.max(0, (b - u) * 60 / this.bpm * SR));
    }
    if (A.change && u >= A.steps[1].take + 1 && !A.going.has(0)) { this.auto = null; this.say({ t: "changed" }); return; }
    if (u >= A.steps[A.steps.length - 1].leave) { this.auto = null; for (const d of this.decks) { d.stop(); d.rest ??= { ...NEUTRAL }; } this.say({ t: "autoEnd" }); }
  }
  pick(v) { return Object.fromEntries(Object.entries(v).filter(([k]) => k in NEUTRAL)); }

  // ----- drum pads and riser -----
  hit(name, level, delay) {
    if (this.pads[name] && this.voices.length < 40) this.voices.push({ x: this.pads[name], i: -Math.round(delay), g: level });
  }
  /** Drum machine: play the steps that fall into this block, in time with the bars of the song that leads. */
  drums(n, from, to) {
    const q = this.seq;
    if (!q.on) { q.step = -1; return; }
    const lead = this.decks.slice(0, 2).filter((d) => d.playing && d.mul === 1 && d.sync).sort((a, b) => b.par.vol * b.par.low - a.par.vol * a.par.low)[0];
    const bar = lead ? lead.bar(lead.beat) - Math.round(lead.off) : 0, a = (from - bar) * 4, b = (to - bar) * 4;
    for (let k = Math.floor(a) - 1; k < b; k++) {
      const late = (k & (2 * q.unit - 1)) === q.unit ? (q.swing * q.unit) / 3 : 0; // swing 1 = triplets
      if (k + late < a || k + late >= b) continue;
      q.step = ((k % 16) + 16) % 16;
      for (const name in q.rows) if (q.rows[name][q.step]) this.hit(name, 0.5 * q.rows[name][q.step] * q.level, ((k + late - a) / (b - a)) * n);
    }
  }
  extras(n) {
    this.voices = this.voices.filter((v) => {
      for (let i = 0; i < n; i++, v.i++) if (v.i >= 0 && v.i < v.x.length) { const y = v.x[v.i] * v.g; this.L[i] += y; this.R[i] += y; }
      return v.i < v.x.length;
    });
    const r = this.riser;
    this.rise = this.rise || 0;
    const goal = r ? 0.13 * clamp((this.beat - r.from) / r.len, 0, 1) ** 2 : 0;
    if (!goal && this.rise < 1e-5) { this.rise = 0; return; }
    for (let i = 0; i < n; i++) { this.nL[i] = Math.random() * 2 - 1; this.nR[i] = Math.random() * 2 - 1; }
    run(this.noise, this.nL, this.nR, n);
    for (let i = 0; i < n; i++) { this.rise += (goal - this.rise) * 0.002; this.L[i] += this.nL[i] * this.rise; this.R[i] += this.nR[i] * this.rise; }
  }

  process(outL, outR, cueL, cueR) {
    const n = outL.length;
    for (const k of ["L", "R", "revL", "revR", "cueL", "cueR"]) this[k].fill(0);
    for (const k in this.par) this.cur[k] += (this.par[k] - this.cur[k]) * 0.3;
    if (this.frozen && this.air <= 0) { outL.fill(0); outR.fill(0); if (cueL) { cueL.fill(0); cueR.fill(0); } this.level[0] = this.level[1] = 0; return; }
    if (this.auto) this.runAuto();
    const moving = this.auto || this.riser || this.seq.on || this.decks.some((d) => d.playing);
    const next = this.beat + (moving ? (this.bpm / 60 / SR) * n : 0);
    for (const d of this.decks) d.render(n, this.beat, next);
    this.drums(n, this.beat, next);
    this.extras(n);
    this.beat = next;
    this.reverb.run(this.revL, this.revR, n, this.L, this.R);
    for (let ch = 0; ch < 2; ch++) {
      const x = ch ? this.R : this.L, out = ch ? outR : outL;
      let air = this.air, peak = this.level[ch] * 0.97;
      for (let i = 0; i < n; i++) {
        air = clamp(air + (this.frozen ? -1 / 441 : 1 / 441), 0, 1);
        const y = x[i] * this.cur.master * air, a = Math.abs(y);
        const z = a > 0.7 ? 0.7 + 0.19 * Math.tanh((a - 0.7) / 0.19) : a; // automix.py's limit()
        out[i] = y < 0 ? -z : z;
        if (z > peak) peak = z;
      }
      this.level[ch] = peak;
      if (ch) this.air = air;
    }
    if (cueL) { cueL.set(this.cueL); cueR.set(this.cueR); }
  }

  state() {
    return {
      t: "state", beat: this.beat, bpm: this.bpm, auto: this.auto ? (this.auto.change ? "change" : "set") : false, trim: this.auto ? this.auto.trim : 1, frozen: this.frozen,
      side: this.auto ? this.auto.side : 0, level: [...this.level], par: { ...this.par }, riser: !!this.riser, snapBar: this.snapBar, seq: { on: this.seq.on, step: this.seq.step },
      decks: this.decks.map((d) => ({
        id: d.id, playing: d.playing, sync: d.sync, keylock: d.keylock, key: d.key, cueOn: d.cueOn, echoBeats: d.echoBeats, rate: d.playing ? d.ratio : d.rate,
        pos: (d.scrub ?? (d.trick ? d.ideal : d.playing ? d.posAt(d.beat) : d.after ?? d.ideal)) / SR, cue: d.cue / SR, loop: d.loop, slip: d.slip !== null, trick: d.trick?.kind ?? null, gate: d.gate, flange: d.flange, mul: d.mul,
        level: d.level, held: [...d.held], par: { ...d.par },
      })),
    };
  }
}

if (typeof registerProcessor === "function") {
  registerProcessor("automix", class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.engine = new Engine((m, move) => this.port.postMessage(m, move || []));
      this.port.onmessage = (e) => this.engine.msg(e.data);
      this.tick = 0;
    }
    process(_, [main, cue]) {
      this.engine.process(main[0], main[1], cue[0], cue[1]);
      if (++this.tick % 6 === 0) this.port.postMessage(this.engine.state());
      return true;
    }
  });
} else module.exports = { Engine, Deck, Isolator, Sweep, automation, hits, SR };
