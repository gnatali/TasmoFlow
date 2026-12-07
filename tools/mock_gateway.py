#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
"""Simulated gateway, to develop the interface without hardware.

Mimics the extension's two servers:
  - port --web (8080 by default): /tf page, extracted as is from
    extension/tasmoflow.be to test the real loader;
  - port --api (8384 by default): /local.js (the local copy, gzip), /api/status, /api/devices,
    /api/cmd, /api/rules, /api/autoexec, /api/update* (the .tapp and the local copy),
    /api/rule_set, /api/rule_apply, /api/rule_restore and /api/events (SSE), with the same CORS
    headers as tf_http.be.

Three fake Zigbee devices send events every 2 seconds. Four fake Tuya devices answer
TuyaEnable, TuyaStatus, TuyaConfig and TuyaSend like the firmware's driver (formats from
docs/tuya-local.en.md of the firmware repository); --no-tuya simulates a gateway without it;
--zb-names answers SetOption83 ON.

The page loads the local copy first if there is one (none at start; the interface saves it, or
the test hook /__test/reset?copy=1), then --cdn. --full serves the interface (dist/app.js) from
the API port, with its SRI hash, in place of GitHub Pages.

Usage: npm run build && python3 tools/mock_gateway.py --full
       then open http://localhost:8080/tf
"""

import argparse
import base64
import io
import zipfile
import gzip
import hashlib
import json
import pathlib
import random
import re
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import version as tf_version

ROOT = pathlib.Path(__file__).resolve().parent.parent
TOKEN = "0123456789abcdef0123456789abcdef"

DEVICES = {
    "0x1A2B": {"addr": "0x1A2B", "name": "Bouton salon", "model": "WXKG01LM", "manufacturer": "LUMI",
               "lqi": 120, "battery": 87, "lastseen": 12, "reachable": True, "router": False,
               "info": {"BatteryPercentage": 87}},
    "0x3C4D": {"addr": "0x3C4D", "name": "Lampe salon", "model": "TRADFRI bulb E27", "manufacturer": "IKEA of Sweden",
               "lqi": 200, "battery": -1, "lastseen": 3, "reachable": True, "router": True,
               "info": {"Power": 0, "Dimmer": 180}},
    "0x5E6F": {"addr": "0x5E6F", "name": "Capteur bureau", "model": "WSDCGQ11LM", "manufacturer": "LUMI",
               "lqi": 95, "battery": 64, "lastseen": 40, "reachable": True, "router": False,
               "info": {"Temperature": 21.4, "Humidity": 48.2, "BatteryPercentage": 64}},
}

# Tuya driver: state (TuyaStatus) and configuration without keys (TuyaConfig)
TUYA = {
    "Ventilateur": {"Connected": True, "Ip": "192.168.1.20", "Version": "3.5", "Dps": {"20": False, "60": True, "62": 3}},
    "Lampe bureau": {"Connected": True, "Ip": "192.168.1.40", "Version": "3.3", "Dps": {"20": True, "21": "white", "22": 500, "23": 300}},
    "Pince": {"Connected": True, "Ip": "192.168.1.80", "Version": "3.5", "Dps": {"133": 592, "131": 1234}},
    "Entrée-Porche": {"Connected": False, "Ip": "192.168.1.174", "Version": "3.3", "Dps": {}},
    "Guirlande": {"Connected": True, "Ip": "192.168.1.50", "Version": "3.4", "Dps": {"20": True, "21": "colour", "22": 800, "24": "00f003e803e8"}},
    "Salon, TV": {"Connected": True, "Ip": "192.168.1.60", "Version": "3.3", "Dps": {"1": False}},
    "Cuisine, bas": {"Connected": True, "Ip": "192.168.1.61", "Version": "3.3", "Dps": {"1": False}},
}
TUYA_CONF = {"devices": [
    {"name": "Ventilateur", "id": "00000000000000fan001", "key": "***", "ip": "192.168.1.20", "version": "3.5",
     "matter": [{"ep": "Ventilateur", "type": "fan", "dp": 60, "dp_speed": 62, "speed_min": 1, "speed_max": 6},
                {"ep": "Lumière ventilateur", "type": "light0", "dp": 20}]},
    {"name": "Lampe bureau", "id": "00000000000000lamp01", "key": "***", "ip": "192.168.1.40", "version": "3.3",
     "matter": [{"ep": "Lampe bureau", "type": "light2", "enabled": False, "dp": 20, "dp_mode": 21, "dp_bri": 22, "dp_ct": 23}],
     # what the import writes (TuyaImport.codes): every DP of the device, used or not
     "codes": {"switch_led": 20, "work_mode": 21, "bright_value_v2": 22, "temp_value_v2": 23, "scene_data_v2": 25, "countdown_1": 26}},
    {"name": "Pince", "id": "00000000000000pinc01", "key": "***", "ip": "192.168.1.80", "version": "3.5",
     "sensors": {"Total puissance": [133, 1, "W"], "Total energie": [131, 100, "kWh"]}},
    {"name": "Entrée-Porche", "id": "00000000000000port01", "key": "***", "ip": "192.168.1.174", "version": "3.3"},
    {"name": "Guirlande", "id": "00000000000000gui001", "key": "***", "ip": "192.168.1.50", "version": "3.4",
     "matter": [{"ep": "Guirlande", "type": "light3", "dp": 20, "dp_mode": 21, "dp_bri": 22, "dp_colour": 24}]},
    {"name": "Salon, TV", "id": "00000000000000stv001", "key": "***", "ip": "192.168.1.60", "version": "3.3",
     "matter": [{"ep": "TV", "type": "relay", "dp": 1}]},
    {"name": "Cuisine, bas", "key": "***", "ip": "192.168.1.61", "version": "3.3",   # no id: cannot be addressed
     "matter": [{"ep": "Bas", "type": "relay", "dp": 1}]},
]}

