"use strict";
// The desktop shell: starts the Python side (server.py), shows its page in a window, and takes it down on exit.
const { app, BrowserWindow, dialog, ipcMain, powerSaveBlocker, shell } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, ".."), MIXES = path.join(os.homedir(), "Music", "Mixes");
const settingsFile = () => path.join(app.getPath("userData"), "settings.json");
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
let win, engine, origin = null;

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

function savedFolder() {
  const given = process.argv.slice(2).find((a) => !a.startsWith("-") && path.resolve(a) !== ROOT && isDir(a));
  if (given) return path.resolve(given);
  try { const f = JSON.parse(fs.readFileSync(settingsFile(), "utf8")).folder; if (isDir(f)) return f; } catch { /* first start */ }
}

async function pickFolder() {
  const r = await dialog.showOpenDialog(win, { title: "Choose your music folder", defaultPath: path.join(os.homedir(), "Music"), properties: ["openDirectory"] });
  return r.canceled ? undefined : r.filePaths[0];
}

function note(title, text) {
  const safe = (s) => s.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
  return win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(`<title>automix</title><body style="margin:0;height:100vh;display:grid;
    place-content:center;gap:12px;background:#0e0b0d;color:#f1e9e4;font:16px 'Roboto Condensed',sans-serif;text-align:center">
    <h1 style="margin:0;font:400 56px 'League Gothic','Roboto Condensed',sans-serif">${safe(title)}</h1><pre style="margin:0;font:inherit;color:#b3a5ab;white-space:pre-wrap;max-width:70ch">${safe(text)}</pre>`));
}

function start(folder) {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify({ folder }));
  if (engine) { engine.replaced = true; engine.stdin.end(); }
  origin = null;
  note("Starting automix", "Reading your songs. The very first start also downloads its audio packages, which can take several minutes.");
  // stdin stays open for as long as this window lives; server.py quits when it closes
  const p = engine = spawn("uv", ["run", "--script", path.join(ROOT, "automix.py"), folder, "--app"], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  p.stderr.on("data", (b) => { process.stderr.write(b); err = (err + b).slice(-1500); });
  p.stdout.on("data", (b) => {
    out = (out + b).slice(-4000);
    const m = /^PORT (\d+)$/m.exec(out);
    if (m && !origin && p === engine) { origin = `http://127.0.0.1:${m[1]}`; win.loadURL(origin + "/"); }
  });
  p.on("error", (e) => { err += e.code === "ENOENT" ? "The program 'uv' is not installed. automix needs it to run its Python side." : String(e); });
  p.on("close", () => { if (!p.replaced && win && !win.isDestroyed()) { origin = null; note("The music engine stopped", err.trim() || "It gave no reason. Start automix again."); } });
}

ipcMain.handle("pick-folder", async () => { const f = await pickFolder(); if (f) start(f); });
ipcMain.handle("reveal", (_, file) => { if (path.dirname(path.resolve(String(file))) === MIXES) shell.showItemInFolder(path.resolve(file)); });

app.whenReady().then(async () => {
  win = new BrowserWindow({
    width: 1720, height: 1000, minWidth: 1100, minHeight: 700, backgroundColor: "#0e0b0d", title: "automix", autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), backgroundThrottling: false },
  });
  win.removeMenu(); // its shortcuts (Ctrl+R, Ctrl+W) would stop the music
  // the only second window is the party screen, for a TV or projector
  win.webContents.setWindowOpenHandler(({ url }) => (origin && url === origin + "/show"
    ? { action: "allow", overrideBrowserWindowOptions: { width: 1280, height: 720, minWidth: 320, minHeight: 200, autoHideMenuBar: true, backgroundColor: "#2a0f26", title: "automix party screen", webPreferences: { preload: undefined, backgroundThrottling: false } } }
    : { action: "deny" }));
  win.on("closed", () => app.quit()); // the party screen does not outlive the decks
  win.webContents.on("will-navigate", (e, url) => { if (!origin || new URL(url).origin !== origin) e.preventDefault(); });
  powerSaveBlocker.start("prevent-display-sleep");
  const folder = savedFolder() || await pickFolder();
  if (folder) start(folder); else app.quit();
});
app.on("window-all-closed", () => app.quit());
app.on("quit", () => engine && engine.stdin.end());
