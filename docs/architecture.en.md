# TasmoFlow architecture

*Version française : [architecture.fr.md](architecture.fr.md)*

TasmoFlow leaves the firmware untouched: the interface is a Berry extension (`.tapp`) that
opens a second HTTP server on the gateway. Tasmota's main server cannot add headers from Berry;
this second server can.

The findings below come from Tasmota's source code, `development` branch, commit
`b7994b52c47777ea3f125723f2ba5db6d3669397` (5 November 2026). They are being checked on a
real ZB-GW03 (see the [test plan](#test-plan-on-the-gateway)).

## Two servers on the gateway

| Port | Server | Role |
| --- | --- | --- |
| 80 | Tasmota's web server | "TasmoFlow" button in the main menu, `/tf` page protected by the web password |
| 8384 | `tf_http.be`, Berry asynchronous server | JSON API, event stream, local copy of the interface; CORS and `Content-Encoding` headers; [only while an interface is open](#api-server-on-demand) |

The `/tf` page gives the interface the API address and a 128-bit token, created at first
start and kept in `persist`. Every `/api/*` route requires this token (`t` parameter); only
`/local.js` (the local copy of the interface) is public.

### API server on demand

RAM is the critical resource, so the port 8384 server (`tf_http.be`) is not started at boot
(v0.1):

- `/tf`, once the password check has passed, starts it. `tf_http.be` is compiled at that moment
  (`load_module()`, `introspect.module('tf_http', true)`: loaded **without cache**, so
  `tasmota.gc()` frees it when the server stops): no RAM is spent while no interface is open.
  A plain `import` would cache the module for good, and fails at run time anyway: Tasmota only
  keeps the `.tapp` folder in `sys.path` while it loads the extension, so `load_module()` adds
  it back around the call. `tf_rules.be` (rule API, v0.2) is loaded the same way, with the
  server, and dropped with it.
- `/tf?w=1` also starts it, **without password and without returning any data**. It lets an
  interface open on another gateway wake this one (see [Several gateways](#several-gateways));
  the API itself still requires the token.
- The server stops after 5 minutes (`IDLE_MS`) without a request and without an open event
  stream. Events and the Zigbee and Tuya handlers only exist while it runs.
- An open interface whose event stream drops calls `/tf?w=1` again (at most every 10 s), which
  covers a gateway restart.

### Access to the `/tf` page

`webserver.check_privileged_access()` calls `HttpCheckPriviledgedAccess()`: HTTP Basic
authentication if `WebPassword` is set, then a check of the `Referer` header, which must come
from the gateway (unless `SetOption128 1`). Without a `Referer`, Tasmota refuses and sends
nothing back (`xdrv_01_9_webserver.ino`). `/tf` therefore first answers with a page that
reloads itself when the header is missing.

### Why a second port

- `webserver.content_open()` only sends the headers of `WSHeaderSend()`: `Server`,
  `Cache-Control`, `Pragma`, `Expires`. CORS is only added with `USE_CORS` at build time,
  which the official build does not set (`tasmota/tasmota_xdrv_driver/xdrv_01_9_webserver.ino`).
- The Berry `webserver` module has no function to add a response header
  (`lib/libesp32/berry_tasmota/src/be_webserver_lib.c`).
- The firmware compiles the `webserver_async` class, which handles headers, CORS and
  streamed responses, but does not expose it to Berry. The official Leds Panel extension
  ships its own copy; TasmoFlow does the same (`extension/tf_http.be`).
- The Berry WebSocket server (`be_wsserver_lib.c`) requires `CONFIG_HTTPD_WS_SUPPORT` at
  build time: real time therefore goes through Server-Sent Events on port 8384.

Consequences:

- **Several gateways**: an interface opened on gateway A can call gateway B's API, since
  port 8384 sends `Access-Control-Allow-Origin: *`. It needs B's token (see below).
- **Compressed local copy**: served with `Content-Encoding: gzip`, the browser decompresses it
  itself.
- **Real time**: `/api/events` keeps the connection open and pushes each Zigbee message as
  soon as it arrives, without polling.

### Several gateways

The interface's **Gateways** screen (v0.1):

- **This gateway**: a link `address:port#token` (the token is masked until shown), to copy and
  paste into another gateway's interface. The copy falls back to `execCommand` because the
  Clipboard API needs a secure context, which `http://<gateway>` is not.
- **Other gateways**: name, address and token kept in the browser (`localStorage` of the page's
  address: a list is per address, IP or name, used to reach the gateway). Test, use and remove.
  The header gets a selector as soon as one is saved.
- Switching gateway closes the event stream, clears the devices and reloads everything from the
  other API. B's server may be stopped: the interface first sends `/tf?w=1` to B's port 80
  (an opaque `no-cors` request: only its effect matters), then retries `/api/status` for 5 s.
- Port 80 is assumed for the main server of the other gateways.
- Tokens are not secrets between gateways of the same administrator, but they stay out of the
  interface unless asked for, and out of `/api/status`.

## Loading the interface

1. The browser opens `http://<gateway>/tf`. The page says whether the gateway has a **local copy**
   of the interface for its version (`copy`: 0 none, 1 this version's, 2 another version's).
2. With a copy of this version, the page loads `http://<gateway>:8384/local.js?v=<version>` (the
   copy, gzipped, next to the `.tapp`; no SRI: the gateway checked its SHA-256 when it was saved).
   The version in the address keeps a browser cache from running another version's copy.
3. Otherwise, or if the copy does not load, it loads
   `https://gnatali.github.io/TasmoFlow/vX.Y.Z/app.js` with the SRI hash computed at build time.
   An HTTP page may load an HTTPS script. There is no timeout: nothing else is left to try.
4. If that fails too (no internet and no copy, or a wrong hash), the page says so in one line.
   Tasmota's own pages and console still work.

The script guards against starting twice in one page.

### Test build

`workflow_dispatch` of `build.yml` (job `preview`) publishes `dev/app.js` and `dev/TasmoFlow.tapp`
on GitHub Pages (`tools/publish_pages.sh`, branch `gh-pages`, shared lock with the release job).
`pack_tapp.py --dev` gives that `.tapp` `DIR = "dev"` and an empty `SRI`: the `/tf` page adds
`?t=<millis>` to the address (never cached) and no `integrity`. The version reads
`X.Y.Z-dev.<commit>` and the interface header shows its own build (`TF_BUILD`, esbuild `define`).
Deliberately unpinned: for tests only, the release `.tapp` stays pinned (see "Not unpinned"
below). Reinstalling the `.tapp` is only needed when `extension/` changed. A local copy is only
accepted by the `.tapp` of the same run (`APP_SHA`), and a gateway that has one keeps running it:
delete it (Diagnostics) to see a new run's interface.

A test build also loads **Eruda** (`app/src/devtools.js`, since 23 November 2026, asked for by
Guillaume): a console and inspector inside the page (https://github.com/liriliri/eruda, MIT), to read
errors, logs and requests on a phone. A floating button opens it. Version 3.4.3 from jsDelivr, with
its SRI hash; only when `__BUILD__` is set (`TF_BUILD`, the `preview` job): esbuild drops the code from
a release build. Offline, it is simply not loaded.

### Updating the .tapp

Decision of 11 November 2026: a simple update from the interface, with the **browser as relay**.
The gateway's own HTTPS client (`webclient`, `xdrv_52_3_berry_webclient.ino` of Tasmota, commit
`a281cece`) reserves a 16 KB receive buffer in one piece, accepts any certificate and the free heap is
52 KB with an interface open (the Tuya driver wants 45 KB); the browser's HTTPS connection is
verified and costs the gateway nothing.

1. **Publication.** Each tag publishes on GitHub Pages `latest.json` (`version`, `size`, `sha256`,
   `tapp`) and `vX.Y.Z/TasmoFlow.tapp` (`pack_tapp.py`); a test build publishes `dev/latest.json`
   next to `dev/TasmoFlow.tapp`. A GitHub release asset cannot be fetched by the browser (no CORS,
   redirect), Pages can. The page fetches the manifest, the `.tapp` and the local copy's `app.js.gz` with
   a timestamp in the query (`update.js`, `fresh()`, since 22 November 2026): `cache: 'no-store'` only
   skips the browser's cache, and GitHub Pages' CDN keeps its copy for up to 10 minutes
   (`max-age=600`). A stale `dev/latest.json` with a new `.tapp` made a test update fail with "the
   downloaded file does not have the announced size".
2. **Detection** (`app/src/update.js`, `initUpdate()`, since 18 November 2026; the loader did it
   before): the interface reads the manifest of its channel (`cfg.upd`, no cache) once started.
   *Release*: update if the manifest's version is numerically newer. *Test build*
   (`X.Y.Z-dev.<commit>`): update if the commit differs (commits are not ordered). If so a banner
   over every screen offers **Update** (one click: no confirmation, the banner says the gateway
   will restart) and **Later** (hides it for this visit). It only shows while the page's own
   gateway is shown; a manifest that cannot be read changes nothing.
3. **Room, then transfer** (`app/src/update.js`): first
   `/api/update_check?size=` with the size `latest.json` announces; if it does not fit, the page says
   so with the sizes (needed, available, of which the old `.bak`) and downloads nothing. Then download
   of the `.tapp` from Pages, and pieces of 1,500 bytes in base64 (2,000 characters, under
   `MAX_BODY`) to `POST /api/update?off=&size=`.
4. **Installation** (`extension/tf_update.be`, compiled at the first `/api/update*` request, freed
   with the server: the 7 KB margin of an open interface does not allow more): writes
   `<tapp>.new`, then `/api/update_apply?size=&sha256=` checks the size, the zip header and the
   SHA-256 (1 KB at a time), renames `<tapp>` to `<tapp>.bak` and `<tapp>.new` to `<tapp>` (the
   copy is put back if that fails: `path.rename`, `path.remove`, `path.exists`,
   `be_path_tasmota_lib.c`), answers, and runs `Restart 1` 1.5 s later. The copies never end in
   `.tapp`: Tasmota loads every `*.tapp` of `/` and `/.extensions/`. The official extension manager
   (`extension_manager.be`) writes over the live file without a temporary file or a check; this
   does not. **Room** (`room()`, since 12 November 2026, from the real sizes): while the new file is
   written the installed `.tapp` stays, then only a rename makes it the `.bak`, so the new file needs
   its size (from `latest.json`) plus 20 KB of free space (`UfsFree`). A `.new` left by an
   interrupted update and the previous `.bak` count as available: the `.new` is deleted, the `.bak`
   only when the free space alone is short (the installed `.tapp` is never touched). The check runs
   before the download (`/api/update_check`) and again on the first piece. Before, two new copies
   plus 20 KB were required, whatever the old `.tapp` and `.bak` weighed.
5. **Wait**: the page polls `/api/status` every 2 s (waking the API server with `/tf?w=1`) until
   `tasmoflow` equals the new version, then reloads; after 120 s (`UPDATE_WAIT_MS`) it says the
   restart is taking long and links to Tasmota's home page.

Trust: GitHub Pages, as for the interface; the gateway checks integrity (the SHA-256 of the
manifest), not authenticity. The first update to a version that has this function is manual.

### Local copy of the interface

Decision of 18 November 2026 (Guillaume), replacing that of 9 November (below): the `.tapp` carries
no interface any more. The light interface was 14 KB of its 42 KB and only controlled devices; the
`.tapp` is now about 29 KB. For a browser without internet access the gateway keeps, if asked, a
**local copy of the whole interface** next to the `.tapp`.

- **Publication**: `pack_tapp.py` gzips `app.js` (level 9, fixed date: the same `app.js` always
  gives the same file) into `vX.Y.Z/app.js.gz` (`dev/app.js.gz` for a test build), and writes its
  SHA-256 into `tasmoflow.be` (`APP_SHA`), like the SRI hash of `app.js`.
- **Saving** (Diagnostics screen, *Local copy of the interface*, `CopyPanel` in `update.js`): the
  browser downloads `app.js.gz` from Pages (next to `cfg.cdn`) and sends it with the update's routes
  and `f=js` (`tf_update.be`): room check (the file plus 20 KB; the old copy and a stale `.js.new`
  count as available), `<tapp>.js.new` in pieces, then `update_apply?f=js` checks the gzip header
  (`1f 8b 08`) and that the SHA-256 is the **`.tapp`'s own `APP_SHA`** (not a hash given by the
  browser), renames it to `<tapp>.js` and records the hash in `persist` (`tasmoflow_js`). No restart.
  The name ends in `.js`, never `.tapp`.
- **Use**: `/tf` gives `copy` (`copy_state()`: 1 if `<tapp>.js` exists and `persist.tasmoflow_js`
  equals `APP_SHA`, 2 if it exists with another hash, else 0) and the loader loads `/local.js` first
  (streamed in 1 KB chunks, like any file). `/api/status` gives `copy` too.
- **After an update of the `.tapp`**: the new `.tapp` has another `APP_SHA`, so the copy is another
  version's (2): never loaded; the page loads GitHub and, unless another update is on offer, saves
  this version's copy by itself (`initUpdate()`).
- **Deleting**: *Delete the copy* (`/api/update_drop`) removes `<tapp>.js` and `.js.new` and clears
  `persist.tasmoflow_js`.
- **Room**: about 36 KB of the 320 KB file system (`UfsFree` 248 KB on 18 November 2026), against
  about 28 KB saved by the smaller `.tapp` and its `.bak`.
- **Without internet and without a copy** (first opening, a copy deleted, room short), there is no
  TasmoFlow interface at all, only a line on the page: the accepted cost of the decision. Rules keep
  running on the gateway; Tasmota's own pages stay the last resort.

### Before 18 November 2026: a light interface in the .tapp

Decision of 9 November 2026 (replaced, see above): the full interface on GitHub Pages only, a
**light** one (`app/src/main_lite.js`, same sources, one screen) kept gzipped in the `.tapp` as
`lite.js.gz` and served when GitHub could not be reached, or to offer an update. On 11 November 2026
Guillaume asked for a `.tapp` half its v0.2.0 size (83,069 B): the light interface kept only device
control and the update. The reasons then (file system short: `UfsFree` 148 KB of 320 KB on
9 November 2026; GitHub not a single point of failure for controlling the gateway) gave way to the
`.tapp`'s size: 13.9 KB of its 42.4 KB, with 131 B left in its budget.

What stays from that decision:

- **Not unpinned**: the interface from GitHub stays pinned to the installed version with its SRI
  hash, and the local copy to its SHA-256. An unpinned interface would run whatever GitHub serves in
  a browser holding the gateway's token and full control of Tasmota. Updating it means a new
  `.tapp`, which the update button does (see [Updating the .tapp](#updating-the-tapp)).
- The interface cannot be moved to `https://gnatali.github.io` to manage gateways from one place:
  an HTTPS page calling `http://<gateway>` is blocked (mixed content, Private Network Access). It
  must stay loaded by the gateway's HTTP page.
- The Berry files are **minified** by `pack_tapp.py` (`minify_berry()`), in a release `.tapp` and in
  a test one (`--dev`) alike; the size budget only applies to the release build, which CI builds
  from every commit (a test build may go over it). Minified: no comments, no
  indentation, no blank between a word and a sign; strings untouched, line breaks kept. It checks
  that the token sequence equals the source's, and CI compiles the minified copies and runs
  `tests/tf_http_test.be` on the minified `tf_http.be`. The commented sources stay in `extension/`;
  a line number in a gateway error message refers to the minified file.
- The stores (`store.js`) have no `use()`: after any `set()` the interface renders again from its
  root (`boot.js`, once per task) and Preact only changes what differs.

| Size (bytes) | v0.2.0 | 12 November 2026 | 18 November 2026 (no interface) |
| --- | --- | --- | --- |
| `tasmoflow.be` | 19,516 | 10,741 | 11,536 |
| `tf_http.be` | 25,710 | 7,421 | 7,659 |
| `tf_rules.be` | 9,095 | 4,330 | 4,277 |
| `tf_update.be` | 6,384 | 3,803 | 4,556 |
| `lite.js.gz` | 21,086 | 13,630 | none |
| **`TasmoFlow.tapp`** | **83,069** | **40,920** | **28,927** (budget 42,500) |

Users who want no GitHub at all (`pack_tapp.py --cdn ''`) have no way to get the interface any more
(the copy is downloaded from GitHub Pages): the option only stays for tests.

## Port 8384 API

| Route | Response |
| --- | --- |
| `GET /local.js?v=` | The local copy of the interface (`<tapp>.js`, gzip), sent in 1 KB chunks; 404 without one |
| `GET /api/status?t=` | Versions, free memory, file system, Zigbee state (`zigbee`, and `zigbee_state`: `absent`, `starting` or `running`), number of devices |
| `GET /api/devices?t=` | Zigbee devices: address, name, model, manufacturer, LQI, battery, last message, last attributes |
| `POST /api/cmd?t=` | Runs the Tasmota command in the body and returns its JSON response (`GET /api/cmd?t=&c=` still works for a short command) |
| `GET /api/events?t=&since=` | SSE stream; first sends the kept events after `since` (50 at most), or after the browser's `Last-Event-ID` when it reconnects by itself (since 21 November 2026, T12) |
| `GET /api/rules?t=` | The three Tasmota rule sets (state, options, text, free space, previous copy) and the Berry rules (`tf_rules.be`) |
| `POST /api/rule_set?t=&n=` | Sends the new text of rule set `n` (request body); answers `{"ok":true,"id":<k>}` |
| `GET /api/rule_apply?t=&n=&id=&step=` | Applies it in three requests (`busy` when another `rule_set` or a restore came since: that save owns the text, this one neither writes nor restores; T7, 21 November 2026): `bak` (copy of the current text), `put` (`Rule<n>`), `check` (read back); on failure the interface calls `rule_restore` |
| `GET /api/autoexec?t=` | `/autoexec.be` as text, read only, at most 6,000 bytes (`{"exists":false}` without it). The one file the API reads: the others (`tuya.json`...) hold keys |
| `GET /api/update_check?t=&size=` | Room for a `.tapp` of `size` bytes: `{free, tapp, bak, js, stale, need, room}` in bytes (see [Updating the .tapp](#updating-the-tapp)) |
| `POST /api/update?t=&off=&size=` | A piece (base64, request body) of the new `.tapp`, written to `<tapp>.new` |
| `GET /api/update_apply?t=&size=&sha256=` | Checks `<tapp>.new`, installs it (`<tapp>.bak` kept), restarts |
| `GET /api/update_abort?t=` | Deletes `<tapp>.new` |
| the same four with `&f=js` | The local copy of the interface: `<tapp>.js.new`, checked against `APP_SHA` and renamed `<tapp>.js`, no restart (see [Local copy](#local-copy-of-the-interface)) |
| `GET /api/update_drop?t=` | Deletes the local copy |
| `GET /api/rule_restore?t=&n=` | Puts the previous copy of rule set `n` back |

Events carry a sequence number and a `type`: `zigbee` (`device`, `name`, `attrs`) and `tuya`
(`name`, `dps`, from the driver's `Tuya` rule).

The asynchronous server handles `GET` and `POST` (a body of at most 3,000 bytes, read from
`Content-Length` and handed over once complete). Neither a `GET` without custom headers nor a
`POST` in `text/plain` triggers an `OPTIONS` preflight request. A request it will not handle
gets an error in the API's format, then the connection is closed: request line over 512
characters `414 {"error":"uri_too_long"}`, invalid request line `400 bad_request`, headers over
4 KB `431 headers_too_long`, body over 3,000 bytes `413 body_too_long`. The connection is not closed
at once after such an answer: the rest of the request is read and dropped until the sender has been
quiet for 200 ms (2 s at most). Closing a socket that holds unread data makes lwIP send a reset, and
the browser then showed `ERR_CONNECTION_RESET` instead of the 414 (seen on the gateway on 11
November 2026 with a 900-character URL; the log line `TFL: port 8384 request refused (414
uri_too_long)` was there, and no restart). Fix not yet checked on the gateway.

Since 19 November 2026 (bug analysis T6 and T9) the server also holds at most **10 connections**:
one more gets `503 {"error":"busy"}`. A request still incomplete 10 s after the connection opened is
cut without an answer, and so is an answer the client has not taken 30 s after it ended (a stream has
no such delay). The extension keeps **three event streams**: a fourth makes the oldest receive
`event: stop`, then it is closed; that interface stops reconnecting, says why and offers **Resume**
(which in turn stops the oldest of the others). Before, the evicted stream reconnected 3 s later and
evicted the next one, for ever.

### Request parsing without regular expressions

Until 10 November 2026 `tf_http.be` parsed the request line with Tasmota's regular expression
`^(\w+) (\S+) HTTP\/(\d\.\d)\r\n`, and a request line of 152 characters or more restarted the
gateway (`Software reset CPU`, the way a panic restarts it; 112 passed). Cause, read in the
firmware's Tasmota source (commit `TASMOTA_REF`):

- `re.match2()` runs the pattern with `re1_5_recursiveloopprog()`
  (`lib/libesp32/berry/default/be_re_lib.c`), which has no depth limit: `re1_5_stack_chk()` is
  an empty macro (`lib/libesp32/re1.5/re1.5.h`).
- A greedy `e+` compiles to `L: e; RSplit L` (`lib/libesp32/re1.5/compilecode.c`) and
  `recursiveloop()` calls itself at every `RSplit` (`lib/libesp32/re1.5/recursiveloop.c`):
  `(\S+)` takes **one C stack frame per character of the URI**.
- The port 8384 server runs in Tasmota's loop task (`fast_loop`), whose stack is **8 KB**
  (`SET_ESP32_STACK_SIZE` in `tasmota/my_user_config.h`, `getArduinoLoopTaskStackSize()` in
  `tasmota/tasmota_support/support_esp32.ino`), already partly used by the loop, the Berry VM
  and the callback: a URI of 99 characters passed, one of 139 overflowed it.
- The lazy `(.*?)` of the header values tries the end of the line before each character and
  stays at the same depth, which is why long `User-Agent` or `Referer` values never crashed. A
  long header **name** (`[A-Za-z0-9-]+`) would have crashed in the same way.

Since then the request line and the headers are parsed with `string.find()` (`strstr()`, no
recursion: `lib/libesp32/berry/src/be_strlib.c`) and slices; `tcpclientasync.read()` returns a
string (`tasmota/tasmota_xdrv_driver/xdrv_52_3_berry_tcpclientasync.ino`). The `re` module is
no longer loaded by TasmoFlow. `tests/tf_http_test.be` runs the parser of `tf_http.be` on
standard Berry in CI (in strict mode, as Tasmota compiles): requests in one piece and byte by
byte, request lines from 112 to 900 characters, POST bodies, invalid lines and headers. A PC's
stack is much bigger, so this test cannot show the crash itself: that check is done on the
gateway (test plan).

## Extension format

- A `.tapp` is an **uncompressed** zip, like the official extensions
  (`https://ota.tasmota.com/extensions/tapp/`).
- `manifest.json` holds `name`, `version` (Tasmota format, `0x00000100` for 0.0.1),
  `description`, `author`, `min_tasmota`.
- At boot, Tasmota loads the `.tapp` files of `/.extensions/`, then those of `/`
  (`embedded/tapp.be`). A file inside is read with `open(tasmota.wd + "file")`.

### Extension Manager catalogue

The Extension Manager builds its catalogue address from the host of `OtaUrl`:
`<scheme>//<host>/extensions/extensions.jsonl`. If that file does not exist, it falls back to
the official catalogue (`embedded/extension_manager.be`, `load_manifest()`).

With the firmware's current `OtaUrl` (`github.com`), the official catalogue is shown. Three
ways:

1. Submit TasmoFlow to Tasmota's official catalogue.
2. Publish a catalogue at `https://gnatali.github.io/extensions/` (`extensions` repository
   with GitHub Pages) and point `OtaUrl` to the same host, for example a firmware published on
   `gnatali.github.io`. This is a setting, not a rebuild.
3. Install the `.tapp` by hand with Tasmota's file manager, as the prototype does.

## Zigbee API in Berry

| Need | API |
| --- | --- |
| Device list | `for d: zigbee`; `zigbee.find(address or name)` |
| Device fields | `shortaddr`, `longaddr`, `name`, `model`, `manufacturer`, `lqi`, `battery`, `battery_lastseen`, `lastseen`, `reachable`, `router`, `hidden`; `d.info()` for the last attributes |
| Events | `zigbee.add_handler(object)`; methods `frame_received`, `attributes_raw`, `attributes_refined`, `attributes_final` |
| Network | `zigbee.info()`: channel, PAN ID, coordinator addresses |
| Commands | `tasmota.cmd("ZbSend ...")`, `ZbBind`, `ZbPermitJoin`, `ZbName`... |

TasmoFlow listens to `attributes_final`, called once per decoded message
(`xdrv_23_zigbee_2a_devices_impl.ino`).

## Tuya devices

Since 9 November 2026, the `tasmota32-zbgw03-matter` firmware includes a local Tuya driver
([driver guide](https://github.com/gnatali/tasmota32-zbgw03-matter/blob/main/docs/tuya-local.en.md),
[examples](https://github.com/gnatali/tasmota32-zbgw03-matter/blob/main/docs/tuya-local-examples.en.md)).
TasmoFlow always goes through this driver: it does not reimplement the Tuya protocol and never
handles a local key.

### Three device families in a single list

| Family | State | Command | Events |
| --- | --- | --- | --- |
| Zigbee paired with the ZB-GW03 | Berry `zigbee` API | `ZbSend` | `attributes_final` |
| Tuya Zigbee paired with the ZB-GW03 (TS0601, EF00 cluster) | Berry `zigbee` API; DPs translated by a `.zb` plugin | `ZbSend` (writing DPs to be checked) | `attributes_final` |
| Tuya Wi-Fi (protocols 3.3, 3.4, 3.5) | `TuyaStatus` | `TuyaSend` | `Tuya` rule |
| Zigbee sub-device of a Tuya gateway | `TuyaStatus` | `TuyaSend` | `Tuya` rule |

### Driver API used by TasmoFlow

| Need | Command or event | Response |
| --- | --- | --- |
| Driver state | `TuyaEnable` | `{"TuyaEnable":{"Enabled":true,"State":"running"}}` (`State`: `running`, `disabled`, `waiting for Zigbee`...) |
| Device state | `TuyaStatus [device]` | `Connected`, `Ip`, `Version`, `Dps` (only the DPs kept in memory) |
| Configuration without keys | `TuyaConfig [device]` | `tuya.json` entries, key replaced by `***` |
| Command | `TuyaSend <device>,<dp or code>,<value\|toggle>` | `{"TuyaSend":"Done"}` or the error (`Device not connected`...) |
| Enable, disable | `TuyaActive <name>[,<name>...],<0\|1>` | devices, sub-devices or Matter bindings |
| Add, edit, delete | `TuyaAdd <json>` (`"key":"***"` keeps the key), `TuyaDel`, `TuyaReload` | |
| Discovery, import | `TuyaScan [s]`, `TuyaImport [file] [all\|ids]`, `TuyaCloud` (saved credentials) | result published at the end: `{"TuyaScan":{...}}`, `{"TuyaCloud":{...}}` |
| Matter | `TuyaMatter [names]` | endpoints created, `Restart 1` required |
| State change | `tasmota.add_rule("Tuya", ...)` | `{"Tuya":{"Name":"Ventilateur","Dps":{"62":3}}}` |
| Readings | `SENSOR` telemetry | `{"Tuya":{"Pince":{"Puissance":592,...}}}` |

The Tasmota rule `Tuya#Dps#<dp>` does not see the device name: TasmoFlow filters in Berry, as
the driver's documentation recommends.

### Meaning of the DPs

The driver only keeps the DPs it uses: those of the Matter bindings (`relay`, `relay_power`,
`light0` to `light3`, `fan`, `temp`, `humidity`), of the `sensors`, the boolean DPs and those
of `keep`. The Matter bindings give their meaning: TasmoFlow derives the controls to show from
them (switch, dimmer, colour temperature, colour, speed). Without a binding, it offers to
toggle the boolean DPs. The `codes` table (imported devices) stays in `tuya.json`: reading it
goes through `TuyaConfig`. Since the firmware of 18 November 2026, `TuyaConfig <device>` reads
`tuya.json` entry by entry (`each_device()`) and also finds a sub-device of a Tuya gateway;
`TuyaConfig` alone still loads the whole file (`read_conf()`, refused below 30 KB free).

### Tuya Zigbee paired with the ZB-GW03

Tuya TS0601 devices send their DPs in the `EF00` cluster. Without a plugin, Tasmota shows them
raw (`EF00/0401`). A `.zb` plugin in the file system translates them into standard attributes;
Tasmota provides about ten of them (`tasmota/zigbee/` in its repository):

```
#Z2Tv1
:TS0601,_TZE200_3towulqd
EF00/0401=0406/0000   # Occupancy
EF00/020C=0400/0000   # Illuminance
EF00/0204=0001/0021,mul:2
```

TasmoFlow (v0.3) will report the raw DPs, offer a plugin from Tasmota's library or build one
with a mapping editor, then load it (`ZbLoad`).

### In the interface (v0.1)

`loadTuya()` runs after the Zigbee devices, one command at a time (each loads driver data):

1. `TuyaEnable`: no `TuyaEnable` key in the answer (`{"Command":"Unknown"}`) means no driver;
   `Enabled: false` means disabled; any `State` other than `running` means the driver is
   starting (see [Drivers at opening](#drivers-at-opening)). With no driver **no Tuya screen is
   shown**.
2. `TuyaStatus`: every device and sub-device (name, `Connected`, `Ip`, `Version`, `Dps`).
3. `TuyaConfig <name>` for each device of `TuyaStatus` not known yet (since 18 November 2026,
   `loadTuya()` in `state.js`): a Tuya gateway's entry brings its sub-devices with it. The
   configuration is kept for the gateway and asked again only for a device missing from it.
   With the new firmware nothing is refused for lack of memory. An older firmware loads the whole
   file for each device and refuses below 30 KB free: the cards then fall back to toggles for the
   boolean DPs and say so; it also finds no sub-device alone, so the whole configuration is then
   read once.

Changes arrive through the event stream: the extension adds a Berry rule
`tasmota.add_rule("Tuya", closure, 'tasmoflow')` while its server runs (a closure, because
`check_not_method` refuses methods; the id lets `remove_rule` remove only TasmoFlow's rule;
`tasmota_class.be`). Its value is the `{"Name","Dps"}` map itself.

Controls come from the Matter bindings of `tuya.json` (`controlsFor` in `app/src/tuya_model.js`):

| Binding `type` | Controls |
| --- | --- |
| `relay`, `relay_power` | switch on `dp` (default 1); `relay_power`: power, voltage, current readings (`dp_power`, `div_power`...) |
| `light0` to `light3` | switch on `dp` (default 20); `light1`+: dimmer on `dp_bri` (22, `bri_min` 10 to `bri_max` 1000, shown 1-100 % like the Tuya app, raw 10 = 1 %, never 0); `light2`: colour temperature on `dp_ct` (23, 0-1000) |
| `fan` | switch on `dp` (60) and speed on `dp_speed` (62, `speed_min` 1 to `speed_max` 6) |
| `temp`, `humidity` | reading on `dp`, divided by `div` (10) |
| `sensors` (device) | one reading per label: `[dp, divisor, unit]` |
| none | `toggle` on each boolean DP |

`TuyaSend <device>,<dp>,toggle` flips a switch; sliders send the raw value. The state shown is
the one reported back by the device (no optimistic display).

**`light3` panel** (full interface only, `app/src/tuya_colour.js`, plugged into the cards through
`EXTRA.refine` of `tuya.js`), laid out like the Tuya app. **Tabs White / Colour** follow the
mode the device reports (`dp_mode`, 21: `white` or `colour`; no optimistic display); a tab sends the
mode (`TuyaSend <device>,21,white|colour`); another mode (scene, music) or none known selects no tab and
shows the white content. **White**: brightness slider on `dp_bri` (`bri_min` to `bri_max`, shown in %),
plus a colour temperature arc dial (see `light2`) only if the binding itself has `dp_ct` (a `light3` such as the
`Pergola` lamps has no DP 23: no control that does nothing). **Colour**: a **hue wheel** (hue 0 at 3
o'clock, counter-clockwise like the Tuya app; the knob follows the pointer, the colour goes out on
release; arrows move it by 5 degrees) and two sliders, brightness (the colour's value, 10 to 1000) and
saturation (0 to 1000). The colour is `dp_colour` (24), `colour_data_v2` = `hhhhssssvvvv` in hexadecimal
(hue 0 to 360, saturation and value 0 to 1000); each change sends the mode first (when the device
reports one and is not in colour mode) then the whole colour as a JSON string
(`TuyaSend <device>,24,"hhhhssssvvvv"`, quoted because a value of digits only would be read as a number).
The values shown need `"keep": [21, 22, 24]` in `tuya.json` when the binding is disabled (see below).
Not offered: scenes (`scene_data_v2`, DP 25), timers, do-not-disturb, wake-up and sleep modes.

**Held value and hidden options** (`light2` and `light3` panels): a value just set (hue, saturation,
brightness, temperature) stays on screen until the device reports it, 3 s at most, so the old value does
not come back between the command and the device's event (one per DP, a moment later); an earlier event
of another value does not break the hold. Past 3 s the real state shows again. The mode tabs keep showing the device's state only. While the lamp is off (switch DP, 20,
false) or the device is disconnected, the panel (tabs, wheel, arc, sliders) is hidden and only the card's
power button stays; an unknown switch state keeps the panel visible.

**`light2` panel** (same module): a white-only lamp (colour temperature, no colour) gets one panel with
an **open arc dial** for the colour temperature (`dp_ct`, 23, 0 to 1000 shown in %: 270 degrees open at
the bottom, warm at the bottom left, cool at the bottom right, gradient ring, knob; a click in the gap
goes to the nearer end; arrows move it by 5 %; sent on release like the hue wheel) and the brightness
slider (`dp_bri`) under it, no tabs and no hue wheel. A `light3` with `dp_ct` shows the same dial in its
White tab. A change while the lamp is in another mode (scene,
music) sends `white` on `dp_mode` first. Brightness sliders go from 1 % to 100 % (raw `bri_min` 10 to
`bri_max` 1000), like the Tuya app, never 0 %: the cards' dimmer follows the same rule.

**Names with a comma**: `TuyaSend` cuts its argument at the first two commas (`string.split(payload,
",", 2)` in the driver), so such a name cannot be given. The driver also takes a **device id**
(`find_node`), which `TuyaConfig` returns for Wi-Fi devices and Tuya gateways: TasmoFlow uses it in
place of the name (`sendName` in `tuya_model.js`) and shows the name in sentences. A sub-device of a
Tuya gateway has no `id` (only a `cid`, which `find_node` does not match) and a gateway whose
`TuyaConfig` was not read has none either: such a device shows its readings but offers no control.
The id is not a secret (the local key is, and never reaches the interface).

**`"enabled": false`** on a Matter binding only takes the endpoint out of Matter (and out of
`TuyaActive`): TasmoFlow still uses the binding to know what the DPs mean (found on the gateway on
11 November 2026: a `light3` and a four-relay receiver, all bindings disabled, were shown as `DP 20`,
`DP 34`... toggles without dimmer or names). Consequence: the driver then keeps no value for the
DPs of a disabled binding (it kept only DP 20 and 34 of the `light3`), so a slider with no known
value is marked `?` until the device reports a change; `"keep": [21, 22, 24]` in `tuya.json` keeps
them.

### Details sheet (22 November 2026)

A **Details** button on each Zigbee and Tuya card opens a read-only sheet with the same layout for
both families (`sheet.js`, logic in `sheet_model.js`; interface only, no `.tapp` to install again):
identity, link, one row per value with what uses it and where the value comes from, then the rule
sets that name the device. Tuya feasibility and measurements:
[investigations/tuya-device-details-2026-11.md](investigations/tuya-device-details-2026-11.md).

- **Read when it opens**: `ZbStatus3 <address>` for Zigbee (Tasmota answers it as the command's
  response: `CmndZbStatus` in `xdrv_23_zigbee_A_impl.ino`, dump mode 3 of
  `Z_Device::jsonDumpSingleDevice` in `xdrv_23_zigbee_2a_devices_impl.ino`: IEEE address, model,
  manufacturer, endpoints, last known data, battery, `LastSeen`, `LinkQuality`; `ZbInfo` publishes
  instead of answering); `TuyaConfig <device>` for Tuya (one entry, no lasting memory cost measured).
  The rest is already in the interface's state.
- **Identity**: Zigbee: name, short and IEEE address, model, manufacturer, endpoints, router or end
  device, Matter or Hue emulation when off. Tuya: name, id, sub-device id and its Tuya gateway (or a
  gateway's sub-devices), IP, protocol, `keep`; never the local key (masked by the firmware as `***`,
  the field is not shown). **Link**: Zigbee LQI, last message, unreachable, battery (and when it was
  read); Tuya connected or not.
- **Rows**: a Zigbee attribute (identity and link left out) or a Tuya DP (from the import's `codes`,
  every DP of the device). Value (a Tuya sensor divided, with its unit), **used by** (the rule sets'
  triggers and commands for both, plus Matter bindings and sensors for Tuya), **source**: *gateway*
  (`ZbStatus3`, `TuyaStatus`) or *event* with the time it was seen (`state.js` notes it per attribute
  or DP, `seen`). Tasmota keeps only a device's last state and the Tuya driver only the DPs it uses, so
  some rows have no value until the device sends it while the interface is open (a button's press, a
  DP no binding uses); a row can come from a rule alone.
- **Rules that name the device**: Zigbee `ZbReceived#<name or address>`, `ZbState#ShortAddr=<address>`,
  `ZbSend {"device":...}`; Tuya `TuyaSend <name or id>`, `TuyaConnected` / `TuyaDisconnected`; Berry
  rules whose trigger names it.
- **Product** (same place in both sheets): Zigbee model and manufacturer; for Tuya, the product id and
  the closest entries of a catalogue (22 November 2026). **Identify** runs `TuyaScan 10`; `tasmoflow.be`
  relays its result, published once at the end and run through the rules (`TuyaLocal.report()`, then
  `tasmota.publish_result()`: `xdrv_52_3_berry_tasmota.ino`, `l_publish_result`), as a `tuyascan`
  event with each device's id and product id only; the interface keeps them in the browser
  (`tf-product-keys`, by device id). The catalogue is built from **tuya-local** (MIT, its notice
  published with it) at the commit pinned in `app/src/catalogue.js` (`TUYA_LOCAL_REF`) by
  `tools/build_catalogue.py` (`tools/catalogue.sh` in the workflow, release and test builds), and
  published on GitHub Pages under `catalogue/v<format>/<commit>/` (format 2 since 23 November 2026: `ro`, a read-only DP): `index.json` (every entry's DP numbers and
  product ids, 205 KB, 64 KB gzip, fetched once) and `d/<entry>.json` (one product's DPs: names, type,
  range, unit, scale, values). `matchProducts()` scores each entry on the DP numbers (Jaccard) plus
  0.15 when it lists the device's product id: generic product ids are shared by unrelated products
  (measured on the gateway: the 4-channel relay's id names three wrong entries, its DPs the right
  one). The best entries are shown with how sure the match is, a link to the tuya-local file, and a
  **Catalogue** column per DP. Offline or from the local copy without GitHub: "out of reach". The
  Zigbee counterpart (a catalogue of Zigbee products) is not needed for now: Tasmota names the
  attributes itself.

### Card controls, Zigbee like Tuya (23 November 2026)

A Zigbee card offers the same sliders as a Tuya light (`tuya.js` `Control`, shared): **Dimmer** as a
percentage (0-254) and **Colour temperature** (`CT`, 153-500 mireds) for a device that reported them
(`zbControls()`); a change sends `ZbSend {"device":"0x1234","send":{"Dimmer":127}}` and the lamp's
report moves the slider. A Tuya device without a Matter binding names its switches by the import's
code (`switch_1`) instead of `DP 1`.

### Drivers at opening

Once the status and the Tuya state are read, `detect()` (`app/src/state.js`) sets `S.drivers`:
`zigbee` and `tuya` are `running`, `starting`, `disabled` or `absent` (plus `tuyaWhy`, the
driver's `State`, e.g. `waiting for Zigbee`). Zigbee comes from `zigbee_state` of `/api/status`
(`absent`: no `zigbee` global, `starting`: present but `started()` is false; Tasmota gives no way
to tell a disabled Zigbee from one still starting; an older `.tapp` only sends the `zigbee`
boolean, read as running or starting). Tuya comes from `TuyaEnable` (`waiting` is `starting`).

A driver that is not `running` has its functions off (pairing, its devices, the pickers of the
sentence editor) and the Devices screen says why (`DriverNote`, `views.js`). An `absent` driver is
simply not shown. While a driver is `starting`, `drivers_full.js` reads it again every 5 seconds (only
  what is starting: the status for Zigbee, `TuyaEnable` for Tuya, never `TuyaConfig`), loads the
  devices when Zigbee comes up, and turns the functions on without a click. It gives up after
  2 minutes (a Zigbee that never starts) and offers "Retry". A `disabled` driver is not read
  again; "Refresh" reads everything again. (The light interface, until 18 November 2026, only
  asked to reload the page.)

### Memory

The driver waits for **45 KB free** to start, and requires **30 KB** to modify `tuya.json`,
**35 KB** for the cloud import. TasmoFlow checks the free memory (`tasmota.memory()`) before
these actions. Measured on a gateway running both the driver and TasmoFlow, each time after
`tasmota.gc()` (`Heap` and Berry `HeapUsed` of `Status 4`, 9 November 2026):

| Moment | Free heap | Berry `HeapUsed` | TasmoFlow cost |
| --- | --- | --- | --- |
| Before installation | 84 KB | 25 KB | |
| Extension loaded | 67 KB | 47 KB | 17 KB |
| Interface open | 65 KB | 48 KB | 19 KB |

The first readings of 6 November, without `tasmota.gc()` (90.4, 66.1 then 60.6 KB), counted
garbage that Berry had not collected yet. TasmoFlow was 2 to 4 KB above its 15 KB target. v0.1 starts the port 8384 server only while an
interface is open, compiles `tf_http.be` at that moment, records events only while it runs, and
removes the unused code of `tf_http.be` (chunked encoding, two helpers). Measured on 9 November
2026 after `tasmota.gc()`, against the same 84 KB / 25 KB baseline:

| Moment | Free heap | Berry `HeapUsed` | TasmoFlow cost |
| --- | --- | --- | --- |
| v0.1, extension loaded (API server not started) | 75 KB | 35 KB | **9 KB** |
| v0.1, interface open (cached `import`) | 63 KB | 48 KB | 21 KB |
| v0.1, interface open (uncached loading) | 59 KB | 48 KB | 25 KB |
| v0.1, 5 minutes after closing it (`TFL: API server stopped`) | 69 KB | 39 KB | **15 KB** |

At rest the 15 KB target is met (17 KB before). With an interface open the cost is 2 to 6 KB
above v0.0: `tf_http.be` compiled (about 12 KB) plus the server; the free heap also depends on
the connections open at that moment. The uncached loading works: after the server stops, 10 KB
of the 16 KB added come back (Berry: 9 of 13 KB). **About 6 KB (Berry: 4 KB) stay allocated**
compared with the state before the first opening; the cause is not identified yet (see
`docs/tracking.en.md`). After the first use the cost is 15 KB, right on the target. `UfsFree` was
148 KB of 320 KB on the same gateway.

### What TasmoFlow does not do

- Show, store or send a local key or the Tuya cloud credentials: entering them stays on the
  driver's page (`/tuya`).
- Work without the driver: on a Tasmota without the Tuya driver, or with the driver disabled
  (`TuyaEnable 0`), the Tuya cards are not shown (an absent driver leaves no trace, a disabled one a note: see [Drivers at opening](#drivers-at-opening)).

## Rules

TasmoFlow manages every rule of the gateway (decision of 9 November 2026): Tasmota rule sets,
Berry rules and its own automations. Findings from Tasmota's code at the firmware's commit
`a281cece` (`tasmota/include/tasmota.h`, `xdrv_10_rules.ino`, `embedded/tasmota_class.be`):

| Item | Limit | Commands |
| --- | --- | --- |
| Tasmota rule sets | 3 (`Rule1` to `Rule3`), 512 characters each; beyond that, Unishox compression up to about 2 KB | `Rule<n> <text>`, `Rule<n> +<text>` (append), `Rule<n> ""` (clear); `0`/`1`/`2` off, on, toggle; `4`/`5`/`6` "once" option; `8`/`9`/`10` "stop on error" option |
| Variables | `Var1` to `Var16` (lost at restart), `Mem1` to `Mem16` (kept) | `Var<n>`, `Mem<n>` |
| Timers | `RuleTimer1` to `RuleTimer8` | `RuleTimer<n> <s>` |
| Berry rules | no limit; `tasmota._rules` lists each trigger (`trig.rule`) and its id | `tasmota.add_rule`, `tasmota.remove_rule` |

Plan (v0.2 step 1, **written**, to check on the gateway: the **Rules** screen, `extension/tf_rules.be`,
`app/src/rules.js`, `rules_lint.js`; the sentence editor and automations come next):

- **Reading.** The three rule sets (text, state, options), the loaded Berry triggers and
  `autoexec.be` (only the first two so far; TasmoFlow's own `tasmoflow` Tuya rule is hidden). An `on ... do ... endon` whose syntax is recognised is shown as a sentence; the
  others stay as text.
- **Writing.** Every change goes through a copy of the previous version on the gateway (one-click
  restore), a syntax check (Tasmota rule) or a compilation (Berry) before saving, and the
  display of the space left in the rule set. Implemented: the gateway copies the current text to
  `/tf_rule<n>.bak` (one previous copy per rule set), writes `Rule<n> <text>`, reads the rule set
  back and puts the old text back if it differs. The new text travels in a **POST body** (`/api/rule_set`, `Content-Length`, at most 3,000 bytes; `tf_http.be` hands it over once complete). Writing is split into separate requests (`rule_set`, then `bak`, `put`, `check`) so that a failing step is named in the error. **Long data goes in a POST body, never in a URL**: on 9 November 2026 a request line of 152 characters or more made the gateway restart (`RestartReason` "Software reset CPU", `ERR_CONNECTION_RESET`), 112 characters passed; a request of `/api/rule_set` with a 67-character text was enough, while the same commands typed in the console worked. The cause, found on 10 November, was the regular expression that parsed the request line in `tf_http.be` (`\S+`, one stack frame per character), now replaced by plain string handling (see [Request parsing without regular expressions](#request-parsing-without-regular-expressions)); a request line is limited to 512 characters. `/api/cmd` also takes its command in a POST body, which the interface always uses. A restore
  swaps the two texts, so it can be undone. **No line break goes to the gateway** (kept out of caution:
  the first failures were put down to line breaks, but the long URL was the cause; a text with line
  breaks was never tried through a POST, and Tasmota's answer to `Rule<n>` may then be invalid JSON,
  which `tf_rules.rule()` copes with). A rule
  set is stored on one line and shown with one `on ... endon` block per line
  (`showRule()`, `flatRule()`). The interface checks `on <trigger> do ... endon`
  (advisory, `rules_lint.js`); the Tasmota rule engine has no syntax-check command. The Berry
  compilation check comes with Berry editing.
- **Rules screen layout** (11 November 2026): an **accordion**: one section per rule set
  (`Rule1` to `Rule3`, with a dot for its state) and one for the Berry rules, each opening and
  closing on its own (tabs were tried first and replaced). A section component is defined at the top
  level of the file: one created inside the render function is a new type every time and Preact
  rebuilds everything below it, the text being edited included, at every incoming event (tested). In *Sentences* view each
  block is a **tile** (When / If / Then / Else lines); *Edit* opens the form in a **dialog over the
  page** (native `<dialog>`: Escape and the backdrop close it, the *Done* button stays in view on a
  phone), not in place; two dashed tiles add a rule: a **guided** one (below) or a **free-form** one (the form).
- **Unsaved text and the options** (12 November 2026): on/off, *once only* and *stop on error* act on the gateway at once, then the card is rebuilt from what the gateway holds, which dropped a text not saved yet (a new rule included). With such a text the interface now asks to save it first (then applies the option); if the user refuses, nothing happens and the checkbox is put back as it was; if the text is invalid (or too long) it says so and does nothing. The same question (naming the rule set, one by one) comes before anything else that would drop the text: closing the rule set's section, changing screen or gateway (`guardLeave()` in `state.js`, which the Rules screen registers while it is shown; a refusal or an invalid text keeps the screen as it is, and the gateway picker is drawn again with the right value), and closing or reloading the page (the browser's own `beforeunload` question). The guard is in `state.js`.
- **Sentence editor** (v0.2 step 2, written; the **Sentences** view of a rule set, full interface
  only: `rules_model.js`, `rules_editor.js`, registered by `main.js` so the light bundle does not
  carry it; no change on the gateway). A block `on <trigger> [if (<cond>)] do <commands> [else
  <commands>] endon` is read as *When* `Subject#Key` *op value*, *If* `cond`, *Then* commands,
  *Else* commands; `Backlog a; b` is a list of commands. Anything else stays a **raw block**
  shown as text (triggers joined by `and`/`or`, nested `if`, an operator without a
  value, an empty body, an empty branch), and a rule set that is not a plain list of blocks only opens in Text
  view. Opening a rule set never rewrites it: a block is written again only once edited
  (`src` kept). Triggers and commands use one **choice field**: closed it reads like the tile (`Lampe salon · Power`), open it lists everything as a tree (a group per device) with the current item highlighted; The list floats over everything (`position: fixed`, placed from the field, above it when there is more room there, following it while the dialog scrolls): inside the scrolling dialog an absolute list was cut off. *Custom...* turns it into a text field, so any Tasmota trigger or command can still be written. A `<select>` shows the same text open and closed, and a `<datalist>` only offers what matches the text already typed, so neither fits. `tests/rules_model_test.js`
  (CI) checks parsing, the writing of every shape, and that nothing is rewritten. **Device pickers** (`rules_devices.js`):
  next to each trigger and command field a list offers the common ones, then the gateway's own
  devices. *Zigbee triggers*: `ZbReceived#<key>#<attribute>` for each attribute of a device's last state (`ZbInfo`), then each one seen in
  the event stream or in the rule sets' `ZbReceived` triggers (`seenAttrs()`; the guided mode offers the same
  list); a device with nothing but its battery (a button: `ZbInfo` keeps no `Power` for an SNZB-01P) or
  nothing at all gets `Power` first;
  per Tasmota's source (`tasmota/tasmota_xdrv_driver/xdrv_23_zigbee_2a_devices_impl.ino`,
  `Z_Device::jsonPublishAttrList`, firmware commit `a281cece`) `<key>` is the friendly name only
  if `SetOption83` is on and the device has one, else the short address `0x%04X`, so the editor
  reads `SetOption83` and writes the right key. A name with a space is fine (since 21 November 2026:
  Tasmota takes the trigger as all the text between `ON ` and ` DO `, `xdrv_10_rules.ino`
  `RuleSetProcess`, and finds each `#` part as a JSON key without case, `RulesRuleMatch` and
  `JsonParserObject::operator[]`); left out with a hint: `#=<>!|"'`, spaces doubled or at either end, and
  the words `do`, `endon`, `break`, `and`, `or`. A `ZbReceived` trigger whose key is not the one Tasmota
  writes (the address with `SetOption83` on and a named device, the name with it off) never fires: the
  tile and the form say so, and the form offers to fix it (`keyMismatch()`). *Zigbee actions*: `ZbSend {"device":"0x1234","send":{"Power":"On"}}`
  (on, off, toggle; by address, which never changes) for devices with a `Power` attribute, and since
  23 November 2026 `Dimmer` (0-254) and `CT` (153-500 mireds) for devices that have them, with a
  default value to change (`tpl` item: the free form opens the text, the guided mode asks for the value).
  *Tuya actions*: `TuyaSend <name>,<dp>,true|false|toggle` per switch, `TuyaSend <name>,<dp>,` to
  complete for a slider (a name with a comma goes by its id, or is left out without one); since
  23 November 2026 also **every other writable DP** (`tuyaDps()`): those of the import's `codes`, of the
  device's catalogue entry (`loadProducts()`: the details sheet's first match, probable or possible;
  read-only DPs, a tuya-local sensor, left out; catalogue format 2, `catalogue/v2/<commit>/`) and of
  its state; a boolean gives on, off, toggle, an integer a value with its range, a list of values one
  item each, named by code and catalogue name (`countdown_1 (countdown) … (0-86399)`); read back as
  `Récepteur radio · relay_status = memory`. *Tuya triggers* are not offered: the
  `Tuya#Dps#<dp>` rule does not see the device name (Berry rules will). Sentences read in plain
  language where the pattern is known (`Lampe · Power = 1`, `basculer Lampe`). The attributes
  listed are the ones a device has reported since the interface opened or in its last state:
  a button shows `Click` after its first press. Not yet: Matter, moving a block, plain names for the gateway's own events.
- **`elseif`, several triggers, device connected** (v0.2, written on 12 November 2026; full interface
  only, no change on the gateway for TasmoFlow itself). Checked in Tasmota's source (firmware commit
  `43d9409`, `tasmota/tasmota_xdrv_driver/xdrv_10_rules.ino`):
  - **`elseif`**: `if (c1) a elseif (c2) b else c endif` is supported (`ProcessIfStatement`), any number of
    `elseif`, each with its own condition and commands. The sentence gets *Else if* lines (condition, then
    its own commands); a nested `if`, an `elseif` without a condition or an empty branch stays a raw block.
  - **Several triggers**: Tasmota has **no `and`/`or` between triggers**. `RuleSetProcess` hands the whole
    text between `on` and `do` to `RulesRuleMatch`, which reads one `name <op> value`, so `on a#b=1 and c#d=2
    do` never fires. Several triggers are therefore **several `on ... do ... endon` blocks with the same
    actions** (any of them fires the rule, the sentence says *or*). The editor writes one block per
    trigger and reads neighbouring blocks with identical actions back as **one sentence** (`more` in
    `rules_model.js`); the original text of each block is kept, so opening a rule set still never rewrites it.
    The same trigger twice stays two blocks (the clash is reported); the conflict check looks at every
    trigger of a sentence and at every branch. The cost is rule space (the actions are written once per
    trigger: 512 characters, 2,000 compressed).
  - **Device connected** (a trigger offered for each device, in the list of triggers):
    - *Zigbee*: when a paired device is powered up again (or joins), Tasmota publishes
      `{"ZbState":{"Status":30,"IEEEAddr":...,"ShortAddr":"0x1234",...}}` and runs the rules on it
      (`Z_ReceiveEndDeviceAnnonce`, `xdrv_23_zigbee_8_parsers.ino`): the trigger is `ZbState#ShortAddr=0x1234`
      (strings are compared without case, hexadecimal included). It is the device's **announcement**: mains
      devices (bulbs, plugs, routers) send it when they come back, **battery end devices do not**. A trigger
      tests one value, so the other `ZbState` messages of the device (pairing steps) match it too. There is
      no "back" event otherwise: `Reachable` is only ever published as `false`, after a `ZbPing` or a read
      that got no answer (`Z_Unreachable`, `xdrv_23_zigbee_6_0_commands.ino`), and set to true silently.
    - *Tuya*: the firmware's driver published nothing when a device connects or disconnects (only a log
      line). The firmware repository's driver now publishes `{"TuyaConnected":{"Name":"<device>"}}` when a
      device is ready and `{"TuyaDisconnected":{"Name":"<device>"}}` when a ready device is lost (branch of
      that repository, to build and flash): the triggers are `TuyaConnected#Name=<device>` and
      `TuyaDisconnected#Name=<device>`. Without the new firmware they are offered but never fire. A name
      that contains `= < > ! | $ %` or ` do ` cannot be written in a trigger and is left out. They also
      fire when the driver starts and connects every device.
    - In sentences, a device connecting reads `Lampe salon · connecté` / `Ventilateur · déconnecté` and
      its comparison is hidden (it is part of the trigger).
    - `tests/rules_model_test.js` checks the model (elseif in every shape, merging and writing several
      triggers, conflicts) and the pickers; `tests/e2e.js` the dialog.
- **Guided mode** (v0.2, written on 12 November 2026; full interface only: `rules_guided.js`, logic in
  `rules_guided_model.js`, dialog shared with the form in `rules_modal.js`; no change on the gateway, no
  `.tapp` to install again). The *Guided rule* tile opens a dialog in two steps. **1. When**: a list
  of the Zigbee devices that can start a rule (the same as the pickers: a name no trigger can carry is left
  out), then *What happens?* in words: for `Power` "it turns on" (`=1`), "it turns off" (`=0`), "it
  changes state"; for any other attribute "every message" and the values this device was seen with
  (the messages received since the interface opened, and its last state; one-word values only).
  **Learning**: *Learn: press the button* listens to the event stream (`S.events`, the same Server-Sent
  Events as the Events screen) and, at the first message of the chosen device (or of any device when none
  is chosen, readings a device sends by itself such as `Temperature` or `BatteryPercentage` left out),
  fills the device, the attribute and the value (`Click = single`); nothing is written before the user
  checks it. **2. Then**: one row per command, a device then an action (the same lists as the form,
  without the common commands; a slider asks for its value). The sentence it makes is shown (`Quand
  Bouton salon · Click = single, alors basculer Lampe salon`) and *Create the rule* adds the block like
  any other, which *Edit* then refines (condition, other commands); *Switch to a free-form rule* leaves
  for the form. Not in the guided mode: conditions, Tuya triggers (the `Tuya` rule event does not carry
  the device name), Matter. `tests/rules_model_test.js` checks the logic (devices, values seen, learning,
  the block written) and `tests/e2e.js` the dialog, learning from the simulated button, and its fit on a
  360 px screen.
- **Berry rules and `autoexec.be`** (v0.2 step 4, read only): the Berry section lists the triggers
  of `tasmota._rules` (pattern and owner: the id, or the class of the object that registered it;
  `nil` and `None` are not shown) and shows `/autoexec.be`, where such rules usually come from. No
  editing yet: a script that does not compile or crashes can stop Berry at boot, so writing needs
  the copy-before-write and the compilation check designed for it (left for later).
- **Rules that clash** (`rules_conflicts.js`, full interface, no cost on the gateway): the list
  above the rule sets names blocks of enabled rule sets that fire on the same trigger and act on the
  same device: two toggles (the effect cancels out), an *on* and an *off* (opposite orders), or the
  same order twice. Only commands that name their target are compared (`Power<n> on|off|toggle`,
  `ZbSend` with `Power`, `TuyaSend` with `true|false|toggle`); other triggers and other kinds of
  command are ignored, and so are the Matter / Google Home automations the gateway cannot see. The
  rule sets concerned also carry a ⚠ in their accordion header, so the warning shows wherever the
  page is scrolled to (the list itself is at the top of the screen).
- **Engine of choice.** A TasmoFlow automation becomes either a Tasmota rule (independent of
  Berry, limited space) or Berry code (no limit, advanced conditions and timers).
- **Conflicts.** Two rules acting on the same device are reported: for example a Tasmota rule
  and a Google Home automation that both toggle the same light cancel each other.
- **Crash protection.** After several quick crashes, Tasmota starts without Berry and disables
  every rule: TasmoFlow reports it and offers to enable them again.

## Automations (Berry engine)

Started on 23 November 2026 (Guillaume's choice), from the specification (F3.2 to F3.8, F3.11,
"Moteur d'actions"): what a Tasmota rule set cannot do, run on the gateway with the browser closed.

- **Source of truth**: the automations in JSON (`tf_automations.json` on the gateway, step 2). Format and
  generator: `app/src/auto_gen.js`. An automation has triggers (any of them starts it: a Zigbee
  attribute, by address and by name so that `SetOption83` does not matter; **a DP of a given Tuya
  device**, which a Tasmota rule cannot single out; a Tuya device connecting; any Tasmota trigger), an
  optional condition (**all** or **any** of several device states, read when it fires) and steps
  (commands, and **delays**: the next steps later, with *restart* for "off 5 minutes after the last
  motion"). Simple rules stay in the sentence editor (`Rule1` to `Rule3`).
- **Generator in the browser** (saves the gateway's memory): the enabled automations without error
  become `/tf_automations.be` (not `/tf_auto.be`, renamed on 29 November 2026: Berry's `import` looks
  first in the caller's folder, `be_module.c` `load_package()`, so with a `.tapp` at the root that file
  would have been loaded instead of the API module `tf_auto`), a function that registers each trigger through `extension/tf_autolib.be`
  (`on`, `zb`, `tuya`, `tuyaconn`, `cmd`, `later`, `zbget`, `tuyaget`, `cmp`, `stop`). Every rule gets
  its own id: `tasmota.add_rule(pattern, f, id)` first removes a rule with the same pattern and id
  (`tasmota_class.be`), so two automations on the `Tuya` event would replace each other. `stop()`
  removes every rule and delay before a new version is loaded. Strings are written as Berry literals
  (`q()`), names stay in comments with line breaks removed.
- **Values**: `cmp()` compares booleans and `true`/`false`/`on`/`off` as 1/0, numbers as numbers,
  anything else as text (equal or not). States are read when the condition is evaluated:
  `ZbStatus3 <address>` (answered as the command's response) and `TuyaStatus <device>` (the DPs the
  Tuya driver keeps: an unknown one makes its comparison false).
- **Tests**: `tests/rules_model_test.js` (the generated text), `tests/tf_auto_test.be` in CI on
  standard Berry, strict mode, with a fake Tasmota that follows `tasmota_class.be`: it runs the Berry
  generated for `tests/auto_sample.js`'s automations with `tf_autolib.be` (and its minified copy of
  the `.tapp`), fires events, moves time on, and checks the commands sent, the restarted delay, the
  conditions and `stop()`.
- **On the gateway** (step 2, 23 November 2026): `tasmoflow.be` `start_auto()` runs `/tf_automations.be` at
  boot (browser closed) and after each change, removing the previous rules and delays first; without
  that file nothing is loaded (no RAM at rest). An automation's exception is logged, not raised:
  `tasmota_class.be` runs neither rules nor timers under `try`, and one exception would skip the other
  rules of the event (`tf_autolib.safe()`). The API is `extension/tf_automations.be` (loaded at the first
  request, freed with the server): `/api/automations` (state and the JSON), `/api/automations_put`
  (base64 pieces of `<file>.new`, as an update), `/api/automations_apply` (sizes, the Berry compiled
  with `compile()` before anything is replaced, then the current files kept as `.bak` and the new
  ones started; if they fail to start, the previous ones come back and the new ones are dropped),
  `/api/automations_restore`. Not `/api/auto…`: `tf_http.be` dispatches to the first prefix that
  matches, which would take `/api/autoexec`. Each file 16 KB at most (the Berry is read whole).
- **Screen** (step 3): an **Automatisations** section of the Rules screen (`auto_view.js`, model
  `auto_model.js`, client `auto.js`): tiles in plain language with a switch, **Modify**,
  **Duplicate**, **Delete**, **Previous version**; the editor (dialog) has the name, the triggers
  (the gateway's events, every Zigbee attribute and every Tuya DP of each device, read-only ones
  included, and the Tuya connections), the condition (all or any; Zigbee and Tuya states), the steps
  (commands from the rule pickers, delays in seconds with *restart*) and the generated Berry read only.
  Each change is saved at once (no unsaved state); the state line says how many run.
- **Simple mode** (7 December 2026; interface only, **no `.tapp` to install again**: the generator runs in
  the browser and `tf_autolib.be` is unchanged). Asked for by Guillaume: the advanced editor needs the
  names and values of properties (a button's `Power = 2`, a `Click = double`), and an *If* could hardly
  be written. *New automation* now opens a dialog of sentences where everything is picked in a list
  (`simple_view.js`, logic in `simple_model.js`, no DOM, in the unit tests); **Advanced mode** (footer)
  opens the earlier editor with the same choices, **Simple mode** comes back when the automation fits.
  - *When*: a device, then what happens to it: a button **is pressed once, twice or held**, a switch
    **turns on / off**, a device **reconnects**. *If* (optional): one or more devices **are on / off**
    (all or any). *Then*, and *Else* (offered with an *If*): rows of **turn on / turn off / toggle** and a
    tick list of devices. The sentence is shown as the choices are made; an incomplete choice says what is
    missing (`problems()`).
  - **Zigbee and Tuya alike** (project rule): what can be switched is an *entity* (`entities()`): a
    Zigbee device with `Power`, each switch of a Tuya device (`controlsFor()`, `sendName()`), whatever its
    family gives the same command (`ZbSend ... Power` / `TuyaSend name,dp,true|false|toggle`), the same
    state (`Power = 1` / DP `true`) and the same trigger. A Zigbee device that is a known button model is
    not an entity.
  - **Presses**: what a button sends differs by model and cannot be guessed. `pressTable()` gives it by
    model (eWeLink SNZB-01 and SNZB-01P: OnOff commands shown as `Power` 2 once, 1 twice, 0 held, **to
    confirm on the real button**) or from `Click` = single / double / long when the device was seen sending
    it; else, and always, **Learn** listens to the event stream like the guided mode (`learn()`, with
    `strict`: a button's battery report is not a press) and keeps what the press sent (attribute and
    value) in the trigger. Nothing is remembered elsewhere. A Tuya Wi-Fi device has no press.
  - **Else** (new in the format, `auto_gen.js`): `else: [steps]`, only with a condition, run when it does
    not hold (an unreadable state does not hold, so the else runs). Generated as `if (conditions) ...
    else ... end`; without an else the Berry is what it always was (`if !(...) return end`). Two
    automations with opposite conditions would not do: the first changes the state the second reads.
    The else branch's delays have their own ids (`tfa_<id>_e<i>`). The advanced editor has the same
    *Else* block, and the tile an *Else* line.
  - **Zigbee device reconnects** (new trigger `zigbeeconn`, offered in the advanced editor too): the rule
    `ZbState#ShortAddr=<address>` (`a.on`), by address, `SetOption83` does not matter. Only mains
    devices announce themselves again (see *Device connected* above); a Tuya device needs the firmware's
    `TuyaConnected`. **A condition read right after a reconnection may show the state from before the cut**
    (`ZbStatus3` keeps the last report): to measure on the gateway; if it is wrong, a wait of a few seconds
    before the condition will be added.
  - **Reading back** (`toSimple()`): an automation opens in the simple mode only if it says nothing more: one
    trigger (a press, on / off, reconnect), conditions that are *is on / is off* of a known device,
    steps that are on / off / toggle of a known device, no delay. Anything else opens in the advanced
    editor, which keeps it as it is.
  - **Tests**: `tests/rules_model_test.js` (the three rules written and read back, presses, the Berry with
    its else, what stays advanced), `tests/auto_sample.js` + `tests/tf_auto_test.be` (an else branch and a
    Zigbee reconnection on the fake Tasmota; Berry is not compiled in the development environment, CI
    does), `tests/e2e.js` (the three rules through the dialog on the simulated gateway, a press taught
    through `/__test/zbevent`, read back, advanced and back, 360 px; `ONLY=<text>` runs the tests whose
    name has it).

## Renaming devices

The **Rename** button of a card (`rename.js`, model in `rename_model.js`) changes the name with
the gateway's own command, then offers to rewrite the rule sets that name the device, set by set
(`saveRule()`, so the previous copy is kept). A name is more than a label, hence the checks:

| Where the name is used | Zigbee (`ZbName <addr>,<name>`) | Tuya (`TuyaRename <name>,<new name>`) |
|---|---|---|
| Rule triggers | `ZbReceived#<key>#...`: the key is the name only with `SetOption83` on, else the address (nothing to change); a name with `#=<>!\|"'`, doubled or outer spaces or the words `do`, `endon`, `break`, `and`, `or` cannot be a trigger (warning); a trigger with the wrong key is flagged | `TuyaConnected#Name=<name>`, `TuyaDisconnected#Name=<name>` |
| Rule commands | `ZbSend {"device":"<name>"...}` (an emptied name: the address) | `TuyaSend <name>,...` (a name with a comma goes by its id: unchanged) |
| Berry rules, `autoexec.be` | read only here: the Berry rules naming the device are listed | same |
| Matter | a Zigbee endpoint may name its device (`zigbee_device`, short address or name, resolved by `zigbee.find()` in `Matter_z_Zigbee.be`): a warning says to change it there | a binding without `"ep"` took the device name: `TuyaRename` writes the old name as its `"ep"`, so the endpoint and Google Home keep it |
| Interface | `devices` is keyed by address: `loadDevices()` | `tuya.nodes` and `tuya.conf` are keyed by name: the old entry (and its gateway's) is dropped, `loadTuya()` reads them again |

Refused names: the same name used by another device (case-insensitive), a comma (`ZbName` and
`TuyaSend` split their argument at commas), a semicolon (`Backlog`), a double quote (`ZbSend`'s
JSON); for Zigbee more than 32 characters and an address-like name, for Tuya an empty name.
Findings from Tasmota's source (commit `43d9409e` of the firmware workflow): `CmndZbName`
(`xdrv_23_zigbee_A_impl.ino`) splits at commas (`ZbName <device>,<name>,<endpoint>`), cuts the
name at 32 characters, an empty name removes it, and answers `{"0x1234":{"Name":"..."}}`; the
Zigbee data is saved 2 s later (`ZIGBEE_SAVE_DELAY_SECONDS`, `xdrv_23_zigbee_2_devices.ino`).
`TuyaRename` is in `berry/tuya_local.be` of the firmware repository (scenario 30 of its bench);
an older firmware answers `{"Command":"Unknown"}`, which the dialog explains.

## Test plan on the gateway

Results of 6 and 9 November 2026 (gateway with the Tuya driver). `[x]` passed, `[ ]` to do. v0.0 is complete; the open checks below belong to v0.1.

- [x] Copy `TasmoFlow.tapp` to `/.extensions/` (or `/`) and restart: the log shows `TFL: TasmoFlow 0.0.1, API on port 8384` (`API sur le port 8384` in the version tested on 6 November)
- [x] Install while running (`tasmota.load("/.extensions/TasmoFlow.tapp")` in the Berry console): the button and `/tf` answer without a restart
- [x] The "TasmoFlow" button appears in the main menu
- [x] With `WebPassword` set, in a private window (otherwise the browser sends the password already entered for Tasmota), `/tf` asks for the password; `curl -i "http://<gateway>/tf?r=1"` answers `401 Unauthorized`
- [x] `http://<gateway>/tf` typed in the address bar (without the button) opens the interface
- [x] Without internet access, `/tf` loads the local copy (Diagnostics tab: "local"); since v0.1 this copy is the light interface (banner, header "· lite"), to check again
- [x] `open(tasmota.wd + "app.js.gz", "rb")` reads the file inside the `.tapp`, and the browser decompresses the local copy (`lite.js.gz` since v0.1)
- [ ] (Obsolete since 18 November 2026: no light interface any more, see the local copy item below.) v0.1: with the browser offline (or `gnatali.github.io` blocked), `/tf` shows the light interface: devices with toggles, console and diagnostics work, the Gateways and Events tabs are absent, "Retry" loads the full interface once GitHub answers (console and diagnostics left the light interface on 11 November 2026: see the item below)
- [ ] v0.2, reduced `.tapp` (11 November 2026, test build, `.tapp` installed again, `Restart 1`): the `.tapp` is about 40 KB; the boot log shows `TFL: TasmoFlow <version>, API on port 8384 once an interface is opened` (the minified Berry loads); with GitHub blocked, `/tf` shows the devices only, without a tab bar: a Zigbee toggle, "Pair", a Tuya switch and slider work and their state comes back, the language button works, "Retry" loads the full interface once GitHub answers; with GitHub reachable, the full interface works as before (Rules: save and restore, Berry rules, `autoexec.be`; console; diagnostics; gateways); an update from the light interface still works; memory at rest and with an interface open unchanged or lower (12 November 2026: works on the gateway, Guillaume)
- [x] v0.2, update room (12 November 2026, checked on the gateway, Guillaume, the `.tapp` with `/api/update_check` installed by hand once): with enough free space the update goes through and the previous `TasmoFlow.tapp.bak` stays until the new file is checked; with free space short but a `.bak`, the `.bak` is deleted and the update goes through; with too little room even without the `.bak`, the banner says so with the sizes (needed, available) before any download, and nothing changes
- [x] The device list matches `ZbStatus1`
- [x] A Zigbee button press shows up in the Events tab within 2 s
- [x] "Toggle" switches a light on and off; "Pair" opens pairing for 60 s
- [x] Memory, each time after `tasmota.gc()` in the Berry console: 84 KB free before installation, 67 KB with the extension loaded, 65 KB with the interface open, i.e. 17 then 19 KB (target: 15 KB, see [Memory](#memory))
- [x] Two tabs open plus a third: the gateway stays stable (3 Chrome tabs and 1 Android)
- [x] 19 November 2026 (T6, checked on the gateway by Guillaume): a fourth tab open: the first one says it no longer receives live changes, its badge reads "paused", the other three stay "live"; **Resume** brings it back and pauses the oldest of the others; the gateway log shows no reconnection every 3 s
- [x] 19 November 2026 (T9, checked on the gateway by Guillaume): `nc <gateway> 8384` (on Windows, a PowerShell `TcpClient`) left open without sending anything is closed after 10 s; the interface keeps working with three tabs open
- [ ] An interface opened on gateway A reads gateway B's `/api/status` (B's token, Gateways screen); with B's API server stopped, the screen wakes it through `/tf?w=1`
- [x] With GitHub Pages enabled (tag `v0.0.1`), `/tf` loads the GitHub copy (header: "v0.0.1 · github")
- [x] Chrome, Firefox, Safari on iPhone: the interface loads and the event stream stays open
- [x] Matter keeps working (Google Home still controls its devices)
- [x] The Tuya driver still starts at boot with TasmoFlow installed (`TuyaEnable`: `"State":"running"`)
- [x] v0.1: after a restart, port 8384 does not answer until `/tf` is opened; the log shows `TFL: API server started on port 8384`, then `TFL: API server stopped` 5 minutes after the last tab is closed, and `/tf` starts it again (the port can be listened to again)
- [ ] v0.1: `curl "http://<gateway>/tf?w=1"` answers `ok` without a password and starts the server
- [ ] v0.1: the Tuya cards match `TuyaStatus`; a switch, a dimmer and a fan speed act on the real devices; a change made on a device (button, Smart Life) reaches the interface within 2 s
- [ ] v0.1: with the Tuya driver absent, the Tuya section is hidden; disabled (`TuyaEnable 0`), it shows "Tuya is disabled" (changed on 12 November 2026, see the next item)
- [x] v0.2, drivers at opening (12 November 2026, checked on the gateway, Guillaume, test build, `.tapp` installed again, `Restart 1`): open `/tf` right after a restart: the full interface says "Zigbee is starting" with pairing off, then "Tuya is starting (waiting for Zigbee)", and turns each on by itself within 5 seconds of it coming up, without a reload; the light interface (GitHub blocked) says "Zigbee is not ready" / "Tuya is not ready", keeps pairing and the Tuya cards off and does nothing until "Reload"; `TuyaEnable 0`: the full interface says Tuya is disabled, the light one that it is not ready, neither shows a card
- [x] v0.1: memory at rest after `tasmota.gc()`: 75 KB free, Berry 35 KB, i.e. 9 KB (target 15 KB); with an interface open 63 KB / 48 KB (cached `import`, see [Memory](#memory))
- [x] v0.1: with the uncached loading, the memory partly returns 5 minutes after the last tab is closed: 59 KB free / Berry 48 KB with the interface open, 69 KB / 39 KB after (75 KB / 35 KB before the first opening)
- [x] v0.2 (11 November 2026, two updates in a row, `dev.1688247` to `dev.e00d0d6` to `dev.f34f8c7`): update (`.tapp` of the previous test build installed, then run `Build` again): `/tf` shows the light interface with the banner and **Update**; the button sends the file, the page waits then reloads on the new build (`dev.<commit>` in the header), `TasmoFlow.tapp.bak` exists next to `TasmoFlow.tapp`, no `.new` is left, no `.tapp` in both `/` and `/.extensions/`; **Later** opens the usual interface; memory at rest and with an interface open unchanged (`tf_update.be` is compiled only when used)
- [ ] v0.2: update, failure cases: power cut during the transfer (the `.new` is not loaded at boot), a wrong `sha256` in `latest.json` (refused, nothing changed)
- [x] v0.2 (21 November 2026, checked on the gateway, Guillaume): Berry section: the rules list matches `Br print(tasmota._rules)` with their owner, and `autoexec.be` shows as text (`.tapp` installed again, `Restart 1`; the route is new)
- [ ] v0.2: conflicts: two enabled rule sets that toggle the same light on the same trigger show the banner "Rules that may clash"; it disappears when one is switched off
- [ ] v0.2: device pickers: in a new rule, the trigger list offers your Zigbee devices (attributes they reported) and the command lists offer `ZbSend` (on, off, toggle) and your Tuya devices; with `SetOption83` on and a named device, the trigger carries the name (`ZbReceived#Lampe#Power`), off the address; the saved rule works (press the button, the light toggles); the sentence reads `Lampe · Power = 1` / `basculer Lampe`
- [ ] v0.2: guided mode: *Guided rule*, pick the real button, *Learn: press the button*, press it: the device, `Click` and the value it sent are filled in and the sentence reads right; pick a lamp as the action, *Create the rule*, Save: pressing the button switches the lamp (on the gateway, with the interface closed); learning with no device chosen ignores the periodic readings of a sensor and takes the first button press
- [ ] v0.2: device connected (Zigbee): a rule `on ZbState#ShortAddr=0x<lamp> do ...` (picked as *connected* in the trigger list of a lamp): unplug the lamp, plug it back in: the rule fires (log line `RUL: ZBSTATE#SHORTADDR=...`); a battery sensor never fires it
- [ ] v0.2: device connected (Tuya, needs the firmware with `TuyaConnected` / `TuyaDisconnected`): `on TuyaConnected#Name=<device> do ...` fires when the device is switched back on, and `TuyaDisconnected#Name=<device>` when it is switched off; a name with a comma works
- [x] v0.2 (21 November 2026, checked on the gateway, Guillaume): several triggers and else if: three triggers on one sentence give three `on ... endon` blocks in the Text view and one tile when read back; an `elseif` branch runs when its condition holds (`Var1`)
- [x] v0.2 (21 November 2026, checked on the gateway, Guillaume): Sentences view: a rule set typed in Text view shows as sentences; editing a trigger value, adding an `if` / `else` and a second command, adding and deleting a rule, then Save gives the expected text (`Rule<n>` in the console); a rule that fits no sentence stays text
- [x] v0.2 (10 November 2026): Rules screen: the three rule sets show the text of `Rule1` to `Rule3`; saving a rule of more than 600 characters (POST body) reads back identical when typed on several lines (stored on one line, shown one block per line; otherwise the old text is put back and an error is shown); "Previous copy" then "Restore" brings the old text back
- [x] v0.2: enabling/disabling, "once only" and "stop on error" act on the real rule set; the Berry rules list matches `Br print(tasmota._rules)`
- [x] v0.2: the light interface (GitHub blocked) shows the Rules tab with enable/disable and restore, without the editor (removed on 11 November 2026: rules are in the full interface only)
- [x] v0.2 (11 November 2026): memory with the rule API loaded (`tf_rules.be` is compiled with the API server), after `tasmota.gc()`: at rest 75-76 KB free / Berry 39 KB (8 to 9 KB), interface open 52 KB / 55 KB (32 KB), 5 minutes after closing 70 KB / 39 KB (14 KB, budget 15 KB)
- [x] v0.2: long URLs (test build with the string parser, `.tapp` installed again, `Restart 1`): `http://<gateway>:8384/api/status?t=<token>&p=<a repeated 130 times>`, then 90 and 50, answer the status; request lines of 190 and 512 characters answer too; one of 900 characters answers `{"error":"uri_too_long"}`; the gateway never restarts (`Status 1`: `RestartReason` unchanged, uptime keeps growing); the interface still works (devices, console, Rules screen: save and restore)
- [x] v0.1 (12 November 2026, `.tapp` installed again, light interface changed): a Tuya device whose name has a comma (Wi-Fi or gateway, listed by `TuyaConfig` with its `id`) switches from its card in both interfaces (`TuyaSend <id>,<dp>,toggle` in the log) and appears in the rule pickers under its name; a sub-device of a gateway with a comma shows its readings without a control (verified by Guillaume on the gateway, 12 November 2026)
- [x] v0.1 (12 November 2026, test build): a `light3` card of the full interface (test build, no `.tapp` to install again for this, except for the 1-100 % brightness of the light interface) shows the tabs White / Colour (not the light interface); the selected tab follows the mode set from the Tuya app; the hue wheel, saturation and brightness sliders change the lamp and the card follows the state sent back; in White the brightness slider matches the Tuya app's; a lamp without `dp_ct` shows no colour temperature; the same card for a `light2` (`Entrée-Porche`): open arc dial for the colour temperature and brightness, 1 % to 100 %; a value just set stays on screen until the device reports it (no new / old / new flicker); the options are hidden while the lamp is off or disconnected and come back when it is on (verified by Guillaume on the gateway, 12 November 2026)
- [ ] v0.1: check that `TuyaConfig` through the interface does not make the driver refuse (32 KB threshold)
- [ ] v0.2, Zigbee details sheet (22 November 2026, test build): **Details** on the Interrupteur Entrée card: IEEE address, `SNZB-01P`, eWeLink, endpoint 1, end device; battery 100 %, LQI, last message; `Power` row used by your rule (`Rule<n> (déclencheur)`), no value until the button is pressed, then *event* with the time; the rule set listed under the rules that name it; same on a lamp (router, `Power` and `Dimmer` *gateway*)
- [ ] v0.2, automations (23 November 2026, test build, **`.tapp` installed again**, `Restart 1`): Rules → **Automatisations** → new: *When* Interrupteur Entrée · Power = 2, *Then* a Récepteur radio switch on, a delay of 300 s with *restart*, the same switch off; saved: the boot log shows `TFL: automations started (2 rules)`; with the interface **closed**, a press switches it on, it goes off 5 minutes after the **last** press; `Restart 1`: still working; a Tuya DP as trigger (a pergola switched from the Smart Life app); a condition (all/any) that is not met: nothing happens; switch it off, **Previous version**; `Heap` at rest with and without automations
- [ ] v0.2, simple mode of the automations (7 December 2026, test build, interface only: no `.tapp` to install again): Rules → **Automatisations** → **New automation** opens the simple dialog. (1) *When* Interrupteur Entrée *is pressed once*: it shows `Power = 2` (**check the table of the SNZB-01P: once, twice, held**, else **Learn** and press), *Then* turn on two lights; saved, a press switches them on with the interface closed. (2) *When* a Tuya or Zigbee mains device *reconnects* (switch it off and on at the wall), *If* it *is on*, *Then* turn it off (**is the state right just after the reconnection?**). (3) *When* the button *is pressed twice*, *If* a lamp *is on*, *Then* turn off these lights, *Else* turn on these lights: two presses in a row alternate. Reopen each with **Modify** (simple mode again), **Advanced mode** and back, the *Else* line on the tile; an automation with a delay opens in advanced and **Simple mode** is greyed out
- [ ] v0.2, Zigbee card sliders (23 November 2026, test build): a dimmable Zigbee lamp's card shows **Intensité** (and **Température de couleur** if it has `CT`) at its current level; moving it changes the lamp, and the lamp's report keeps the slider there
- [ ] v0.2, pickers from the catalogue (23 November 2026, test build; Guillaume: the Récepteur radio's DPs and the clamp left out of the command lists, its card still showing its readings, **checked**; Zigbee `Dimmer` value **KO**, being looked into): in a new rule, the command list of Récepteur radio offers `switch_2 (switch) · allumer`..., `countdown_1 … (0-86399)`, `relay_status = memory`; Pince offers none of its readings; a Zigbee lamp offers `Dimmer … (0-254)`: picked in the free form, the text opens with 127 to change; in the guided mode a field asks for the value; the saved rule works
- [x] v0.2, Tuya product (22 November 2026, checked on the gateway by Guillaume, test build, **`.tapp` installed again**, `Restart 1`): Récepteur radio's sheet shows *Quad switch* first (probable) before any scan, then **Identify**: its product id appears after about 10 s, the quad switch stays first; Entrée-Porche: *CCT lightbulb* (probable, same product id); the **Catalogue** column names the DPs (`light · brightness · integer 10-1000`...); the link opens the tuya-local file; `Heap` during the scan
- [ ] v0.2, Tuya details sheet (22 November 2026, test build): **Details** on the Pergola 1 card: id, IP, protocol 3.4, `keep` 21, 22, 24; 11 DPs with their codes; 20, 21, 22, 24 marked *Matter · Pergola 1* (*hors Matter*); 20, 21, 22, 24, 34 *gateway*; switching the light from the Tuya app shows the DPs it sends as *event* with the time; no key anywhere; readable on a phone (one block per DP)
- [x] v0.2, Tuya configuration device by device (18 November 2026, firmware of the same day flashed, `.tapp` installed again): the Tuya cards show their controls (dimmer, colour, speed...), sub-devices of the Tuya gateway included; the gateway's log shows `TuyaConfig <name>` commands and no bare `TuyaConfig`; with less than 30 KB free the controls are still there (no "not enough memory" note)
- [x] v0.2, robustness (18 November 2026, bugs T2 to T4, `.tapp` installed again; checked by Guillaume the same day: 67 KB free at rest, 54 KB with the full interface open, 13 KB of the 15 KB budget): the interface opens as before and `Status 4` heap, after `Br tasmota.gc()`, at rest and with an interface open is unchanged or lower; the device list is complete (same count as `ZbStatus1`); with an interface open on a phone, turn its Wi-Fi off for 5 minutes while devices send events: the heap does not fall (the stream is closed once 6 KB are waiting), and the page follows again once back; Refresh does not run `TuyaConfig` again (log level 3)
- [x] v0.2, gateway restart with a page open (18 November 2026, bug T1, `.tapp` installed again): open `/tf` (full and light interface), use it a few minutes so that events come in, then `Restart 1` from Tasmota's console; the badge goes to "reconnecting…", then back to "live"; right after, a Zigbee button press and a Tuya change (button, Smart Life) show up on the cards (and in the Events tab of the full interface) within 2 s, without reloading the page
- [x] v0.2, Tuya connection, Zigbee errors (18 November 2026, bugs T5, T11, `.tapp` installed again; checked by Guillaume on 20 November 2026): with the Devices screen open, cut a Tuya device at the wall: its card says "disconnected" and its controls are greyed within a few seconds (the driver notices the loss), then "connected" again once it is back, without Refresh (a Tuya gateway: its sub-devices follow it); Toggle on a Zigbee device that does not answer, or Pair while Zigbee refuses it, shows Tasmota's answer under the card or the button (T8, the light interface's cache, went with it)
- [x] v0.2, no interface in the `.tapp`, local copy (18 November 2026, `.tapp` installed again by hand, `Restart 1`; **checked by Guillaume on 19-20 November 2026**; Berry `HeapUsed` 46 KB with the interface closed, 63 KB just after it loaded): the `.tapp` is about 29 KB; `/tf` loads the interface from GitHub (Diagnostics: source `github`), and the Diagnostics screen says "No copy"; **Save a local copy**: the progress bar runs, then "The gateway has a copy of this version", `TasmoFlow.tapp.js` (about 36 KB) is next to `TasmoFlow.tapp`, and the log shows `TFL: local copy of the interface saved`; reload: source `local`; browser offline (or `gnatali.github.io` blocked): `/tf` still opens the whole interface (Rules, Events, Console...) and devices answer; **Delete the copy**: "No copy", the file is gone, and offline `/tf` only shows the line "GitHub cannot be reached and this gateway has no local copy"; memory at rest and with an interface open (after `Br tasmota.gc()`) unchanged (13 KB with the interface open on 18 November 2026)
- [x] v0.2, update with a local copy (the next test build after the item above; checked by Guillaume on 19 November 2026, update to the T6/T9 build): the banner offers the update over every screen, **Update** installs it with no confirmation and the page comes back on the new build; the old copy is not loaded (source `github`), and within a few seconds Diagnostics says "The gateway has a copy of this version" again (saved by itself); **Later** hides the banner
- [x] v0.2, Tuya command not answered (20 November 2026, test build; then the firmware of 21 November, commit `fd7f7cc`; checked by Guillaume on 21 November 2026): unplug a Tuya Wi-Fi lamp and switch it on at once from its card: "The device did not answer the command." under the card about 5 s later; with the new firmware the card also goes "disconnected" (log `disconnected: no reply to command`), then back once the lamp is plugged in again; a lamp that answers never shows the message
- [x] v0.2, Zigbee device that does not answer (20 November 2026, test build, no `.tapp` to install again; checked by Guillaume the same day): cut a Zigbee plug, **Toggle**: "The device does not answer (unreachable)." under the card and "unreachable" in its line; plug it back, **Toggle**: the plug switches, both go away; a mains device shows no battery
- [x] v0.2, T10 (21 November 2026, test `.tapp` installed **by hand** once, `Restart 1`; checked by Guillaume the same day, two updates, `one rename` both times, `.bak` right, no `.new` left; memory: 67 KB at rest, 43 KB open, 63 KB after closing, see the tracking): run `Build` again, then **Update** twice in a row: each time the log shows `TFL: update installed (one rename), restarting`, the page comes back on the new build, `TasmoFlow.tapp.bak` (the previous version, same size as the old `.tapp`) is next to `TasmoFlow.tapp`, and no `.new` or `.bak.new` is left; memory unchanged
- [x] v0.2, T7 and T12 (21 November 2026, `.tapp` installed again; checked by Guillaume the same day with the recipe: `curl` as the second interface, `CONTENT-LENGTH`, requests without token, DevTools offline): two browsers on the Rules screen, edit Rule1 in both, Save in both quickly: one says "Saved", the other "Another interface is saving rules at the same time", and Rule1 holds the text of the one that said Saved; with the interface closed, `curl "http://<gateway>:8384/api/status"` (no token) every minute: the server still stops 5 minutes after the interface was closed (`TFL: API server stopped`); unplug the gateway's network cable for 10 s with an interface open: the stream comes back without the Events tab showing the old events again
- [x] v0.2, renaming (21 November 2026, test build, no `.tapp` to install again; Tuya needs the firmware with `TuyaRename`; checked by Guillaume the same day, `0.2.0-dev.1a7f51a`, firmware `4bf2549`): rename a Zigbee device from its card: the card and `ZbInfo` show the new name, still there after `Restart 1`; with `SetOption83 1`, a rule `ZbReceived#<old name>#Power` is offered, rewritten, and still fires; rename a Tuya device bound to Matter: Google Home keeps it (endpoint unchanged in the driver's page), its card keeps its controls, a rule `TuyaSend <old name>,1,true` is rewritten and works; a name already used and a comma are refused
- [x] v0.1: what stays allocated after the first opening (6 KB free heap, 4 KB Berry): not pursued, dropped at Guillaume's request (12 November 2026)
