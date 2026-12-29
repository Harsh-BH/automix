// The page guests open on their phones (guests.py serves it). It can list titles and ask for one; the DJ decides.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const SAYS = { waiting: "Waiting for the DJ", yes: "Coming up", no: "Not this time", played: "Played" };
const says = (s) => (s.state === "played" && s.title === now ? "Playing now" : SAYS[s.state]);
let songs = [], now = "", drawn = "", noteTimer;

function note(text, stay) {
  $("note").textContent = text;
  clearTimeout(noteTimer);
  if (!stay) noteTimer = setTimeout(() => ($("note").textContent = ""), 5000);
}

async function call(path, body) {
  let r;
  try { r = await fetch(path, body && { method: "POST", body: JSON.stringify(body) }); } catch { throw new Error("Can't reach the DJ. Are you on the party's Wi-Fi?"); }
  const got = await r.json();
  if (!r.ok) throw new Error(got.error);
  ({ songs, now } = got);
  $("now").textContent = now ? `Playing now: ${now}` : "";
  draw();
}

function draw() {
  const q = $("find").value.trim().toLowerCase(), sig = JSON.stringify([songs, now, q]);
  if (sig === drawn) return;
  drawn = sig;
  const mine = songs.filter((s) => s.mine);
  $("mine").hidden = !mine.length;
  $("yours").replaceChildren(...mine.map((s) => el("li", {}, el("span", { textContent: s.title }), el("b", { textContent: says(s) }))));
  const found = songs.filter((s) => s.title.toLowerCase().includes(q)).sort((a, b) => a.title.localeCompare(b.title));
  $("list").replaceChildren(...found.map((s) => {
    const open = !s.state || (s.state === "waiting" && !s.mine);
    return el("li", { className: open ? "" : "shut" }, el("span", {}, s.title, ...(open && s.asked ? [el("small", { textContent: s.asked > 1 ? `${s.asked} people asked` : "1 person asked" })] : [])),
      open ? el("button", { type: "button", textContent: s.asked ? "Me too" : "Ask", ariaLabel: `Ask for ${s.title}`, onclick: (e) => ask(s, e.target) }) : el("b", { textContent: says(s) }));
  }));
  if (!found.length) $("list").append(el("li", { textContent: songs.length ? "No song with that name here." : "No songs are ready yet." }));
}

async function ask(s, b) {
  b.disabled = true;
  try { await call("/ask", { id: s.id, name: $("name").value }); note(`Asked for ${s.title}. The DJ will decide.`); } catch (e) { note(e.message); b.disabled = false; }
}

let lost = false;
async function look() {
  if (!document.hidden) try { await call("/songs"); if (lost) note(""); lost = false; } catch (e) { lost = true; note(e.message, true); }
  setTimeout(look, 5000);
}
// a private window has no storage; the page works without it
try { $("name").value = localStorage.getItem("name") || ""; } catch { /* nothing remembered */ }
$("name").oninput = () => { try { localStorage.setItem("name", $("name").value); } catch { /* fine */ } };
$("find").oninput = draw;
look();
