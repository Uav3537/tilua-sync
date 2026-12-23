# tilua-sync

Keeps a Roblox Studio place the same as a project's `src`. Put `.tilua`, `.luau`,
`.model.json` and the rest in `src` and they are in Studio; there is no Rojo to
run, and no sourcemap to wire up.

```bash
npm i -g @tilua/sync     # or `npm link` in this repository
tilua-sync init          # in the project's folder, new or a Rojo project already
npm run dev              # the same as `tilua-sync connect`
```

The command is `tilua-sync`. In a project, `tilua` is `@tilua/compiler`'s
command (`node_modules/.bin/tilua`), so this package's commands are written
`tilua-sync` everywhere, and the `dev` script `init` adds runs
`tilua-sync connect`.

`tilua-sync init` installs the Studio plugin; restart Studio once to load it. Its window
shows the projects being served: press **Connect** on yours. The **tilua-sync** button
in the Plugins tab shows or hides the window.

## What it overwrites

The place is split by the project file, by Rojo's own rule:

| In `default.project.json` | In Studio |
| --- | --- |
| A node with `$path`, and everything a file makes | The project's. Studio is overwritten: what is not in the files goes |
| A node without `$path` (a service, a named instance) | Its `$properties` are set; everything else under it stays |
| Not in the project | Left alone. Its names and classes come back as types |

`$ignoreUnknownInstances` and a `.meta.json` change the first two, as in Rojo.
`Terrain` and `Camera` are never removed.

