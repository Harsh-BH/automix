// The lessons: each step points at a real control, says what to do, and moves on when the engine shows it was done.

export function startLessons(app) {
  const { $, el, button, store, toast, send, decks, did, louder, djOn } = app;
  const st = () => app.state(), deck = (d) => app.deck(d), playing = () => louder() !== undefined;
  const live = () => louder() ?? 0, box = () => $("deck" + live());
  const find = (root, text) => [...root.querySelectorAll("button")].find((b) => b.textContent === text);
  const knob = (name) => document.querySelector(`.strip input[aria-label="Deck ${"AB"[live()]} ${name}"]`)?.closest(".knob");
  const row = (label) => [...box().querySelectorAll(".row")].find((r) => r.firstChild.textContent === label);
  const silence = async () => { send("autoOff"); for (const d of [0, 1, 2]) send("stop", { d }); send("seq", { seq: { on: false } }); await pause(150); };
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const music = async () => { // something has to play, with the decks in the user's hands
    if (djOn()) send("autoOff");
    if (playing()) return;
    const s = app.plan()?.steps[0]; if (!s) throw new Error("Wait until a song is ready, then start this lesson.");
    await app.load(0, s.id); send("play", { d: 0 }); await pause(150);
  };

  const LESSONS = [
    { name: "Let automix DJ", about: "Start the set, skip ahead, and take over", steps: [
      { at: () => document.querySelector(".set"), title: "Your set", text: "automix has already planned it. Each block is a song. The pink shows where someone sings. The labels between blocks say how one song changes into the next." },
      { at: () => $("auto"), title: "Start it", text: "Press Start Auto DJ. The first song needs a few seconds to load.", when: () => djOn() && playing() },
      { at: () => document.querySelector(".waves"), title: "See the music", text: "The white line is now, and the music moves through it. Each song is split into four: vocals, melody, bass and drums. The drums of both decks meet in the middle, so you can see them line up." },
      { at: () => $("mixnow"), title: "Skip ahead", text: "Bored of a song? Press Mix now. automix changes to the next one at a good moment.", when: () => did.has("mixnow") },
      { at: () => knob("Low"), title: "Grab a knob", text: "Drag this Low knob down. That takes the bass out. It gets a “yours” mark, and Auto DJ leaves it alone until this deck's next song.", when: () => [0, 1].some((d) => deck(d).held.length) },
      { at: () => $("auto"), title: "Take over", text: "Press Take over. The music carries on, and now everything is yours. You can hand it back with the same button.", when: () => !djOn() && playing() },
    ] },
    { name: "Mix two songs yourself", about: "Load, play and change songs by hand. Starts with silence", before: silence, steps: [
      { at: () => document.querySelector(".library"), title: "Load a song", text: "Press A next to any song. It goes onto deck A, on the left.", when: () => did.has("load0") },
      { at: () => decks[0].play, title: "Play it", text: "Press Play.", when: () => deck(0).playing },
      { at: () => document.querySelector(".library"), title: "Pick the next one", text: "Look at “Fits now”. “tempo” means the speeds are close; “key” means the notes go together. Press B next to a song that fits.", when: () => did.has("load1") },
      { at: () => $("mixinto"), title: "Change songs", text: "Press Blend. automix starts deck B in time, fades it in and swaps the bass. If the speeds are too far apart, it does a build-up instead.", when: () => st().auto === "change" },
      { at: () => document.querySelector(".waves"), title: "Watch how it's done", text: "First only the new song's drums and melody come in. Its bass stays grey until the change, because two basslines at once sound muddy. Wait for it to finish.", when: () => did.has("changed") },
      { at: () => $("mixer"), title: "Now by hand", text: "This is all a blend is: load a song on the free deck and turn its Low down. Press Play on the “one”. After 4 bars, turn the old song's Low down and the new one's up together. Then pull the old song's Volume down." },
    ] },
    { name: "Shape the sound", about: "EQ, parts, filter and echo", before: music, steps: [
      { at: () => knob("Low"), title: "The DJ EQ", text: "High, Mid and Low. Drag Low all the way down and hear the bass disappear.", when: () => deck(live()).par.low < 0.1 },
      { at: () => knob("Low"), title: "Put it back", text: "Double-click the knob. That resets any knob.", when: () => Math.abs(deck(live()).par.low - 1) < 0.05 },
      { at: () => row("Parts"), title: "Take the singer out", text: "Press No singer. You're left with the instrumental, good for singing along or for mixing in another singer.", when: () => did.has("No singer") },
      { at: () => row("Parts"), title: "Bring everything back", text: "Press Full song. For finer control, use the four sliders beside the waveform.", when: () => did.has("Full song") },
      { at: () => knob("Filter"), title: "Sweep the filter", text: "Drag Filter up slowly for a thin, rising sound, or down for a muffled one. Go past halfway.", when: () => Math.abs(deck(live()).par.filter) > 0.5 },
      { at: () => knob("Filter"), title: "The drop", text: "Double-click it on the “one” to bring the full sound back at once. That is the simplest drop there is.", when: () => Math.abs(deck(live()).par.filter) < 0.02 },
    ] },
    { name: "Loops, cues and tricks", about: "Repeat, jump, stutter, brake", before: music, steps: [
      { at: () => row("Loop"), title: "Loop it", text: "Press 4. The last four beats start repeating.", when: () => !!deck(live()).loop },
      { at: () => row("Loop"), title: "Let it go", text: "Press 4 again and the song carries on.", when: () => !deck(live()).loop },
      { at: () => row("Cues"), title: "Jump around", text: "Press Hook to jump to the best part. It always lands in time. Shift-click a cue to move it to where the song is now.", when: () => did.has("cue") },
      { at: () => row("Stutter"), title: "Stutter", text: "Press and hold ½, then let go.", when: () => did.has("stutter") && !deck(live()).slip },
      { at: () => row("Hold"), title: "Tricks", text: "Hold Brake or Reverse for a moment, then let go. The song returns to where it would have been, so you can't fall out of time.", when: () => (did.has("Brake") || did.has("Reverse")) && !deck(live()).trick },
    ] },
    { name: "Add your own drums", about: "The drum machine", before: async () => { await music(); $("machine").hidden = true; }, steps: [
      { at: () => $("machinebtn"), title: "Open it", text: "Press Drum machine.", when: () => !$("machine").hidden },
      { at: () => $("drumsrun"), title: "Start", text: "Press Start drums. They follow the song's speed and bars.", when: () => st().seq.on },
      { at: () => $("pattern"), title: "Choose a beat", text: "Pick another pattern, such as House or Reggaeton.", when: () => did.has("pattern") },
      { at: () => document.querySelector(".steps"), title: "Make it yours", text: "One row is one drum, and 16 boxes are one bar. Click a box: loud, then soft, then off.", when: () => did.has("step") },
      { at: () => $("drumsrun"), title: "Stop", text: "Press Stop drums. Used for one chorus it lifts a song; under everything it gets tiring.", when: () => !st().seq.on },
    ] },
    { name: "Plan your own set", about: "Reorder, trim, choose the changes, save", before: async () => { if (app.picked()) find($("inspect"), "Close")?.click(); }, steps: [
      { at: () => $("set"), title: "Open a song", text: "Click any song block.", when: () => !!app.picked() && !$("inspect").hidden },
      { at: () => $("inspect").querySelector(".pick"), title: "Choose the part", text: "This is the whole song. Drag “in” and “out” to choose the part that plays. The white line underneath is brightest at the hook." },
      { at: () => $("inspect").querySelector(".row"), title: "Choose the change", text: "Pick how it changes into the next song, then press Hear the change to listen. Earlier, Later and Take out change the order. Dragging blocks works too." },
      { at: () => document.querySelector(".setbar"), title: "Save it", text: "Undo takes back your last change. Press Save, type a name, and this set is there next time.", when: () => did.has("save") },
    ] },
    { name: "Party time", about: "Big screen, requests, recording, exporting", steps: [
      { at: () => $("screen"), title: "Party screen", text: "Opens a second window that moves with the music. Drag it to a TV or projector and press F for full screen. Lyrics on its taskbar swaps the visuals for the words of the song." },
      { at: () => $("requests"), title: "Song requests", text: "Guests scan a code and ask for songs from their phones. You press Play soon or No above the song list. The code also shows on the party screen." },
      { at: () => $("rec"), title: "Record", text: "Saves exactly what you play, tricks included, as an MP3 in Music/Mixes." },
      { at: () => $("export"), title: "Export set", text: "Makes an MP3 of the planned set at the best quality, without playing it. It takes a few minutes, and you can keep playing." },
      { at: () => $("phones"), title: "Headphones", text: "If you have two outputs, choose the headphones here. Then press Phones under a deck to hear it before the crowd does." },
      { at: () => $("help"), title: "Keyboard", text: "Every important move has a key. Press Keys to see them, or the ? key any time." },
    ] },
  ];

  const ring = el("div", { id: "tourring", hidden: true }), card = el("div", { id: "tourcard", hidden: true, role: "dialog", "aria-live": "polite", "aria-label": "Lesson" });
  document.body.append(ring, card);
  let run = null; // {lesson, i, passed}

  function show(title, text, note, ...buttons) {
    card.replaceChildren(el("h2", { textContent: title }), el("p", { textContent: text }), el("div", { className: "row" }, el("span", { textContent: note }), ...buttons));
    card.hidden = false;
  }
  function stop() { run = null; ring.hidden = card.hidden = true; }
  function go(i) {
    const { lesson } = run, step = lesson.steps[i];
    if (!step) {
      store.set("lessons", [...new Set([...store.get("lessons", []), lesson.name])]);
      const next = LESSONS[LESSONS.indexOf(lesson) + 1];
      run = null; ring.hidden = true;
      return show("Done", `That was “${lesson.name}”.` + (next ? ` Next up: “${next.name}”.` : " You know the whole app now. Have a good party."), "", button(next ? "Later" : "Close", "", stop), ...(next ? [button("Next lesson", "", () => begin(next), { className: "main" })] : []));
    }
    did.clear();
    Object.assign(run, { i, passed: false });
    show(step.title, step.text, `${i + 1} of ${lesson.steps.length}`, button("Leave", "Stop the lesson", stop), ...(i ? [button("Back", "", () => go(i - 1))] : []),
      button(step.when ? "Skip" : "Next", "", () => go(i + 1), { className: step.when ? "" : "main" }));
    step.at()?.scrollIntoView({ block: "nearest" });
  }
  async function begin(lesson) {
    $("lessons").close(); stop();
    try { await lesson.before?.(); } catch (e) { return toast(e.message); }
    run = { lesson, i: 0, passed: false };
    go(0); follow();
  }
  /** Keep the ring on its control and the card beside it, and notice when the step is done. */
  function follow() {
    if (!run) return;
    requestAnimationFrame(follow);
    const step = run.lesson.steps[run.i], t = step.at(), r = t?.getBoundingClientRect(), seen = r && r.width > 0;
    ring.hidden = !seen;
    const w = card.offsetWidth, h = card.offsetHeight, W = innerWidth, H = innerHeight, gap = 16;
    let x = (W - w) / 2, y = (H - h) / 2;
    if (seen) {
      Object.assign(ring.style, { left: `${r.left - 5}px`, top: `${r.top - 5}px`, width: `${r.width + 10}px`, height: `${r.height + 10}px` });
      x = r.left + r.width / 2 - w / 2; y = r.bottom + gap;
      if (y + h > H - 8) y = r.top - gap - h;
      if (y < 8) { y = r.top + r.height / 2 - h / 2; x = r.right + gap + w < W ? r.right + gap : r.left - gap - w; if (x < 8) x = W - w - 24; }
    }
    card.style.left = `${Math.min(Math.max(x, 8), W - w - 8)}px`; card.style.top = `${Math.min(Math.max(y, 8), H - h - 8)}px`;
    if (!run.passed && st() && step.when?.()) {
      run.passed = true;
      const mine = run, i = run.i;
      card.querySelector(".row span").textContent = "✓ That's it";
      setTimeout(() => { if (run === mine && run.i === i) go(i + 1); }, 1100);
    }
  }
  function menu() {
    const seen = store.get("lessons", []);
    $("lessonlist").replaceChildren(...LESSONS.map((l) => { const b = button("", "", () => begin(l)); b.append(`${seen.includes(l.name) ? "✓ " : ""}${l.name}`, el("small", { textContent: `${l.about}. ${l.steps.length} steps.` })); return b; }));
    $("lessons").showModal();
  }
  if (!store.get("welcomed", false)) {
    const answer = (yes) => () => { store.set("welcomed", true); stop(); if (yes) menu(); };
    show("New here?", "Seven short lessons show you everything on the real controls, starting with letting automix DJ for you. They stay under Learn, at the top.", "", button("Not now", "", answer(false)), button("Show me", "", answer(true), { className: "main" }));
    Object.assign(card.style, { left: "calc(50vw - 170px)", bottom: "24px" });
    const tidy = new MutationObserver(() => { if (card.hidden || run) { card.style.bottom = ""; tidy.disconnect(); } }); tidy.observe(card, { attributes: true });
  }
  return { menu, begin: (n) => begin(LESSONS[n]), leave: stop, get at() { return run && { lesson: run.lesson.name, i: run.i, of: run.lesson.steps.length }; } };
}