events = []
events_lock = threading.Lock()
seq = 0
MAX_FEEDS = 3        # like tasmoflow.be: beyond, the oldest stream gets `event: stop` and is closed
feeds = []           # one dict per open stream: {"stop": bool}


def push_event(addr, attrs):
    global seq
    with events_lock:
        seq += 1
        d = DEVICES[addr]
        payload = {"seq": seq, "type": "zigbee", "ts": int(time.time()), "device": addr, "name": d["name"],
                   "attrs": dict({"Device": addr}, **attrs, LinkQuality=d["lqi"])}
        events.append((seq, f"id: {seq}\ndata: {json.dumps(payload)}\n\n"))
        del events[:-50]


def push_tuya(name, dps=None, connected=None):
    """A Tuya event: DP changes, or a connection change (the driver's TuyaConnected and
    TuyaDisconnected, relayed by tasmoflow.be since 18 November 2026)."""
    global seq
    with events_lock:
        seq += 1
        payload = {"seq": seq, "type": "tuya", "ts": int(time.time()), "name": name}
        payload.update({"dps": dps} if connected is None else {"connected": connected})
        events.append((seq, f"id: {seq}\ndata: {json.dumps(payload)}\n\n"))
        del events[:-50]


# automations (tf_auto.be): the two files, their .new and .bak, and the engine's state
AUTO = {"json": None, "be": None, "bak": None, "new": {"json": b"", "be": b""}, "loaded": False, "error": None}


def auto_route(path, q, body):
    """/api/automations*: as tf_auto.be answers. The Berry is not compiled here: a text that does not start
    like the generator's is taken as not compiling. Returns (status, json)."""
    if path == "/api/automations":
        return 200, {"ok": True, "loaded": AUTO["loaded"], "error": AUTO["error"], "bak": AUTO["bak"] is not None,
                     "autos": json.loads(AUTO["json"]) if AUTO["json"] else []}
    if path == "/api/automations_put":
        if body is None:
            return 400, {"error": "method"}
        f = q.get("f")
        if f not in ("json", "be"):
            return 400, {"error": "file"}
        off, size = int(q.get("off", "0")), int(q.get("size", "0"))
        if off == 0:
            if size <= 0 or size > 16384:
                return 400, {"error": "size"}
            AUTO["new"][f] = b""
        elif off != len(AUTO["new"][f]):
            return 400, {"error": "offset"}
        data = base64.b64decode(body)
        if not data:
            return 400, {"error": "empty"}
        AUTO["new"][f] += data
        return 200, {"ok": True, "written": len(AUTO["new"][f])}
    if path == "/api/automations_apply":
        if int(q.get("json", "0")) != len(AUTO["new"]["json"]) or not AUTO["new"]["json"]:
            return 400, {"error": "size json"}
        if int(q.get("be", "0")) != len(AUTO["new"]["be"]) or not AUTO["new"]["be"]:
            return 400, {"error": "size be"}
        if not AUTO["new"]["be"].startswith(b"# TasmoFlow automations"):
            return 400, {"error": "compile syntax_error: not the generator's"}
        if AUTO["json"] is not None:
            AUTO["bak"] = (AUTO["json"], AUTO["be"])
        AUTO["json"], AUTO["be"] = AUTO["new"]["json"], AUTO["new"]["be"]
        AUTO["new"] = {"json": b"", "be": b""}
        AUTO["loaded"], AUTO["error"] = True, None
        return 200, {"ok": True, "loaded": True}
    if path == "/api/automations_restore":
        if AUTO["bak"] is None:
            return 400, {"error": "no copy"}
        AUTO["json"], AUTO["be"] = AUTO["bak"]
        AUTO["bak"] = None
        return 200, {"ok": True}
    return 400, {"error": "route"}


def push_scan():
    """The end of a TuyaScan, as tasmoflow.be relays it (since 22 November 2026): each Wi-Fi device's
    id and product id (made up here)."""
    global seq
    with events_lock:
        seq += 1
        devs = [{"id": d["id"], "product_key": "keyLAMP000000001" if d["name"] == "Lampe bureau" else "keyOTHER00000001"}
                for d in TUYA_CONF["devices"] if d.get("id")]
        payload = {"seq": seq, "type": "tuyascan", "ts": int(time.time()), "devices": devs}
        events.append((seq, f"id: {seq}\ndata: {json.dumps(payload)}\n\n"))
        del events[:-50]


T_FIRST = []