What Studio has and the project does not is written to the sourcemap tilua reads
(`.tilua/sourcemap.json`, merged with the project's tree), so
`game.ReplicatedStorage.PlacedInStudio` is typed. Only names and classes come
back — never scripts or properties. The last tree is kept in
`.tilua/sourcemap.studio.json`, so the types are there with Studio closed.

A sync is one undo step in Studio. There is no sync back: what the project owns
is the files'. While connected, an edit made to it in Studio is put back about a
second later. Something dragged into it returns to where it came from, and
something made there goes to `ServerStorage.TiluaSyncHeld`: **Show held items** in
the window selects that folder, to take it from there. Everything else is Studio's.

## Developing and production builds

`tilua-sync connect` compiles as `"type": "developing"`, whatever the config says:
the type libraries leave out what protects a live game (`bridge`'s encryption,
`guard`'s check), and the scripts refuse to run outside Studio, where they kick
every player.

**Publish with `tilua-sync publish`** ([Publishing](#publishing)), which sends the
production build first, as what is in Studio is what goes live. To play-test the
protected build, run `tilua-sync connect --type production`. `tilua-sync status`
shows which of the two the last build was. A `.tilua` sent by `tilua-sync run` is
always a developing build.

An `@tilua/compiler` from before build types makes a production build either way,
and `connect` says so.

## Publishing

```bash
npm run publish          # the same as `tilua-sync publish`; `init` adds the script
```

It builds for production, waits until Studio has that build, and presses
**Alt+P** (Publish to Roblox) in the window of the connected Studio. It returns
once Studio's log says the place was published. Windows only.

- **With `npm run dev` running**, that `connect` does it: what changes on disk
  meanwhile waits, and `run` and `play` are refused. Then the developing build
  goes back, with those changes.
- **Without it**, `publish` serves the folder itself until it is done, and Studio
  is left with the production build.
- The window is the process at the other end of the plugin's connection, so
  another place open beside it is never published. With two connected windows it
  stops, and says so. So does an unpublished place, a play test, or a dialog open
  in Studio.
- Studio comes to the front for about a second: do not type then. It waits for Shift,
  Ctrl and Alt to be let go.
- A type error stops it, unless `--noCheck`. `--timeout <seconds>` (120) is how
  long each step in Studio may take.
- If Studio does not say how the publish ended, Studio keeps the production build,
  as a late publish of a developing one would kick every player. Publish again,
  or restart `connect`, to go back.
- Alt+P has to still be Studio's shortcut for Publish to Roblox.

In Team Create, Roblox's server publishes its own copy of the place. Nothing says
when that copy has the last sync, so `publish` gives it 3 seconds.

## Which place

Nothing is overwritten until it is allowed:

- With `"servePlaceIds"` in the project, only those places can connect, and they
  connect by themselves.
- Otherwise a project syncs into one place: the last one **Connect** was clicked
  for. It is saved in the project's `.tilua/place.json`, on this computer, and
  connects by itself from then on. Any other place takes a click, and a second
  one to confirm that it is overwritten and becomes the project's place.
- An unpublished place (`PlaceId` 0) cannot be told from another, so it is never
  saved: it takes a click each time `tilua-sync connect` or Studio starts.

`tilua-sync connect` checks this too: a place that is not allowed is sent nothing.

The window lists every project being served, on ports 34880 to 34884: its folder,
port, build type (`developing` or `production`), the place it syncs into, and
whether its last build failed. A place has one project at a time: **Switch to this**
lets the one before go. When several projects sync into the open place, none
connects by itself until you choose. Studio windows of different places can each
have their own project.

**Disconnect** stops it until the next click, and forgets the saved place.

The plugin and `tilua-sync` have to be the same version. When they are not,
nothing connects: `connect` prints an error, `status` and `run` give the reason,
and the window shows **Version mismatch** with both versions (other projects still connect). `connect` installs
its own plugin as it starts, so restart Studio; if the mismatch stays, the running
`connect` is the older one, so restart that.

## Rules

As Rojo 7.7, checked against `rojo sourcemap` by `npm test`.

| File | Instance |
| --- | --- |
| `*.server.lua(u)` | `Script` |
| `*.client.lua(u)` | `LocalScript` |
| `*.plugin.lua(u)` | `Script`, `RunContext` Plugin |
| `*.lua(u)` | `ModuleScript` |
| `init.*` of those, `init.csv` | The folder it is in becomes that instance |
| `*.model.json(c)` | What it describes |
| `*.meta.json(c)` | Changes the instance beside it, or `init.meta.json` its folder |
| `*.project.json`, `default.project.json` in a folder | A nested project |
| `*.json(c)`, `*.toml`, `*.yaml`, `*.yml` | `ModuleScript` returning the data |
| `*.txt` | `StringValue` |
| `*.csv` | `LocalizationTable` |
| `*.rbxm` | The model in it |

The project may say `globIgnorePaths`, `syncRules`, `emitLegacyScripts`,
`servePort` and `servePlaceIds`. Property values are Rojo's, explicit
(`{ "Vector3": [1, 2, 3] }`) or implicit (`[1, 2, 3]`, `"Neon"`).

Not supported: `$id`/`Ref` properties, and syncing Studio's edits back to files.

With a `tilua.config.json`, `tilua-sync connect` compiles `.tilua` with the project's own
`@tilua/compiler`, in memory: no `out` folder, and no file written for code.
`$path`s name `src` itself, and a `.tilua` is the instance a `.luau` of its name
would be. A project set up for Rojo, whose `$path`s read `outDir`, works as it is:
those paths are read from `rootDir`, and `outDir` is neither read nor written. So
does one whose `$path`s name `rootDir` while the config has an `outDir` for the
compiler's `tilua` command: each file, and `_tilua.luau`, is placed where `rootDir` puts it.

A file that does not parse, or a `$path` that is missing, stops the sync: Studio
stays as it was until the files read again.

## Running a script in Studio

```bash
tilua-sync run scripts/count.luau            # a .luau, .lua or .tilua file
tilua-sync run -e "return workspace.Gravity"  # Luau, as it is
tilua-sync run scripts/fix.tilua --json -- a b
```

`tilua-sync run` (or `tilua-sync exec`) hands the script to the place `tilua-sync connect` is syncing (or, with
`--context`, to a play test's server or client: [Play tests](#play-tests)), and shows what it
printed and returned: `print` on stdout, `warn` on stderr, and what it returns
on the last line, tab-separated. An error is shown with its traceback, and the
command exits with 1. Studio runs one script at a time: a `run` sent while it
is still in another waits for that one to end (`tilua-sync status` says what
it is running). `--json` writes one line instead:

```json
{"ok":true,"output":[{"kind":"print","text":"hi"}],"values":[{"$type":"Vector3","value":[1,2,3]},null],"error":null}
```

The plugin puts the script in a ModuleScript in ServerStorage (`tilua-cli`),
`require`s it and removes it again. The script is the body of a function, so
line 1 of the file is line 1 of its errors, a `return` at its end is what it
answers, and it gets:

| Name | |
| --- | --- |
| `print`, `warn` | In place of Roblox's: what they get comes back to the command |
| `T.plugin` | The plugin, which a ModuleScript has no global for; nil in a play test (below) |
| `T.inspect(value)` | `value` as `print` shows it |
| `T.selection()` | What is selected in Studio |
| `require` | Copies the module, runs the copy and removes it; in a play test, the game's own (below) |
| `...` | What follows `--` on the command line, as strings |

What is not a string is shown by type: `Vector3 {1, 2, 3}`, `CFrame {...}`,
`Color3 {r, g, b}`, `UDim2 {...}`, `Part Workspace.Baseplate`,
`Enum.Material.Plastic`, and tables as `{1, 2, a = true}`, with
every entry: only past 200,000 values, or 64 tables deep, does it stop, and it says
there how much is left out (in JSON, `{ "$type": "more", "value": n }` at the end of an array, or
`"$more": n` in an object). In JSON a Roblox
value is `{ "$type": "Vector3", "value": [1, 2, 3] }`, an instance
`{ "$type": "Instance", "className", "path" }`, and nil `null`.

Output over 4,000 characters is not printed, as an agent pays for all it reads:
all of it is saved in `.tilua/output`, and what is printed names the file and
shows the first 1,000 characters. An error is still printed. `--full` prints
everything, for a pipe or a redirect. `logs` (which shows the last characters)
and `status` do the same. The last 20 files are kept.

`--json` always prints one line of JSON. Of a table `run` returns, it has the first
200 entries, 8 tables deep; when that leaves anything out, `fullOutput` names
the file with the whole answer. `--full` prints it whole.

A `.tilua` is bundled with what it imports by the project's compiler, as
`"output": "single"` would; its errors name its own lines. A type error stops
it before it runs, unless `--noCheck`. `--timeout <seconds>` (30 by default)
gives up on a script that does not finish; one that never yields cannot be
stopped, and Studio's own script timeout ends it. What the script changes is
one undo step.

In the edit DataModel `require` never reaches Roblox's cache of modules: a module the script
requires is copied into ServerStorage, required, and removed, so each run reads
it as Studio has it now, and nothing of it stays for the next. What that module
requires goes the same way, and within one run each module runs once. The copy
gets the module itself as `script`, so `script.Parent.Config` and
`require("./Util")` (`./`, `../`, `@self/`, `@game/`) find what the module
would. Its `print` and `warn` come back too, and its errors name it as the
module (`ReplicatedStorage.Shared.Shop:12`), or as the `.tilua` line it came
from.

What the script sets going ends with it. It reaches the game through
stand-ins that note what it does: when it returns, raises or times out, every
connection it made (`Connect`, `Once`) is disconnected, every thread it started
(`task.spawn`, `task.delay`, `task.defer`, `coroutine`, `spawn`, `delay`) is
cancelled, `BindToRenderStep` and `BindAction` are unbound, and a function of
it that something still calls does nothing. Its globals, `_G` and `shared` are
its own. To the script the stand-ins are the instances: `typeof` says
`Instance`, `==` holds, and what it hands to Roblox is the real one. What it
changed in the place stays, as one undo step.

Only the commands can have Studio run code, or read its output: `tilua-sync connect`
writes the port and a fresh token to `.tilua/connect.json`, and answers
nothing without that token. The place has to be syncing (connected) to take a
script.

## Play tests

```bash
tilua-sync play                                      # Studio's Play: a server and a client
tilua-sync play --run                                # Studio's Run: a server only
tilua-sync run -e "return #game.Players:GetPlayers()" --context server
tilua-sync run check.luau --context client           # the client (--player <name> picks one of several)
tilua-sync logs --since 1m --level error             # what the test said
tilua-sync stop                                      # Studio's Stop
```

`tilua-sync play` waits until what is on disk is in Studio, as `status --wait`
does (after a build that failed, it tests what Studio has), asks the place's
plugin to start a play test (`StudioTestService`), and returns once the test's server, and in Play mode its
client, have found `connect` and take scripts; it says which
(`server, client:Player1`). It refuses while a test is running.
`--timeout <seconds>` (60) is how long it waits for the files, and then for them.

Studio's own Play button does not wait: started while a build is running, the
test has the build before it. It never has half of one, as each build goes into
Studio in one step.

`run --context server` and `run --context client` then run a script in that
DataModel, as `run` does in the edit one: the same `print`, `T.inspect`,
`require` and errors, and what it sets going ends with it — except that
`require` there is Roblox's own: the module is the one the game's scripts
required, cached with theirs, so the script reads and changes the state the game
has (`require(RS.PlayerData).get(player)`). What the module returns is shared,
not copied: a table read through it is the game's table, and an instance handed
to its functions is the game's instance.

For that the script runs as the game's scripts do, not as the plugin: a plugin
has a Luau VM and a cache of modules of its own, and no table or function
passes between the two. The first script a test's DataModel takes, the plugin
puts a runner in the game (`TiluaSyncRun`, not `Archivable`: a Script in
`ServerScriptService`, or a LocalScript in the client's `PlayerScripts`), and
hands it each script. So in a play test the script has a game script's
permissions: it cannot read or set a script's `Source`, or call what only a
plugin may (`RunService:IsEdit()`, `T.plugin`, `T.selection()`). In a client
the script's module is put in `ReplicatedStorage`, where only that client sees it.
Roblox lets no client send HTTP, a plugin's included, so a client's scripts,
their answers and its output go through the test's server: its plugin puts a
RemoteEvent, `TiluaSyncRelay` (not `Archivable`), in `ReplicatedStorage` for the
test's length, and the game's scripts see it there.
What it changes is the test's, and goes with it. The test's output is in
`tilua-sync logs` (`--context server`, `--context client`).

`tilua-sync stop` asks the test's server to end it (`StudioTestService:EndTest`,
then `RunService:Stop` if the test is still there, as for one Studio's own Play
button started), and returns once the test's DataModels are gone. `tilua-sync status` says while a test is running,
and which of its DataModels take scripts.

## Status

```bash
tilua-sync status                 # which place is connected, and whether it has the files as they are
tilua-sync status --wait          # first wait until what is on disk now is in Studio
tilua-sync status --wait && tilua-sync run scripts/check.luau
```

`tilua-sync status` shows each place that connected, when it last got a change, and the
last build: when Studio did not get it, why (a file that does not parse, a
`$path` that is missing, a module that does not compile), and what the
compiler said, and which script sent by `run` Studio is running, if any. It
exits with 0 when Studio is up to date, and 1 when it is not.

`--wait` waits for a build that read the files after their last change on
disk — the watcher's, or one it starts — and then for the place to apply what
it sent. Right after an edit, it is how a `run` knows it is not looking at the
old code. It gives up after `--timeout` seconds (60), and does not wait for a
build that failed. `--json` writes it all as one line.

## Logs

```bash
tilua-sync logs                          # everything kept
tilua-sync logs --since 5m --level error
tilua-sync logs --context server --follow
```

The plugin listens to Studio's output in every DataModel it runs in: the edit
one, and in a play test the server's and each client's; `connect` keeps the
last 50,000 lines, and `logs` says how many earlier ones are gone. Each line says where it came from (`[edit]`, `[server]`,
`[client:Player1]`). A place in a compiled file is named as the `.tilua` line
it came from: `ReplicatedStorage.Shared.Shop:12` is `src/shared/Shop.tilua:9`,
including the copies a play test makes into `PlayerScripts`, `PlayerGui`, the
`Backpack` and the character. That takes an `@tilua/compiler` that says where
each line it compiles came from (`BundleFile.lines`).

`--since` takes `30s`, `5m`, `1h`, `12:03`, `12:03:04` or a date; `--level`
`info`, `warn` or `error` (and above); `--context` `edit`, `server` or
`client`. `--follow` keeps printing as lines come. `--json` writes a line of
JSON for each, with Studio's own text as `raw`.

## Development

```bash
npm test          # needs rojo and luau on the PATH; its parts, test:sync, test:places
                  # and test:publish, can run at the same time
npm run build
npm run typecheck
```

The tests compare the tree with `rojo sourcemap`, run the server over HTTP, run
the plugin under `luau` against the mock of Studio in `test/mock.luau`, and run
`tilua-sync run` against the server.
