// Task 41's Electron baseline: one window that loads the agenv ui address given as the last
// argument and prints, once the page has loaded, how long that took from process start.
const { app, BrowserWindow } = require("electron")
const url = process.argv.at(-1)
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 1280, height: 800, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  win.webContents.once("did-finish-load", () => process.stdout.write(JSON.stringify({ shell: "electron", ready: true, ms: Math.round(performance.now()), pid: process.pid }) + "\n"))
  win.loadURL(url)
})