def restart(seconds):
    """A restart: every connection is cut for `seconds`, then the extension starts again and numbers
    its events from 1, like tasmoflow.be (`self.seq = 0` in init())."""
    global seq
    with events_lock:
        seq = 0
        events.clear()
    STATE["down_until"] = float("inf") if seconds is None else time.monotonic() + seconds
    STATE["boot"] = time.monotonic() + (seconds or 0)


def since_first_call():
    """Seconds since the first API request (the delays of --zb-delay and --tuya-delay start then)."""
    if not T_FIRST:
        T_FIRST.append(time.monotonic())
    return time.monotonic() - T_FIRST[0]


TUYA_CONF_READS = {"whole": 0, "one": 0}      # TuyaConfig requests, for the tests (/__test/tuyaconfig)


def tuya_command(c):
    """Response to a Tuya* command (None: not one)."""
    word, _, arg = c.partition(" ")
    arg = arg.strip()
    if word == "TuyaEnable":
        return {"TuyaEnable": {"Enabled": True, "State": "running"}}
    if word == "TuyaConfig":
        TUYA_CONF_READS["one" if arg else "whole"] += 1
        if not arg:
            return {"TuyaConfig": TUYA_CONF}
        # one device (name or id, any case) or a sub-device, like the firmware since 18 November 2026
        for d in TUYA_CONF["devices"]:
            for e in [d] + d.get("children", []):
                if arg.lower() == e["name"].lower() or arg == e.get("id"):
                    return {"TuyaConfig": e}
        return {"TuyaConfig": {"Error": "unknown device"}}
    if word == "TuyaScan":
        # like the driver: answered at once, the result published at the end (1 s here instead of 10)
        threading.Timer(1.0, push_scan).start()
        return {"TuyaScan": f"discovery started for {int(arg or 20)} s"}
    if word == "TuyaRename":
        # like the driver (firmware of 21 November 2026): split at the last comma, a device or a
        # sub-device by name (any case) or id; a binding without "ep" keeps the old name
        ref, _, new = arg.rpartition(",")
        ref, new = ref.strip(), new.strip()
        if not ref or not new:
            return {"TuyaRename": {"Error": "syntax: TuyaRename <device>,<new name>"}}
        entries = [e for d in TUYA_CONF["devices"] for e in [d] + d.get("children", [])]
        hit = next((e for e in entries if e.get("id") == ref or e["name"].lower() == ref.lower()), None)
        if hit is None:
            return {"TuyaRename": {"Error": "unknown device"}}
        if any(e is not hit and (e["name"].lower() == new.lower() or e.get("id") == new) for e in entries):
            return {"TuyaRename": {"Error": "name or id already used"}}
        old = hit["name"]
        for m in hit.get("matter", []):
            m.setdefault("ep", old)
        hit["name"] = new
        if old in TUYA:
            TUYA[new] = TUYA.pop(old)
        return {"TuyaRename": {"Old": old, "New": new}}
    if word == "TuyaStatus":
        return {"TuyaStatus": {n: d for n, d in TUYA.items() if not arg or n.lower() == arg.lower()}}
    if word == "TuyaSend":
        name, _, rest = arg.partition(",")
        dp, _, value = rest.partition(",")
        # like the driver's find_node: the name (any case) or the device id; the argument is cut at
        # the first two commas, so a name with a comma never matches
        key = name.strip().lower()
        real = next((n for n in TUYA if n.lower() == key), None)
        if real is None:
            real = next((c["name"] for c in TUYA_CONF["devices"] if c.get("id") == key), None)
        d = TUYA.get(real)
        if d is None:
            return {"TuyaSend": "Unknown device"}
        if not d["Connected"]:
            return {"TuyaSend": "Device not connected"}
        if value == "toggle":
            if not isinstance(d["Dps"].get(dp), bool):
                return {"TuyaSend": "toggle: DP not boolean"}
            new = not d["Dps"][dp]
        else:
            try:
                new = json.loads(value)
            except ValueError:      # not JSON: the driver takes the text as it is (`colour`)
                new = value
        if real == STATE.get("tuya_silent"):    # the driver still takes it as connected: Done, then nothing
            return {"TuyaSend": "Done"}
        d["Dps"][dp] = new
        # a real driver reports the new value a moment after the command (network round trip)
        threading.Timer(0.4, push_tuya, (real, {dp: new})).start()
        return {"TuyaSend": "Done"}
    return None


# Tasmota rule sets (Rule1..Rule3) and the previous copy kept by tf_rules.be
RULES = {n: {"on": False, "once": False, "stop": False, "text": "", "bak": None} for n in (1, 2, 3)}
RULES[1].update(on=True, text="on Button1#State=3 do Power2 toggle endon")
RULES[2].update(text="on Time#Minute=60 do Power1 0 endon on System#Boot do Backlog Delay 50; Power1 1 endon")
BERRY_RULES = [{"rule": "Tuya", "id": "nil"}, {"rule": "Button1#State", "id": "my_script"},
               {"rule": "MtrReceived", "id": "<instance: TuyaLocal()>"}]
