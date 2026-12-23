/**
 * The Studio window behind a connection, and its Publish to Roblox (Alt+P).
 *
 * No API publishes a place open in Studio: a plugin may not, and Open Cloud
 * refuses one open in Team Create. So the key is pressed in the window, and
 * what came of it is read from Studio's own log. Windows alone.
 *
 * The window is found by the plugin's connection: Windows says which process
 * has the other end of it. A title or a place's id could be another window's.
 */
import { execFile } from "node:child_process"
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** What `connect` does to Studio's window; the tests give their own. */
export interface StudioControl {
    find: typeof findStudio
    press: typeof pressPublish
    follow: typeof followLogs
}

/** The key may have been pressed, or not: the script pressing it was cut short. */
export class PressUnknown extends Error {}

export interface StudioProcess {
    pid: number
    /** When it started, in ms: what its log is named by. */
    startedAt: number
    title: string
}

const NATIVE = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public static class TiluaWindow {
  delegate bool Each(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint which);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int how);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool on);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);

  public static string Title(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }

  // The main one alone: a widget undocked from it has another title, or an owner.
  public static IntPtr MainWindow(uint pid) {
    var found = new List<IntPtr>();
    EnumWindows((h, l) => {
      uint owner; GetWindowThreadProcessId(h, out owner);
      if (owner == pid && IsWindowVisible(h) && GetWindow(h, 4) == IntPtr.Zero && Title(h).EndsWith("Roblox Studio")) found.Add(h);
      return true;
    }, IntPtr.Zero);
    if (found.Count != 1) throw new Exception("Studio (process " + pid + ") has " + found.Count + " main windows, not one");
    return found[0];
  }

  static void Front(IntPtr h) {
    // Windows lets only what shares the foreground's input take the foreground.
    uint pid; uint theirs = GetWindowThreadProcessId(GetForegroundWindow(), out pid), mine = GetCurrentThreadId();
    AttachThreadInput(mine, theirs, true);
    BringWindowToTop(h); SetForegroundWindow(h);
    AttachThreadInput(mine, theirs, false);
  }

  static bool KeyDown() {
    // Shift, Ctrl, Alt, both Windows keys, P: any of them held makes it another shortcut.
    foreach (int key in new[] { 0x10, 0x11, 0x12, 0x5B, 0x5C, 0x50 }) if ((GetAsyncKeyState(key) & 0x8000) != 0) return true;
    return false;
  }

  public static void Publish(uint pid) {
    IntPtr h = MainWindow(pid);
    if (!IsWindowEnabled(h)) throw new Exception("a dialog is open in Studio: close it, and publish again");
    for (int i = 0; KeyDown(); i++) {
      if (i == 50) throw new Exception("Shift, Ctrl, Alt, Windows or P is held down");
      Thread.Sleep(100);
    }
    IntPtr before = GetForegroundWindow();
    bool minimized = IsIconic(h);
    if (minimized) ShowWindow(h, 9);
    Front(h);
    Thread.Sleep(500);
    if (GetForegroundWindow() != h || KeyDown()) throw new Exception("Studio's window could not be brought to the front");
    keybd_event(0x12, 0x38, 0, UIntPtr.Zero); keybd_event(0x50, 0x19, 0, UIntPtr.Zero);
    Thread.Sleep(60);
    keybd_event(0x50, 0x19, 2, UIntPtr.Zero); keybd_event(0x12, 0x38, 2, UIntPtr.Zero);
    Thread.Sleep(700);
    if (before != h && before != IntPtr.Zero && GetForegroundWindow() == h && IsWindowEnabled(h)) Front(before);
  }
}
'@
`

/** Runs `script`, and answers what it printed. */
function powershell(script: string): Promise<string> {
    // A `throw` alone would come back as a page of CLIXML.
    const guarded = `try { ${NATIVE}\n${script}\n} catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; [Console]::Error.WriteLine('tilua: ' + $e.Message); exit 1 }`
    return new Promise((done, fail) => {
        execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(guarded, "utf16le").toString("base64")],
            { windowsHide: true, timeout: 30_000 }, (error, stdout, stderr) => {
                if (!error) return done(stdout)
                if (error.killed) return fail(new PressUnknown("Windows PowerShell did not finish in 30s"))
                fail(new Error(/^tilua: (.*)$/m.exec(stderr)?.[1].trim() ?? (stderr.trim() || error.message)))
            })
    })
}

/** The Studio at the other end of a connection open now: from its port `from`, to this server's `to`. */
export async function findStudio(from: number, to: number): Promise<StudioProcess> {
    const out = await powershell(`
