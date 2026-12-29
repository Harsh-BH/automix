# Auto DJ: design

Status: in use. All three stages were built on 2026-12-28, then tuned the same evening to five measured DJ sets. The owner
listened after each step and preferred the newer mix both times. Items marked **(my call)** were chosen by Claude.

**Where the build differs from the text below**
- Songs are folded into 75-150 BPM, so "Slowly Slowly" counts as 80 and opens the set instead of ending it.
- A bar shift is allowed in the middle of a slot (Darling and Pappu Can't Dance both have extra half bars). Bars only have
  to line up where two songs overlap.
- Bars are trusted when 60% of downbeats agree (not half). Real songs score 67-100%.
- Within one zone, a key clash can also trigger a build-up, at most once every four changes.
- Parts of a song where the beat tracker heard more than 5% extra beats are never used, and drum loops are passed around
  so one loop isn't reused all night. Both came from the first 30-song set.
- The drum layer uses loops from the owner's songs only; synthesised drums appear only in build-ups.
- Stems are cached for the whole song (about 45 MB), not just the used part. Trim this before a 100-song party.
- torch runs on the CPU because of disk space: about 2.5 minutes of analysis per new song, once.
- Not yet exercised on real songs: echo-outs, sets over 45 minutes, songs with untrusted bars.

**Added later the same day: the DJ app.** The owner asked for an app to see and control everything by hand, with a DJ EQ,
as an Electron app. That replaces the "a UI" and "live mixing" non-goals below. Start it with `npm start`.
- `app/main.js` opens the window and starts `automix.py FOLDER --app`, which runs `server.py` (songs, stems, plans, exports).
- `app/engine.js` makes the sound: two decks and a drum loop on one beat clock. Its `automation()` copies the fades of
  `render_track()`, so a change to one must be made in the other.
- Auto DJ plays the same plan as the export by moving the on-screen controls; a control the owner grabs stays theirs until
  that deck's next song.
- Live tempo changes use a simpler method than the export's Rubber Band, so an exported mix sounds slightly cleaner.
- Second round, after "add more functionalities, then a tutorial" **(the selection is my call)**: one-button changes between the
  decks, bar snap, a 16-step drum machine with dhol sounds, hold effects (brake, reverse, gate, flanger), singer / no singer /
  drums only, undo and saved sets, a party screen for a TV (`app/show.js`), and seven lessons on the real controls (`app/tour.js`).
- A one-button change is a two-step plan run by the same code as Auto DJ, so both sound alike. If the tempos are more than 10%
  apart, Blend and Mashup become a build-up.
- Undo, saved sets and lesson progress live in the window's own storage, not in the song folder.
- Not built **(my call)**: MIDI controllers (none is connected), more than two decks.

**Added later the same day: songs from YouTube Music.** The owner asked to add songs from YouTube Music inside the app, which
replaces the "streaming-service input" non-goal below. "Add songs" takes a song, album or playlist link, or a song name.
- `ytmusic.py` looks up titles with `ytmusicapi` and downloads the chosen songs with `yt-dlp`, both through `uv` so they stay current.
- Google's official YouTube Data API was rejected: it returns titles only, and its developer policy forbids downloading the
  audio or splitting it into stems. Open music sites (Openverse, Audius) had none of the three playlist titles tried on them.
- Downloading breaks YouTube's terms. The owner was told so before choosing a downloader.
- Not built **(my call)**: signing in. Private playlists have to be set to Unlisted first.

**Added later the same day: song requests from phones.** The owner asked for this for real parties. Guests scan a QR code (in the
app and on the party screen), pick from the folder's songs, and the DJ answers "Play soon" or "No" above the song list.
- `guests.py` is a second web server on the Wi-Fi address, off until the DJ opens it. It can only list titles and take wishes;
  `server.py`, which drives the app, still listens on this computer only.
- It finds the real Wi-Fi or cable address, because the default route can point at a VPN that phones can't reach.
- A promised song goes behind the ones promised before it, and Auto DJ mixes it in like any other. Three waiting songs per phone,
  told apart by Wi-Fi address **(my call)**. Stopping requests clears the list.
- The QR code comes from the `qrencode` program. Without it, the address is shown as text.
- Not built **(my call)**: asking for songs that aren't in the folder, since a new song needs a download and minutes of analysis.

**Added later the same day: old-school visuals.** The owner asked for party-screen visuals in the style of Windows XP software,
and for the app itself to keep its look (an XP look for the whole app was tried and turned down).
- `app/show.css` and `app/show.js`: 23 visuals over a taskbar, all drawn here with no borrowed artwork. They replace the rangoli.
  Fourteen need WebGL2 and are left out without it; one picked with ← or → stays until the next song, otherwise they change every
  45 seconds and with each song.
- Asked to make them "more hangover type", several show a long night in Vegas. Double vision, glow, smeared lights and swaying
  were tried and turned down ("don't give hazy effects", "don't make it waving"). So: sharp edges, a steady picture, no blur,
  glow, ghosts or trails, and nothing that sways, bends or ripples.
- **2026-12-29, lyrics:** a button on the party screen's taskbar (or L) swaps the visuals for full-screen lyrics of the song whose
  singer is heard, the line being sung big in the middle. They are the timed lyrics `hooks.py` already saved; a song without them
  says so. Hindi and Punjabi lines also appear in English letters (`roman.py`), worked out by rules, so a few words look odd.
- None may flash more than three times a second on a quarter of any patch a third of the screen wide and high (WCAG 2.3.1)
  **(my call)**: guests look at this for hours. `node app/test_show.mjs` checks it after a change.

## What and why

Give it a folder of songs, get back one continuous party mix that sounds like a DJ made it: smooth blends plus
real remixing. The owner asked for all three kinds of remix: quick-mix, mashups and new beats, and for the mixing
rules to be learned from how real DJs work.

**Goals**
- One command, no manual cue points: `automix.py ~/Music/Party -o party_mix.mp3` (as today).
- Works on Bollywood, Punjabi and Western party songs in one folder.
- Every song change is on the beat, at a phrase boundary, with one bassline and one singer at a time.

**Non-goals:** live mixing or requests, a UI, streaming-service input, generating new melodies or vocals with AI.

**Anti-goals** (failure even if it runs): cheap-sounding drums over every song, choruses cut in half, the same trick at
every transition, songs that sound sped up.

## Approaches considered

1. **Extend `automix.py`, render to a file (chosen, my call).** It already does beat grids, phrase-aligned exits, bass
   swap, vocal hand-over and echo-out. Trade-off: the mix can't change during the party. The owner was asked about
   file vs live and moved on to the research without choosing live, so this needs their confirmation.
2. **Switch to ai-remixmate (MIT).** Has a UI, drums and section detection. Rejected: far larger codebase, and its README
   lists a defect where song B can enter up to half a bar off the downbeat.
3. **Live engine.** Allows skips and requests. Rejected for now: most work, and glitches happen in public.

## What real DJs do (the evidence)

Sources: 1,557 real mixes measured by Kim et al. (ISMIR 2020, arXiv 2008.10267); Mosaikbox (ISMIR 2024), whose rules were
rated by 30 listeners (drum and bass only); song timings from 10 YouTube Bollywood/Punjabi/open-format mixes; tempo
measured from the audio of 4 of those mixes; tutorials by DJ Deep Bhamra, Crossfader, DJ Carlo, Club Ready DJ School,
DJ Blakey and Zeeshan Khamis.

| # | Pattern | Evidence |
|---|---|---|
| P1 | Each song plays about 60–120 s | Median per mix ranged 59–122 s over 10 mixes |
| P2 | The tempo is held for runs of songs; songs are stretched to the set, not the reverse | In 4 sets, 54–86% of changes kept the tempo within 1%; longest run 22 songs |
| P3 | The set climbs in tempo, then drops on purpose and climbs again | Visible in all 4 sets, e.g. 129→148→105→85→130 |
| P4 | Songs are stretched only a little | 86.1% under 5%, 94.5% under 10% (Kim) |
| P5 | Transitions last whole phrases (multiples of 32 beats) | Histogram peaks (Kim); 32–128 beats (DJ Carlo) |
| P6 | One bassline at a time, swapped on the first beat of a phrase | Every EQ tutorial; Mosaikbox |
| P7 | One singer at a time | Removing clashing stems significantly raised listener ratings (Mosaikbox) |
| P8 | Never cut a chorus in half; leave at its end | Club Ready DJ School |
| P9 | Key is matched by choosing songs, rarely by shifting pitch | 2.5% of tracks shifted, 94.3% of those by one semitone (Kim) |
| P10 | Big tempo jumps are hidden by a build-up or a break, and land on an instantly recognisable part | Deep Bhamra, Crossfader, Club Ready |
| P11 | Build-up: loop a vocal or melody (not drums) 4→2→1→½ beats with rising high-pass and echo | DJ Carlo |
| P12 | Tempo ramps take 8–16 bars | 128→150 in 8 bars, 104→126 in 16 (Crossfader) |
| P13 | Echo-out: one-beat echo, four repeats, next song lands on the fifth | Digital DJ Tips |
| P14 | Mashup: next song's vocal over the current song's chorus, current vocal muted | DJ Carlo |
| P15 | Dramatic tricks only once or twice a set | Club Ready DJ School |

Weak or missing evidence: how often DJs add their own drums was not measured. A bass-drop measurement around song
changes was inconclusive (82% vs 66% at random points in the same set), so P6 rests on tutorials and Mosaikbox.

## Measured from five finished DJ sets (2026-12-28, evening)

The owner asked to study ready-made sets and tune the mixer to match. Seven stretches of five Bollywood/Punjabi sets
(DJ Xirex twice, AVNEET, What Da Shash, Smoky Beatz) were lined up beat by beat with the original recordings: 55 song
plays, 44 clean changes. Tempo was measured on those and Kid Local: 249 changes. The method was checked on our own mix,
where the right answer is known.

| What | DJs | Our mix before | Rule now |
|---|---|---|---|
| Where a song takes over | 39 of 39 in its first 80 s, median 0:21 | median about 2:06, latest 3:05 | near 0:20, by 1:20 at the latest |
| Tempo step between songs | 48-96% of changes within 1%; over 8% almost never | +20%, then +32% | hold or creep up, 8% at most if the songs allow |
| Speeding songs up or down | -5% to +10%, half within about 2% | up to 8% either way | -5% to +10% |
| Seconds per song | set medians 59-96 | target 80 | target 70 |
| Bass swap | median gap 0 beats, middle half within 4 | 0 | unchanged (P6 is now measured, not just taught) |
| Old song gone after the swap | median 11 beats, middle half 2-18 | faded over 32 | fades over 16, new song comes in over 16 |
| Bass held back, then dropped | 9 of 44 changes | only when the tempo jumped | about one change in five |
| New song heard 14+ beats early | 9 of 44 | mashups | unchanged |
| Level through a change | within about 4 dB, dips rarely below 8 | jumps of up to 5 dB | songs enter at full level, pauses avoided |
| Keys | neighbours only slightly closer than chance | matched | still matched, it costs nothing |

Not settled: what exactly they start on. "Where the singing starts", "where it gets louder" and similar cues did no
better than "20 s in" on 20 songs (a fitted formula scored 25% on songs it had not seen). Timing was only good to a few
beats, so whether they start on 8-bar lines was not measured. Fades under drums alone may be missed.

## Hooks and build-ups (2026-12-29)

Harsh heard famous lines missed or cut in the 29-song mix. Two causes: songs were left just before their hook or came in
halfway through it, and singers changed exactly on the bar line, which clipped a first word 8 times and a last line 9
times in 29 songs.

- `hooks.py` finds the famous part from timed lyrics (lrclib: title line and most repeated lines) and YouTube's
  most-replayed curve. The result is kept in `hook.json` beside the stems. Without either, the choice is by sound alone.
- lrclib has several versions of most lyrics, and some are timed for another cut or lack a chorus. Taking the nearest length
  put Kala Chashma, Proper Patola, Chammak Challo and Kar Gayi Chull seconds off, so the version whose lines are shown
  while somebody sings wins (`fitting`).
- Afghan Jalebi plays without its title line: the beat can't be followed from 0:28 to 1:05, where it is sung.
- A slot gains for holding the famous part and loses for starting or ending inside it. Singers now change in the quietest
  moment near the bar line (`sing_in`, `sing_out`), while the bass still changes on it.
- Eleven more DJ sets were downloaded. Our slot was compared with the part a DJ played in the 32 songs that matched well
  enough: 72% shared (68% before), start 9 s and end 7 s off in the middle case. Tuned: `FAMOUS` 5, `START` 12.
- `builds.py` has six build-ups (chant, rocket, tihai, fake, brake, roll) that take turns, all 32 beats long. Blends take
  turns between swap, sweep and throw. Which ones stay is Harsh's choice after hearing `buildup_demo.mp3`.
- The app does not play these styles yet: it uses the old build-up and the plain blend.

## Rules the program follows

Written before the measurements above. Where the two disagree (tempo zones, fade lengths, slot length, which part of the
song is played, how often build-ups happen), the table above is what the code does.

**Set order (P2, P3, P4).** Group songs into tempo zones. A zone has one tempo and every song in it plays at that tempo
within ±8%; half and double time count as equal. Songs no longer glide back to their own tempo inside a zone. Minimise the
number of zones, then order songs inside a zone by key distance and rising energy. Zones go slow to fast. Sets longer
than 45 minutes are dealt into several climbs of 30-45 minutes, each slow to fast, so the set resets and climbs again and
always ends on a high **(my call)**. The 8 test songs form 3 zones (89, 121 and 148 BPM). By tempo alone that allows 5
blends, but two songs have unreliable beats (below), so expect 3 blends out of 7, against 2 in October.

**Length (my call).** Every song plays once, so the number of songs sets the length: about 45 songs an hour. The 8 test
songs make about 11 minutes.

**Which part of each song (P1, P8).** Score every 8-bar phrase on loudness, vocals present and how often it repeats (chroma
similarity to other phrases). The best run is the hook. Play the phrase or two leading into it, the hook, and stop at
a phrase end. Instrumentals use loudness and repetition only.

A slot is 60–120 s, target 80 s **(my call)**, counted from the moment a song takes over (its bass comes in) to the moment
the next one does. The hook's last bar is that hand-over: the next song fades in under the final 8 bars of the hook, and
the outgoing song fades out over the 8 bars after it, its singer already finished.

Bar positions come from the downbeats inside the chosen slot, not the whole song: "So I Downloaded A Tropical House
Sample Kit" shifts its bars by one beat halfway through, and one global bar count gets the second half wrong.

**Transitions**
- *Blend* (same zone): 16 bars, bass swap at bar 8 on a downbeat, vocals handed over (P5–P7). Mostly as coded today.
- *Mashup* (same zone, B has vocals): A's hook plays once with its own singer. It then repeats as an instrumental for 8
  bars under the vocal phrase that leads into B's hook, and B's hook lands with B's own beat (P14). Needs key distance
  0–1, either as recorded or after shifting B by one semitone, in which case B stays shifted for its whole slot (P9).
  At most every third change **(my call)**, best-fitting pairs first.
- *Build-up* (zone goes up): over 8 bars, loop A's last vocal or melody 4→2→1→½ beats, high-pass and echo rising,
  drum roll and riser, tempo gliding to the new zone, impact, then B's hook on the one (P10–P12).
- *Echo-out* (zone goes down, or anything else fails): P13, landing on B's hook.
- The same non-blend transition is never used twice in a row unless nothing else is possible, and at most two full
  build-ups per climb unless a zone change needs one (P15).

**New beats.** Kick, clap, hat, roll, riser and impact are synthesised, adapted from ai-remixmate's `beat_synth.py` (MIT, keep
the notice). Dhol loops are cut from the drum stem of the owner's own songs **(my call)**: they sound real and need no
sample licence. Drums go under a song only when its own drums are weak, or for the second half of a hook, always
quieter than the song. Never under more than about a third of the mix **(my call)**.