AUTOEXEC = """import tuya_local
var tl = tuya_local.TuyaLocal()
tasmota.add_rule("Button1#State", def (v) print("button", v) end, "my_script")
"""
RULE_BUF = {"n": 0, "text": "", "id": 0}     # like tf_rules.be: one text, owned by the last rule_set (T7)


def rule_view(n):
    r = RULES[n]
    return {"State": "ON" if r["on"] else "OFF", "Once": "ON" if r["once"] else "OFF",
            "StopOnError": "ON" if r["stop"] else "OFF", "Length": len(r["text"]),
            "Free": 511 - len(r["text"]), "Rules": r["text"]}


def rule_command(c):
    """Response to a Rule<n> command (None: not one)."""
    m = re.fullmatch(r"Rule([1-3])(?: (.*))?", c, re.S)
    if not m:
        return None
    n, arg = int(m.group(1)), m.group(2)
    r = RULES[n]
    if arg is not None:
        arg = arg.strip()
        flags = {"0": ("on", False), "1": ("on", True), "4": ("once", False), "5": ("once", True),
                 "8": ("stop", False), "9": ("stop", True)}
        if arg in flags:
            r[flags[arg][0]] = flags[arg][1]
        elif arg == "2":
            r["on"] = not r["on"]
        elif arg == '""':
            r["text"] = ""
        elif arg.startswith("+"):
            r["text"] += arg[1:]
        else:
            r["text"] = arg
    return {f"Rule{n}": rule_view(n)}


def rule_apply(n, text):
    """What tf_rules.apply() does: copy the current text, write, return an error code or None."""
    r = RULES[n]
    if r["text"] == text:
        return None
    r["bak"] = r["text"]
    r["text"] = text
    return None


# The gateway's identity and the update, shared by the web and API servers. A restart is a
# period during which every connection is cut; the new version comes out of the installed .tapp.
STATE = {"version": tf_version.resolve(), "down_until": 0.0, "next_version": None, "boot": time.monotonic(),
         "restart_s": 2.0, "never": False, "new": b"", "total": 0, "js": None, "js_sha": "", "jsnew": b""}
# its file system, for the room check of an update (bytes): free space, the installed .tapp, its .bak
FS_DEFAULT = {"free": 180 * 1024, "tapp": 83069, "bak": 0}
FS = dict(FS_DEFAULT)
MARGIN = 20 * 1024


def app_sha():
    """tasmoflow.APP_SHA: SHA-256 of app.js.gz as pack_tapp.py makes it (fixed level and date)."""
    return hashlib.sha256(gzip.compress((ROOT / "dist" / "app.js").read_bytes(), compresslevel=9, mtime=0)).hexdigest()


def copy_state():
    """tasmoflow.copy_state(): 0 no local copy, 1 this version's, 2 another version's."""
    if STATE["js"] is None:
        return 0
    return 1 if STATE["js_sha"] == app_sha() else 2


def room(total, js=False):
    """tf_update.be's room(): the new file needs `total` + 20 KB; a stale file, and the .bak (a
    .tapp) or the old copy (a local copy) can be deleted for it."""
    stale = len(STATE["jsnew" if js else "new"])
    old = len(STATE["js"] or b"")
    return {"free": FS["free"], "tapp": FS["tapp"], "bak": FS["bak"], "js": old, "stale": stale, "need": total + MARGIN,
            "room": FS["free"] + stale + (old if js else FS["bak"]) >= total + MARGIN}


def copy_route(path, q, body):
    """/api/update*?f=js: the local copy, as tf_update.be writes it. Returns (status, json)."""
    if path == "/api/update_check":
        return 200, {"ok": True, **room(int(q.get("size", "0") or 0), True)}
    if path == "/api/update":
        off, total = int(q.get("off", "0") or 0), int(q.get("size", "0") or 0)
        if off == 0:
            if not room(total, True)["room"]:
                return 400, {"error": "space"}
            FS["free"] += len(STATE["jsnew"]) + len(STATE["js"] or b"")
            STATE.update(jsnew=b"", js=None, js_sha="")
        elif off != len(STATE["jsnew"]):
            return 400, {"error": "offset"}
        data = base64.b64decode(body)
        STATE["jsnew"] += data
        FS["free"] -= len(data)
        return 200, {"ok": True, "written": len(STATE["jsnew"])}
    if path == "/api/update_abort":
        FS["free"] += len(STATE["jsnew"])
        STATE["jsnew"] = b""
        return 200, {"ok": True}
    new = STATE["jsnew"]
    if len(new) != int(q.get("size", "0") or 0):
        return 400, {"error": "incomplete"}
    if new[:3] != b"\x1f\x8b\x08":
        return 400, {"error": "format"}
    if hashlib.sha256(new).hexdigest() != app_sha():    # the hash of the .tapp, not one from the browser
        return 400, {"error": "hash"}
    STATE.update(js=new, js_sha=app_sha(), jsnew=b"")
    return 200, {"ok": True}


def version():
    if STATE["next_version"] and time.monotonic() >= STATE["down_until"]:
        STATE["version"], STATE["next_version"] = STATE["next_version"], None
    return STATE["version"]


def is_down():
    version()
    return time.monotonic() < STATE["down_until"]