$c = @(Get-NetTCPConnection -LocalPort ${from} -RemotePort ${to} -State Established -ErrorAction SilentlyContinue)
if ($c.Count -ne 1) { throw 'the plugin''s connection was not found' }
$p = Get-Process -Id $c[0].OwningProcess
if ($p.ProcessName -ne 'RobloxStudioBeta') { throw ('the place is connected from ' + $p.ProcessName + ', not from Roblox Studio') }
$at = [DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds()
@{ pid = $p.Id; startedAt = $at; title = [TiluaWindow]::Title([TiluaWindow]::MainWindow([uint32]$p.Id)) } | ConvertTo-Json -Compress`)
    return JSON.parse(out) as StudioProcess
}

/** Bring that Studio to the front, press Alt+P, and go back to the window before.
 *  When this fails, the key was not pressed, unless it is a `PressUnknown`. */
export async function pressPublish(studio: StudioProcess): Promise<void> {
    await powershell(`[TiluaWindow]::Publish([uint32]${studio.pid})`)
}

export const studioControl: StudioControl = { find: findStudio, press: pressPublish, follow: (studio) => followLogs(studio) }

/** What a publish came to. `refused`: Studio did not begin one. */
export type PublishOutcome = { state: "waiting" | "started" | "published" } | { state: "refused" | "failed"; why: string }

/** Reads that from what Studio logged since the key. */
export function publishOutcome(text: string, place: string): PublishOutcome {
    if (new RegExp(`\\[FLog::StudioPublishStatusLabel\\] Publish succeeded for placeId ${place}\\b`).test(text)) return { state: "published" }
    const refused = /canPublish: refused, ([^\r\n]+)/.exec(text)
    if (refused) return { state: "refused", why: refused[1].trim() }
    const failed = /\[FLog::PublishSessionStateController\] Go to (Publish\w*(?:Fail|Cancel|Error)\w*)/.exec(text)
        ?? /\[FLog::LocalPlacePublishRequestMediator\] (server publish request timed out)/.exec(text)
    if (failed) return { state: "failed", why: failed[1] }
    return { state: /publish request routing through state machine/.test(text) ? "started" : "waiting" }
}

/** How far a log's name and its Studio's start may be apart. */
const SAME_START_MS = 15_000

/** The logs in `folder` a Studio started at `startedAt` may be writing: a log is
 *  named by when it began (`..._20261223T131530Z_Studio_...`), not by its process. */
export function studioLogs(startedAt: number, folder: string): string[] {
    return readdirSync(folder).filter(name => {
        const at = /_(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z_Studio_.*\.log$/.exec(name)
        if (!at) return false
        const [year, month, day, hour, minute, second] = at.slice(1).map(Number)
        return Math.abs(Date.UTC(year, month - 1, day, hour, minute, second) - startedAt) <= SAME_START_MS
    }).map(name => join(folder, name))
}

/** Studio's logs, to be read from where they end now. */
export function followLogs(studio: StudioProcess): () => string {
    const folder = join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Roblox", "logs")
    const files = studioLogs(studio.startedAt, folder).map(path => ({ path, from: statSync(path).size }))
    if (!files.length) throw new Error(`Studio's log was not found in ${folder}, so whether it published could not be known`)
    return () => files.map(({ path, from }) => tail(path, from)).join("\n")
}

function tail(path: string, from: number): string {
    const file = openSync(path, "r")
    try {
        const bytes = Buffer.alloc(Math.max(0, fstatSync(file).size - from))
        return bytes.toString("utf8", 0, readSync(file, bytes, 0, bytes.length, from))
    } finally {
        closeSync(file)
    }
}