**Uncertain beats.** If fewer than half of a song's detected downbeats agree on where the bar starts, use only echo-outs
into and out of it, add no drums, and name the song in the output so the owner can drop it. This is true of BhanFract_4 and
BhanFract_11 (33% each, where chance is 25%; the other six score 64–100%). Improving the beat tracking itself is out of
scope unless the owner's real Punjabi songs turn out to have the same problem.

## Constraints

- RTX 3050 with 6 GB, 15 GB RAM, Python 3.12 available. **Disk: 7.6 GB free.** The AI packages are a 3.2 GB download and
  larger unpacked. If they don't fit, the CPU-only build of torch is the fallback (slower analysis).
- The old Python environment is gone. Declare dependencies inside `automix.py` (PEP 723) so `uv run automix.py`
  rebuilds it.
- The cache holds only vocals (about 14 MB a song). Drums and bass are now needed too, so songs are analysed again. Keep
  stems only for the part of the song that is used: roughly 20 MB a song, so about 3 GB for a 3-hour party.
- The 8 test songs can't prove the main use case: the three bhangra ones are almost entirely instrumental. Hook picking
  and mashups must be tuned on 10–15 songs the owner would really play.
- Song files are read, never modified. Mixes are for the owner's own parties; public release would need licences.

## Build order

Each stage ends with a mix for the owner to hear, and the next starts after their feedback.

1. **Quick-mix:** environment, zones, hook picking, blends at zone tempo.
2. **Mashups:** extra stems, mashup transition.
3. **New beats:** drum synth, dhol loops, build-ups, drum layer.

## How we know it works

`test_automix.py` keeps passing and gains a small check per rule (zones, slot length, phrase-aligned exits, loop
lengths). After each render the program checks its own output and prints any failure: beats of both songs within 20 ms
during blends, no gap over 0.3 s outside an echo-out, no clipping, every slot 60–120 s. Whether it sounds good is
judged by the owner's ears, on songs they would really play.

## Left to the builder

Scoring weights, filter curves, drum patterns and levels, function layout, stem file format.