def update_route(path, q, body):
    """/api/update*: the checks of tf_update.be. Returns (status, json)."""
    if path == "/api/update_drop":
        FS["free"] += len(STATE["js"] or b"") + len(STATE["jsnew"])
        STATE.update(js=None, js_sha="", jsnew=b"")
        return 200, {"ok": True}
    if q.get("f") == "js":
        return copy_route(path, q, body)
    if path == "/api/update_check":
        total = int(q.get("size", "0") or 0)
        if total <= 0 or total > 153600:
            return 400, {"error": "size"}
        return 200, {"ok": True, **room(total)}
    if path == "/api/update":
        if body is None:
            return 400, {"error": "method"}
        off, total = int(q.get("off", "0") or 0), int(q.get("size", "0") or 0)
        if off == 0:
            if total <= 0 or total > 153600:
                return 400, {"error": "size"}
            r = room(total)
            if not r["room"]:
                return 400, {"error": "space"}
            FS["free"] += r["stale"]
            if FS["free"] < r["need"]:          # the previous copy goes only when its room is needed
                FS["free"] += FS["bak"]
                FS["bak"] = 0
            STATE["new"], STATE["total"] = b"", total
        elif off != len(STATE["new"]):
            return 400, {"error": "offset"}
        data = base64.b64decode(body)
        if not data:
            return 400, {"error": "empty"}
        STATE["new"] += data
        FS["free"] -= len(data)
        return 200, {"ok": True, "written": len(STATE["new"])}
    if path == "/api/update_abort":
        FS["free"] += len(STATE["new"])
        STATE["new"], STATE["total"] = b"", 0
        return 200, {"ok": True}
    # /api/update_apply
    new, total = STATE["new"], int(q.get("size", "0") or 0)
    if total <= 0 or len(new) != total:
        return 400, {"error": "incomplete"}
    if new[:4] != b"PK\x03\x04":
        return 400, {"error": "format"}
    if hashlib.sha256(new).hexdigest() != q.get("sha256", "").lower():
        return 400, {"error": "hash"}
    ver = re.search(rb'static var VERSION\s*=\s*"([^"]+)"', zipfile.ZipFile(io.BytesIO(new)).read("tasmoflow.be"))
    STATE["next_version"] = ver.group(1).decode() if ver else STATE["version"]
    # the old .bak goes, the installed .tapp becomes the .bak (copied, then the new file renamed onto it:
    # tf_update.be since T10; the space used in the end is the same as with the two renames of before)
    FS["free"] += FS["bak"]
    FS["bak"], FS["tapp"] = FS["tapp"], len(new)
    STATE["new"] = b""
    if STATE["js"] is not None:
        STATE["js_sha"] = "another version"    # the new .tapp carries another APP_SHA
    restart(None if STATE["never"] else 1.5 + STATE["restart_s"])
    return 200, {"ok": True, "restart": True}


def simulator():
    while True:
        time.sleep(2)
        if STATE.get("quiet"):       # test hook /__test/quiet: no random events, only the ones a test sends
            continue
        r = random.random()
        if r < 0.4:
            t = round(21 + random.uniform(-1, 1), 1)
            DEVICES["0x5E6F"]["info"]["Temperature"] = t
            push_event("0x5E6F", {"Temperature": t, "Endpoint": 1})
        elif r < 0.7:
            push_event("0x1A2B", {"Click": random.choice(["single", "double", "long"]), "Endpoint": 1})
        else:
            push_event("0x3C4D", {"Power": DEVICES["0x3C4D"]["info"]["Power"], "Endpoint": 1})


def loader_html(api_port, cdn, sri, token, upd=""):
    """Rebuilds the /tf page from the strings of page_tf() in tasmoflow.be."""
    src = (ROOT / "extension" / "tasmoflow.be").read_text()
    body = src[src.index("def page_tf()"):]
    body = body[body.index("check_privileged_access"):]
    body = body[body.index("webserver.content_open"):body.index("webserver.content_close")]
    cfg = {"version": version(), "port": api_port, "token": token,
           "cdn": cdn, "sri": sri, "upd": upd, "copy": copy_state()}
    parts = []
    for call in re.findall(r"webserver\.content_send\((.*?)\)\n", body, re.S):
        call = call.strip()
        if call == "json.dump(cfg)":
            parts.append(json.dumps(cfg))
        else:
            parts.append("".join(re.findall(r"'((?:[^'\\]|\\.)*)'", call)))
    return "".join(parts)


class Web(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path.split("?")[0] != "/tf":
            self.send_error(404)
            return
        if is_down():                 # restarting: nothing answers
            self.close_connection = True
            self.connection.close()
            return
        html = loader_html(self.server.api_port, self.server.cdn, self.server.sri, self.server.token, self.server.upd).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(html)


class Api(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *a):
        pass

    def head(self, code, ctype, extra=()):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        for k, v in extra:
            self.send_header(k, v)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Connection", "close")
        self.end_headers()

    def json(self, code, obj):
        self.head(code, "application/json")
        self.wfile.write(json.dumps(obj).encode())

    def do_GET(self):
        self.route(None)

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0") or 0)
        if n > 3000:                  # tf_http.be's MAX_BODY
            self.close_connection = True
            return
        self.route(self.rfile.read(n).decode())

    def route(self, body):
        if is_down() and not self.path.startswith("/__test"):
            self.close_connection = True
            self.connection.close()
            return
        if self.path.startswith("/__test/reset"):     # test hook: ?version=&restart=&never=1&free=&tapp=&bak=&fail=&unreachable=<addr>&copy=0|1|2&feeds=1
            q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
            STATE.update(version=q.get("version", tf_version.resolve()), next_version=None,
                         down_until=0.0, restart_s=float(q.get("restart", "2")), never=q.get("never") == "1",
                         new=b"", total=0, boot=time.monotonic(), fail=q.get("fail", ""), unreachable=q.get("unreachable", ""))
            FS.update({k: int(q.get(k, v)) for k, v in FS_DEFAULT.items()})
            # a local copy: none, this version's, or another version's
            c = q.get("copy", "0")
            js = gzip.compress((ROOT / "dist" / "app.js").read_bytes(), compresslevel=9, mtime=0) if c != "0" else None
            STATE.update(js=js, js_sha=app_sha() if c == "1" else "another version", jsnew=b"")
            if q.get("feeds") == "1":      # earlier pages' streams (closed or not) stop counting
                with events_lock:
                    for f in feeds:
                        f["stop"] = True
                    feeds.clear()
            self.json(200, {"ok": True})
            return
        if self.path.startswith("/__test/zbevent"):      # test hook: ?addr=&attr=&value=, a Zigbee device sends one attribute
            q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
            push_event(q["addr"], {q["attr"]: q["value"]})
            self.json(200, {"ok": True})
            return
        if self.path.startswith("/__test/quiet"):        # test hook: ?on=1 stops the random events, ?on=0 starts them again
            q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
            STATE["quiet"] = q.get("on") == "1"
            self.json(200, {"ok": True})
            return
        if self.path.startswith("/__test/tuyaconn"):     # test hook: ?name=&on=0|1, a Tuya device lost or back
            q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
            TUYA[q["name"]]["Connected"] = q.get("on") == "1"
            push_tuya(q["name"], connected=q.get("on") == "1")
            self.json(200, {"ok": True})
            return
        if self.path.startswith("/__test/tuyasilent"):   # test hook: ?name= a Tuya device that takes commands
            q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))   # and never answers (cut at
            STATE["tuya_silent"] = q.get("name", "")                                   # the wall, not known yet)
            self.json(200, {"ok": True})
            return
        if self.path.startswith("/__test/tuyaconfig"):   # test hook: TuyaConfig requests so far
            self.json(200, TUYA_CONF_READS)
            return
        if self.path.startswith("/__test/restart"):   # test hook: ?n= events sent first, then a 2 s restart
            q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
            for i in range(int(q.get("n", "0"))):
                push_event("0x5E6F", {"Temperature": 20, "Endpoint": 1})
            if q.get("go") == "1":
                restart(2.0)
            self.json(200, {"ok": True, "seq": seq})
            return
        if len(self.path) + 13 > 512:
            # like tf_http.be since 10 November 2026 (checked on the gateway on 11 November with a
            # 900-character URL): a request line over 512 characters gets a 414 and no restart. It
            # used to restart the gateway from about 130, with the regular expression
            self.json(414, {"error": "uri_too_long"})
            return
        u = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(u.query, keep_blank_values=True))
        if body is not None and u.path == "/api/cmd":
            q["c"] = body             # POST: the command is the body
        if body is not None and u.path == "/api/rule_set":
            q.update(i="0", x=body)   # POST: the new text is the body
        elif u.path == "/api/rule_set":
            self.json(400, {"error": "method"})
            return
        if u.path == "/app.js":       # stands for GitHub Pages with --full
            self.head(200, "application/javascript")
            self.wfile.write((ROOT / "dist" / "app.js").read_bytes())
            return
        if u.path == "/local.js":     # the local copy, as the interface saved it
            if STATE["js"] is None:
                self.head(404, "text/plain")
                return
            self.head(200, "application/javascript", [("Content-Encoding", "gzip")])
            self.wfile.write(STATE["js"])
            return
        if not u.path.startswith("/api/"):
            self.head(500, "text/plain")
            self.wfile.write(b"Unsupported")
            return
        if q.get("t") != self.server.token:
            self.json(403, {"error": "token"})
            return
        if u.path == "/api/status":
            zb_up = since_first_call() >= self.server.zb_delay
            self.json(200, {"tasmoflow": version(), "device_name": self.server.name,
                            "firmware": {"Version": "16.0.0.2(zbgw03-matter)"}, "memory": {"heap_free": 62},
                            "ufs_size_kb": 320, "ufs_free_kb": FS["free"] // 1024, "uptime_s": int(time.monotonic() - STATE["boot"]),
                            "zigbee": zb_up, "zigbee_state": "running" if zb_up else "starting", "zigbee_devices": len(DEVICES), "events_seq": seq, "feeds": len(feeds), "copy": copy_state(),
                            "wd": "/.extensions/TasmoFlow.tapp#"})
        elif u.path == "/api/devices":
            self.json(200, list(DEVICES.values()) if since_first_call() >= self.server.zb_delay else [])
        elif u.path.startswith("/api/automations"):      # not /api/autoexec
            code, obj = auto_route(u.path, q, body)
            self.json(code, obj)
        elif u.path.startswith("/api/update"):
            code, obj = update_route(u.path, q, body)
            self.json(code, obj)
        elif u.path == "/api/autoexec":
            self.json(200, {"exists": True, "size": len(AUTOEXEC), "text": AUTOEXEC})
        elif u.path == "/api/rules":
            self.json(200, {"rules": [{"n": n, "on": r["on"], "once": r["once"], "stop": r["stop"],
                                       "len": len(r["text"]), "free": 511 - len(r["text"]), "text": r["text"],
                                       "bak": r["bak"]} for n, r in RULES.items()],
                            "berry": BERRY_RULES})
        elif u.path == "/api/rule_apply":
            n = int(q.get("n", "0") or 0)
            err = "busy" if int(q.get("id", "0") or 0) != RULE_BUF["id"] else "chunk" if n != RULE_BUF["n"] else None
            if err is None and q.get("step") == "bak":
                RULES[n]["bak"] = RULES[n]["text"]
            elif err is None and q.get("step") == "put":
                RULES[n]["text"] = RULE_BUF["text"]
            elif err is None and q.get("step") == "check":
                RULE_BUF["text"] = ""
            elif err is None:
                err = "step"
            self.json(400 if err else 200, {"error": err} if err else {"ok": True})
        elif u.path in ("/api/rule_set", "/api/rule_restore"):
            n = int(q.get("n", "0") or 0)
            err = None
            if n not in RULES:
                err = "rule"
            elif u.path == "/api/rule_restore":
                RULE_BUF["id"] += 1           # a save under way loses its text, like tf_rules.apply()
                err = "nobackup" if RULES[n]["bak"] is None else rule_apply(n, RULES[n]["bak"])
            else:
                if int(q.get("i", "0") or 0) == 0:
                    RULE_BUF.update(n=n, text="", id=RULE_BUF["id"] + 1)
                RULE_BUF["text"] += q.get("x", "")
                if len(RULE_BUF["text"]) > 2200:
                    RULE_BUF["text"] = ""
                    err = "length"
            ok = {"ok": True, "id": RULE_BUF["id"]} if u.path == "/api/rule_set" else {"ok": True}
            self.json(400 if err else 200, {"error": err} if err else ok)
        elif u.path == "/api/cmd":
            c = q.get("c", "")
            if not c:
                self.json(400, {"error": "cmd"})
                return
            if c == "SetOption83":     # Zigbee rule triggers: short address (OFF) or friendly name (ON)
                self.json(200, {"SetOption83": "ON" if self.server.zb_names else "OFF"})
                return
            rr = rule_command(c)
            if rr is not None:
                self.json(200, rr)
                return
            tr = tuya_command(c)
            if c.split(" ")[0] == "TuyaEnable":
                # --tuya-disabled, --tuya-delay: what the real driver answers while it is off or waiting
                if self.server.tuya_disabled:
                    tr = {"TuyaEnable": {"Enabled": False, "State": "disabled"}}
                elif since_first_call() < self.server.tuya_delay:
                    tr = {"TuyaEnable": {"Enabled": True, "State": "waiting for Zigbee"}}
            if tr is not None:
                # Tasmota answers an unknown command with {"Command":"Unknown"}
                self.json(200, {"Command": "Unknown"} if self.server.no_tuya else tr)
                return
            word = c.split(" ")[0]
            if word == STATE.get("fail"):       # /__test/reset?fail=<command>: what Tasmota answers a refused command
                self.json(200, {word: "Unknown device"})
                return
            m = re.fullmatch(r"ZbName (0x[0-9A-Fa-f]{4}),(.*)", c, re.S)
            if m:      # like CmndZbName: {"0x1234":{"Name":"..."}}; an empty name removes it
                d = DEVICES.get(m.group(1).upper().replace("0X", "0x"))
                if d is None:
                    self.json(200, {"ZbName": "Unknown device"})
                    return
                d["name"] = m.group(2)[:32] or None
                self.json(200, {d["addr"]: {"Name": m.group(2)[:32]}})
                return
            m = re.fullmatch(r"ZbStatus3 (0x[0-9A-Fa-f]{4})", c)
            if m:      # like CmndZbStatus (dump mode 3): identity, last known data, link, as the response
                d = DEVICES.get(m.group(1).upper().replace("0X", "0x"))
                if d is None:
                    self.json(200, {"ZbStatus3": "Unknown device"})
                    return
                st = {"Device": d["addr"], "IEEEAddr": "0x00124B00" + d["addr"][2:] + "AB12",
                      "ModelId": d["model"], "Manufacturer": d["manufacturer"], "Endpoints": [1], "Config": []}
                if d.get("name"):
                    st["Name"] = d["name"]
                st.update(d["info"])
                st.update({"Reachable": d["reachable"], "LastSeen": d["lastseen"], "LinkQuality": d["lqi"]})
                self.json(200, {"ZbStatus3": [st]})
                return
            if word == "ZbPermitJoin":
                self.json(200, {"ZbPermitJoin": "Done"})
                return
            mv = re.fullmatch(r'ZbSend \{"device":"(0x[0-9A-F]{4})","send":\{"(Dimmer|CT)":(\d+)\}\}', c)
            if mv and mv.group(1) in DEVICES:     # a light's value: the lamp reports it back a moment later
                DEVICES[mv.group(1)]["info"][mv.group(2)] = int(mv.group(3))
                threading.Timer(0.3, push_event, (mv.group(1), {mv.group(2): int(mv.group(3)), "Endpoint": 1})).start()
                self.json(200, {"ZbSend": "Done"})
                return
            m = re.match(r'ZbSend \{"device":"(0x[0-9A-F]{4})","send":\{"Power":"Toggle"\}\}', c)
            if m and m.group(1) == STATE.get("unreachable"):
                # no answer from the device: Tasmota publishes {"Reachable":false} (Z_Unreachable), which
                # is also what the command answers
                push_event(m.group(1), {"Reachable": False})
                self.json(200, {m.group(1): {"Reachable": False}})
            elif m and m.group(1) in DEVICES:
                info = DEVICES[m.group(1)]["info"]
                info["Power"] = 1 - info.get("Power", 0)
                push_event(m.group(1), {"Power": info["Power"], "Endpoint": 1})
                self.json(200, {"ZbSend": "Done"})
            else:
                self.json(200, {"Command": c, "Simulated": True})
        elif u.path == "/api/events":
            since = int(q.get("since", "0") or 0)
            # like tasmoflow.be (T12): an EventSource that reconnects by itself sends the last id it got
            le = self.headers.get("Last-Event-ID", "")
            le = int(le) if le.isdigit() else 0
            if since < le <= seq:
                since = le
            self.head(200, "text/event-stream")
            self.wfile.write(b"retry: 3000\n\n")
            last = since
            me = {"stop": False}
            with events_lock:
                feeds.append(me)
                while len(feeds) > MAX_FEEDS:
                    feeds.pop(0)["stop"] = True
            try:
                while not is_down():      # a restart cuts the stream
                    if me["stop"]:
                        self.wfile.write(b"event: stop\ndata: {}\n\n")
                        self.wfile.flush()
                        return
                    with events_lock:
                        new = [e for e in events if e[0] > last]
                    for n, s in new:
                        self.wfile.write(s.encode())
                        last = n
                    self.wfile.flush()
                    time.sleep(0.2)
            except (BrokenPipeError, ConnectionResetError):
                return
            finally:
                with events_lock:
                    if me in feeds:
                        feeds.remove(me)
        else:
            self.json(404, {"error": "route"})


def main():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--web", type=int, default=8080)
    p.add_argument("--api", type=int, default=8384)
    p.add_argument("--cdn", default="", help="address of app.js to try before the local copy")
    p.add_argument("--sri", default="")
    p.add_argument("--full", action="store_true", help="serve the full interface from the API port, as --cdn would")
    p.add_argument("--token", default=TOKEN, help="API token (32 hexadecimal characters)")
    p.add_argument("--no-tuya", action="store_true", help="gateway without the Tuya driver")
    p.add_argument("--zb-delay", type=float, default=0, help="seconds after start during which Zigbee is starting")
    p.add_argument("--tuya-delay", type=float, default=0, help="seconds after start during which the Tuya driver waits")
    p.add_argument("--tuya-disabled", action="store_true", help="Tuya driver present but disabled (TuyaEnable 0)")
    p.add_argument("--zb-names", action="store_true", help="SetOption83 ON: Zigbee rule triggers carry the friendly name")
    p.add_argument("--name", default="ZB-GW03 (simulated)", help="DeviceName reported by /api/status")
    p.add_argument("--version", default="", help="installed version, instead of the VERSION file (update tests)")
    p.add_argument("--upd", default="", help="address of the update manifest (latest.json) the /tf page checks")
    a = p.parse_args()
    if a.full:
        a.cdn = f"http://localhost:{a.api}/app.js"
        a.sri = "sha384-" + base64.b64encode(hashlib.sha384((ROOT / "dist" / "app.js").read_bytes()).digest()).decode()
    web = ThreadingHTTPServer(("127.0.0.1", a.web), Web)
    if a.version:
        STATE["version"] = a.version
    web.api_port, web.cdn, web.sri, web.token, web.upd = a.api, a.cdn, a.sri, a.token, a.upd
    api = ThreadingHTTPServer(("127.0.0.1", a.api), Api)
    api.name, api.token, api.no_tuya, api.zb_names = a.name, a.token, a.no_tuya, a.zb_names
    api.zb_delay, api.tuya_delay, api.tuya_disabled = a.zb_delay, a.tuya_delay, a.tuya_disabled
    api.daemon_threads = True
    threading.Thread(target=simulator, daemon=True).start()
    threading.Thread(target=api.serve_forever, daemon=True).start()
    print(f"Simulated gateway: http://localhost:{a.web}/tf (API on port {a.api})")
    web.serve_forever()


if __name__ == "__main__":
    main()
