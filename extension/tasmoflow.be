###################################################################################
# tasmoflow.be - TasmoFlow, no-code web interface for a Tasmota Zigbee gateway
#
# SPDX-License-Identifier: GPL-3.0-only
###################################################################################
# Two servers:
#
# - port 80, Tasmota's web server: "TasmoFlow" button in the main menu and /tf page,
#   protected by the web password, which loads the interface: the local copy if there is one
#   for this version (saved by the interface next to the .tapp, see tf_update.be), else GitHub
#   Pages (pinned version, SRI hash). The .tapp itself carries no interface (decision of
#   18 November 2026: it was 14 KB of the .tapp's 42).
#
# - port 8384, Berry asynchronous server (tf_http.be): JSON API, event stream
#   (Server-Sent Events) and the local copy. The main server cannot add
#   HTTP headers from Berry (neither CORS nor Content-Encoding): this second port can,
#   without rebuilding the firmware.
#
# RAM is the critical resource (no PSRAM): the port 8384 server only runs while an
# interface is open. The /tf page starts it, and so does /tf?w=1 (without password and
# without any data: it only starts the server, so that another gateway's interface can
# reach this one). It stops after IDLE_MS without a request or an open event stream.
# tf_http.be is only compiled when the server starts (loaded without cache, so it is freed
# when the server stops), and events are only kept while the server runs.
#
# The API routes require the `t` token, created at first start and only handed out
# by the /tf page.
#
# The @@...@@ markers are replaced by tools/pack_tapp.py.
###################################################################################

import webserver
import string
import json

#################################################################################
# Sends a file in 1 KB chunks, at the client's pace: a file of the .tapp must never be
# loaded into RAM in one go.
#################################################################################
class tf_streamer
  var cnx, f, cb

  def init(cnx, f)
    self.cnx = cnx
    self.f = f
    self.cb = / -> self.loop()
    tasmota.add_fast_loop(self.cb)
  end

  def loop()
    if !self.cnx.connected()    self.stop()   return  end
    if !self.cnx.buf_out_empty()   return   end
    var b = bytes()
    try b = self.f.readbytes(1024) except .. end     # the fast loop is not guarded: an error ends the answer
    if size(b) == 0
      self.cnx.content_stop()
      self.stop()
    else
      self.cnx.write(b)
    end
  end

  def stop()
    tasmota.remove_fast_loop(self.cb)
    if self.f != nil    self.f.close()    self.f = nil    end
  end
end

#################################################################################
# The Zigbee devices as a JSON list read like a file by tf_streamer, one device per read:
# with 30 or 40 devices and their attributes the answer is over 10 KB, never held whole in RAM.
# Only the short addresses are kept (a device removed meanwhile is skipped).
#################################################################################
class tf_devices
  var zb, addrs, i, sep

  def init(zb)
    self.zb = zb
    self.addrs = []
    self.i = 0
    self.sep = "["
    for d: zb    self.addrs.push(d.shortaddr)    end
  end

  def readbytes(n)
    var a = self.addrs
    var s = ""
    while s == "" && self.i < size(a)
      var d = self.zb.find(a[self.i])
      self.i += 1
      if d != nil
        s = self.sep + format('{"addr":"0x%04X","name":%s,"model":%s,"manufacturer":%s,'
                              '"lqi":%s,"battery":%s,"lastseen":%s,"reachable":%s,"router":%s,"info":%s}',
                              d.shortaddr, json.dump(d.name), json.dump(d.model), json.dump(d.manufacturer),
                              json.dump(d.lqi), json.dump(d.battery), json.dump(d.lastseen),
                              json.dump(d.reachable), json.dump(d.router), str(d.info()))
        self.sep = ","
      end
    end
    if s == "" && self.sep != nil       # after the last device: the end of the list, once
      s = self.sep == "[" ? "[]" : "]"
      self.sep = nil
    end
    return bytes().fromstring(s)
  end

  def close() end
end

#################################################################################
class tasmoflow
  static var VERSION = "@@VERSION@@"
  static var CDN = "@@CDN@@"            # GitHub Pages address ('' = local copy only)
  static var DIR = "@@APP_DIR@@"        # folder of app.js there: vX.Y.Z, or "dev" (test build, see below)
  static var SRI = "@@SRI@@"            # SRI hash (sha384) of app.js
  static var APP_SHA = "@@APP_SHA@@"    # SHA-256 of app.js.gz: the only local copy accepted
  static var PORT = 8384
  # rules of the firmware's Tuya driver; TuyaScan: the discovery's result, published once at its end
  # ({"TuyaScan":{"Devices":[{"id","ip","version","product_key"}]}}, TuyaLocal.report() then
  # tasmota.publish_result(), which runs the rules: xdrv_52_3_berry_tasmota.ino, l_publish_result)
  static var TUYA_RULES = ["Tuya", "TuyaConnected", "TuyaDisconnected", "TuyaScan"]
  static var IDLE_MS = 300000           # API server stopped after 5 minutes without a client
  static var MAX_EVENTS = 50            # events kept for clients that reconnect...
  static var MAX_EVENTS_B = 4096        # ... and their size in bytes (a Tuya status can be 1 KB)
  static var MAX_OUT = 6144             # unsent bytes after which an event stream is closed: above
                                        # MAX_EVENTS_B, which a new stream gets at once
  static var MAX_FEEDS = 3              # event streams open at the same time

  var wd                                # .tapp folder, e.g. '/.extensions/TasmoFlow.tapp#'
  var web                               # tf_http server on port 8384
  var rules                             # tf_rules (rule API), loaded with the server
  var upd                               # tf_update (update API), loaded at the first /api/update request
  var autoapi                           # tf_auto (automations API), loaded at the first /api/automations request
  var auto                              # tf_autolib instance running the automations (/tf_automations.be), or nil
  var auto_err                          # why they did not start, or nil
  var token
  var events                            # [ [seq, SSE text], ... ]
  var events_b                          # their size in bytes
  var seq
  var feeds                             # open SSE connections
  var ping
  var idle_at                           # millis() after which an unused API server stops
  var routes_added

  def init()
    self.wd = tasmota.wd
    self.events = []
    self.events_b = 0
    self.seq = 0
    self.feeds = []
    self.ping = 0
    self.idle_at = 0
    self.routes_added = false
    self.token = self.load_token()

    tasmota.add_driver(self)
    self.start_auto()
    # extension installed while running: Tasmota will not send web_add_handler again
    if webserver.state() != 0   self.web_add_handler()   end
    log(f"TFL: TasmoFlow {self.VERSION}, API on port {self.PORT} once an interface is opened", 2)
  end

  def unload()
    if self.auto != nil    self.auto.stop()    self.auto = nil    end
    self.stop_api()
    if self.routes_added    webserver.remove_route("/tf", webserver.HTTP_GET)    end
    tasmota.remove_driver(self)
  end

  #################################################################################
  # Helpers
  #################################################################################
  # the installed .tapp: tasmota.wd saved at load time, without its trailing '#'; or nil
  def tapp()
    var wd = self.wd
    if wd == nil || size(wd) < 2 || wd[size(wd) - 1] != '#'    return nil    end
    return wd[0 .. size(wd) - 2]
  end

  # local copy of the interface (<tapp>.js, gzipped): 0 none, 1 this version's (its SHA-256 was
  # checked when it was saved, see tf_update.be), 2 another version's (the .tapp was updated since)
  def copy_state()
    import path
    import persist
    var t = self.tapp()
    if t == nil || !path.exists(t + ".js")    return 0    end
    return persist.find('tasmoflow_js') == self.APP_SHA ? 1 : 2
  end

  static def zb()
    import global
    return global.contains('zigbee') ? global.zigbee : nil
  end

  static def load_token()
    import persist
    var t = persist.find('tasmoflow_token')
    if t == nil
      import crypto
      t = crypto.random(16).tohex()
      persist.tasmoflow_token = t
      persist.save()
    end
    return t
  end

  static def urldecode(s)
    var b = bytes()
    var i = 0
    var n = size(s)
    while i < n
      var c = s[i]
      if c == '+'
        b.append(' ')
      elif c == '%' && i + 2 < n
        b.add(int('0x' + s[i + 1 .. i + 2]), 1)
        i += 2
      else
        b.append(c)
      end
      i += 1
    end
    return b.asstring()
  end

  static def parse_query(uri)
    var q = {}
    var i = string.find(uri, '?')
    if i < 0    return q    end
    for kv: string.split(uri[i + 1 ..], '&')
      if size(kv) == 0    continue    end
      var j = string.find(kv, '=')
      if j < 0
        q[_class.urldecode(kv)] = ''
      elif j == 0
        continue
      else
        q[_class.urldecode(kv[0 .. j - 1])] = _class.urldecode(kv[j + 1 ..])
      end
    end
    return q
  end

  # value returned by a Tasmota command, or nil
  static def cmdv(cmd, key)
    var r = tasmota.cmd(cmd, true)
    return isinstance(r, map) ? r.find(key) : nil     # a string when the answer is not JSON
  end

  def send_json(cnx, code, s)
    cnx.send(code, "application/json", s)
    cnx.content_stop()
  end

  # returns the decoded query, or nil (and answers 403) if the token is missing
  # only a request with the token keeps the server awake: any device of the network used to,
  # with the RAM the running server holds (bug analysis T12)
  def authorized(cnx, uri)
    var q = self.parse_query(uri)
    if q.find('t') == self.token
      self.touch()
      return q
    end
    self.send_json(cnx, 403, '{"error":"token"}')
    return nil
  end

  #################################################################################
  # Port 80: button and /tf page
  #################################################################################
  def web_add_main_button()
    webserver.content_send("<p></p><form id=but_tasmoflow style='display: block;' action='tf' method='get'><button>TasmoFlow</button></form>")
  end

  def web_add_handler()
    if self.routes_added    return    end
    webserver.on("/tf", / -> self.page_tf(), webserver.HTTP_GET)
    self.routes_added = true
  end

  def page_tf()
    # /tf?w=1: wakes the API server for another gateway's interface (opaque request, no data)
    if webserver.has_arg("w")
      self.start_api()
      webserver.content_open(200, "text/plain")
      webserver.content_send("ok")
      webserver.content_close()
      return
    end
    # Tasmota refuses a protected page without a Referer header (typed address, bookmark)
    # and then sends nothing back. Without a Referer, answer with a page that reloads
    # itself: the browser then adds the Referer. `r=1` avoids a loop if the browser never
    # sends a Referer (privacy setting): SetOption128 1 is then the only way, as for
    # Tasmota's own pages.
    var referer = webserver.header("Referer")
    if (referer == nil || size(referer) == 0) && !webserver.has_arg("r")
      webserver.content_open(200, "text/html")
      webserver.content_send('<!doctype html><meta charset="utf-8"><title>TasmoFlow</title>'
                             '<script>location.replace("/tf?r=1")</script><a href="/tf?r=1">TasmoFlow</a>')
      webserver.content_close()
      return
    end
    if !webserver.check_privileged_access()   return nil   end
    self.start_api()
    var url = ''
    if size(self.CDN) > 0
      url = self.CDN + self.DIR + "/app.js"
      # test build (dev folder, no SRI, replaced at every run): never served from a cache
      if self.DIR == 'dev'    url += "?t=" + str(tasmota.millis())    end
    end
    # manifest of the latest version of this channel (releases: the root, test builds: dev/); the
    # interface compares it with VERSION (update.js)
    var upd = ''
    if size(self.CDN) > 0
      upd = self.CDN + (self.DIR == 'dev' ? 'dev/' : '') + 'latest.json'
    end
    var cfg = {
      'version': self.VERSION,
      'port': self.PORT,
      'token': self.token,
      'cdn': url,
      'sri': self.SRI,
      'upd': upd,
      'copy': self.copy_state()
    }
    webserver.content_open(200, "text/html")
    webserver.content_send(
      '<!doctype html><html><head><meta charset="utf-8">'
      '<meta name="viewport" content="width=device-width,initial-scale=1">'
      '<title>TasmoFlow</title></head><body>'
      '<div id="tasmoflow" style="font-family:system-ui,sans-serif;padding:2rem">TasmoFlow…</div>'
      '<script>window.TASMOFLOW=')
    webserver.content_send(json.dump(cfg))
    # the local copy of this version first (no SRI: its SHA-256 was checked when it was saved),
    # then GitHub; nothing else to try after that
    webserver.content_send(
      ';(function(c){'
        'c.api="http://"+location.hostname+":"+c.port;'
        'function add(src,sri,onerr){'
          'var s=document.createElement("script");s.src=src;'
          'if(sri){s.integrity=sri;s.crossOrigin="anonymous";}'
          's.onerror=onerr;document.head.appendChild(s);}'
        'function none(){document.getElementById("tasmoflow").textContent='
          '"TasmoFlow: GitHub cannot be reached and this gateway has no local copy of the interface";}'
        'function github(){if(c.cdn)add(c.cdn,c.sri,none);else none();}'
        'if(c.copy==1)add(c.api+"/local.js?v="+c.version,"",github);else github();'
      '})(window.TASMOFLOW);'
      '</script></body></html>')
    webserver.content_close()
  end

  #################################################################################
  # Port 8384: API, started on demand
  #################################################################################
  def touch()
    self.idle_at = tasmota.millis(self.IDLE_MS)
  end

  # Tasmota only keeps the .tapp folder in sys.path while it loads the extension, then removes
  # it: a later `import tf_http` fails ("module not found") unless the folder is added back.
  # Loads the file `name`.be of the .tapp and returns what it returns (a class), or nil.
  # Never raises: an error here must not stop /tf from answering (Tasmota then sends nothing,
  # and the browser shows ERR_EMPTY_RESPONSE).
  def load_module(name)
    import sys
    var path = sys.path()
    var added = path.find(self.wd) == nil
    if added    path.push(self.wd)    end
    var cls = nil
    try
      # not cached (like autoexec.be does for this extension): a cached module stays in RAM for
      # good, an uncached one is freed by tasmota.gc() once stop_api() dropped every reference
      import introspect
      cls = introspect.module(name, true)
    except .. as e, m
      log(f"TFL: cannot load {name}.be from '{self.wd}' ({e} {m})", 1)
    end
    var i = path.find(self.wd)
    if added && i != nil    path.remove(i)    end
    return cls
  end

  # The automations (Berry engine): /tf_automations.be, generated by the interface from /tf_automations.json
  # (app/src/auto_gen.js), returns a function that registers them through tf_autolib.be. Run at boot,
  # browser closed, and again by the API after a change (tf_auto.be): the previous ones are removed
  # first. The library stays loaded while automations run (it holds their rules and delays). Never
  # raises: a version that fails is removed (what it registered so far included), and the reason
  # kept for /api/automations. Returns nil, or the reason.
  def start_auto()
    import path
    if self.auto != nil    self.auto.stop()    self.auto = nil    end
    self.auto_err = nil
    if !path.exists("/tf_automations.be")    return nil    end
    var lib = self.load_module('tf_autolib')
    if lib == nil
      self.auto_err = "tf_autolib.be not loaded"
      return self.auto_err
    end
    var a = lib()
    try
      var f = open("/tf_automations.be", "r")
      var src = f.read()
      f.close()
      var reg = compile(src)()
      reg(a)
      self.auto = a
      log(f"TFL: automations started ({size(a.rules)} rules)", 2)
    except .. as e, m
      a.stop()
      self.auto_err = f"{e}: {m}"
      log(f"TFL: automations not started ({self.auto_err})", 1)
    end
    return self.auto_err
  end

  def start_api()
    self.touch()
    if self.web != nil || !tasmota.is_network_up()   return   end
    var tf_http = self.load_module('tf_http')   # compiled here, the first time: no RAM before
    if tf_http == nil    return    end
    try
      self.web = tf_http(self.PORT)
    except .. as e, m
      log(f"TFL: port {self.PORT} unavailable ({e} {m})", 1)
      return
    end
    self.web.set_cors(true)
    self.web.on("/local.js", self, self.send_copy)
    self.web.on("/api/status", self, self.api_status)
    self.web.on("/api/devices", self, self.api_devices)
    self.web.on("/api/cmd", self, self.api_cmd)
    self.web.on("/api/events", self, self.api_events)
    self.web.on("/api/update", self, self.api_update)            # also /api/update_apply, /api/update_abort
    # not "/api/auto": the first prefix that matches wins (tf_http.be dispatch), it would take /api/autoexec
    self.web.on("/api/automations", self, self.api_auto)         # also /api/automations_put, /api/automations_apply, /api/automations_restore
    var tf_rules = self.load_module('tf_rules')
    if tf_rules != nil
      self.rules = tf_rules(self)
      self.rules.register(self.web)
    end
    var zb = self.zb()
    if zb != nil    zb.add_handler(self)    end
    # state changes of the firmware's Tuya driver ({"Tuya":{"Name":...,"Dps":{...}}}) and its
    # connection changes ({"TuyaConnected":{"Name":...}}, TuyaDisconnected); the callback must be
    # a closure, not a method, and the id lets stop_api() remove only ours
    for r: self.TUYA_RULES   self.tuya_rule(r)   end
    log(f"TFL: API server started on port {self.PORT}", 2)
  end

  def stop_api()
    if self.web == nil    return    end
    var zb = self.zb()
    if zb != nil    zb.remove_handler(self)    end
    for r: self.TUYA_RULES   tasmota.remove_rule(r, 'tasmoflow')   end
    for f: self.feeds   f.close()   end
    self.feeds = []
    self.events = []
    self.events_b = 0
    self.web.close()
    self.web = nil
    self.rules = nil
    self.upd = nil
    self.autoapi = nil
    tasmota.gc()                        # frees the compiled tf_http class
    log("TFL: API server stopped", 2)
  end

  # the local copy of the interface, gzipped, next to the .tapp (its address carries the version:
  # a cached copy of another version is never used)
  def send_copy(cnx, uri, verb)
    self.touch()
    var f
    try
      f = open(self.tapp() + ".js", "rb")
    except ..
      cnx.send(404, "text/plain", "no local copy")
      cnx.content_stop()
      return
    end
    cnx.send_header("Content-Encoding", "gzip")
    cnx.send_header("Cache-Control", "max-age=86400")
    cnx.send(200, "application/javascript")
    tf_streamer(cnx, f)
  end

  def api_status(cnx, uri, verb)
    if self.authorized(cnx, uri) == nil   return   end
    var zb = self.zb()
    var zb_started = false
    if zb != nil
      try zb_started = bool(zb.started()) except .. end
    end
    var st = {
      'tasmoflow': self.VERSION,
      'device_name': self.cmdv('DeviceName', 'DeviceName'),
      'firmware': self.cmdv('Status 2', 'StatusFWR'),
      'memory': tasmota.memory(),
      'ufs_size_kb': self.cmdv('UfsSize', 'UfsSize'),
      'ufs_free_kb': self.cmdv('UfsFree', 'UfsFree'),
      'uptime_s': tasmota.millis() / 1000,
      'zigbee': zb_started,
      'zigbee_state': zb_started ? 'running' : (zb != nil ? 'starting' : 'absent'),
      'zigbee_devices': zb_started ? zb.size() : 0,
      'events_seq': self.seq,
      'feeds': size(self.feeds),
      'copy': self.copy_state(),
      'wd': self.wd
    }
    self.send_json(cnx, 200, json.dump(st))
  end

  def api_devices(cnx, uri, verb)
    if self.authorized(cnx, uri) == nil   return   end
    var zb = self.zb()
    var started = false
    if zb != nil
      try started = bool(zb.started()) except .. end
    end
    if !started
      self.send_json(cnx, 200, "[]")
      return
    end
    var devs = tf_devices(zb)           # never name a variable `list`, `map`...: Tasmota compiles in
    cnx.send(200, "application/json")   # strict mode, which refuses to redefine a builtin
    tf_streamer(cnx, devs)              # one device per fast-loop turn, at the client's pace
  end

  # any Tasmota command: POST /api/cmd?t=... with the command as the body (a URL of more than
  # about 130 characters made the gateway restart), or GET /api/cmd?t=...&c=ZbInfo for a short one
  def api_cmd(cnx, uri, verb)
    var q = self.authorized(cnx, uri)
    if q == nil   return   end
    var c = verb == 'POST' ? cnx.body() : q.find('c', '')
    if size(c) == 0
      self.send_json(cnx, 400, '{"error":"cmd"}')
      return
    end
    var r = tasmota.cmd(c, true)
    self.send_json(cnx, 200, r == nil ? '{}' : json.dump(r))
  end

  # update of the .tapp (tf_update.be): compiled at the first request, so it costs no RAM until
  # someone updates, and freed with the server
  def api_update(cnx, uri, verb)
    var q = self.authorized(cnx, uri)
    if q == nil   return   end
    if self.upd == nil
      var cls = self.load_module('tf_update')
      if cls != nil    self.upd = cls(self)    end
    end
    if self.upd == nil
      self.send_json(cnx, 500, '{"error":"module"}')
      return
    end
    self.upd.handle(cnx, uri, verb, q)
  end

  # automations API (tf_auto.be): compiled at the first request, freed with the server
  def api_auto(cnx, uri, verb)
    var q = self.authorized(cnx, uri)
    if q == nil   return   end
    if self.autoapi == nil
      var cls = self.load_module('tf_auto')
      if cls != nil    self.autoapi = cls(self)    end
    end
    if self.autoapi == nil
      self.send_json(cnx, 500, '{"error":"module"}')
      return
    end
    self.autoapi.handle(cnx, uri, verb, q)
  end

  # SSE stream: /api/events?t=...&since=<last seq received>. The browser reconnects an EventSource
  # by itself with the same address, so `since` goes stale; it sends the id of the last event it got
  # in Last-Event-ID, which is used instead (each reconnection replayed the whole history, bug analysis
  # T12). An id beyond the counter comes from before a restart (the counter starts again from 1): ignored
  def api_events(cnx, uri, verb)
    var q = self.authorized(cnx, uri)
    if q == nil   return   end
    var since = int(q.find('since', '0'))
    var last = size(cnx.last_event_id) > 0 ? int(cnx.last_event_id) : 0
    if last > since && last <= self.seq    since = last    end
    cnx.send(200, "text/event-stream", "retry: 3000\n\n")
    for e: self.events
      if e[0] > since   cnx.write(e[1])   end
    end
    self.feeds.push(cnx)
    # Beyond MAX_FEEDS the oldest stream is told to stop, then closed once that is sent: closed
    # alone, its EventSource reconnected 3 s later and evicted the next one, for ever (bug analysis T6)
    while size(self.feeds) > self.MAX_FEEDS
      var old = self.feeds[0]
      self.feeds.remove(0)
      old.write("event: stop\ndata: {}\n\n")
      old.content_stop()
    end
  end

  def push_event(kind, payload)
    self.seq += 1
    var s = format('id: %i\ndata: {"seq":%i,"type":"%s","ts":%i,%s}\n\n',
                   self.seq, self.seq, kind, tasmota.rtc()['utc'], payload)
    self.events.push([self.seq, s])
    self.events_b += size(s)
    while size(self.events) > self.MAX_EVENTS || self.events_b > self.MAX_EVENTS_B
      self.events_b -= size(self.events[0][1])
      self.events.remove(0)
    end
    self.feed(s)
  end

  # writes to every open stream. A client that stopped reading without closing (a laptop gone to
  # sleep, a phone that left Wi-Fi) stays connected for minutes: what it does not take piles up
  # in RAM, so its stream is closed beyond MAX_OUT bytes (every_second() drops it; the browser
  # reconnects and asks for what it missed)
  def feed(s)
    for f: self.feeds
      if f.connected()
        if size(f.buf_out) > self.MAX_OUT    f.close()    else    f.write(s)    end
      end
    end
  end

  #################################################################################
  # Events
  #################################################################################
  # called by zigbee.dispatch() for each decoded message
  def attributes_final(event_type, frame, attr_list, idx)
    if attr_list == nil || self.web == nil   return   end
    var zb = self.zb()
    var d = zb != nil ? zb.find(idx) : nil
    var name = d != nil ? d.name : nil
    self.push_event("zigbee", format('"device":"0x%04X","name":%s,"attrs":%s', idx, json.dump(name), str(attr_list)))
  end

  # a method, so that each closure keeps its own trigger
  def tuya_rule(r)
    tasmota.add_rule(r, / v -> self.tuya_event(v, r), 'tasmoflow')
  end

  # Tuya driver rules: v is {"Name": device, "Dps": {dp: value}} for the trigger `Tuya`, or
  # {"Name": device} for a connection change
  def tuya_event(v, r)
    if self.web == nil || !isinstance(v, map)   return   end      # also TuyaScan's "discovery started" answer
    if r == "TuyaScan"
      # only the id and the product id of each device (the details sheet identifies the product)
      var found = v.find('Devices')
      if !isinstance(found, list)   return   end
      var out = []
      for d: found
        if isinstance(d, map)    out.push({'id': d.find('id'), 'product_key': d.find('product_key')})    end
      end
      self.push_event("tuyascan", '"devices":' + json.dump(out))
      return
    end
    var n = json.dump(v.find('Name'))
    if r != "Tuya"
      self.push_event("tuya", format('"name":%s,"connected":%s', n, str(r == "TuyaConnected")))
      return
    end
    var dps = v.find('Dps')
    if !isinstance(dps, map)   return   end
    self.push_event("tuya", format('"name":%s,"dps":%s', n, json.dump(dps)))
  end

  def every_second()
    if self.web == nil    return    end
    var i = 0
    while i < size(self.feeds)
      if !self.feeds[i].connected()
        self.feeds.remove(i)
      else
        i += 1
      end
    end
    if size(self.feeds) > 0
      self.touch()                      # an open interface keeps the server alive
    elif tasmota.time_reached(self.idle_at)
      self.stop_api()
      return
    end
    self.ping += 1
    if self.ping >= 15                  # SSE comment: keeps connections open
      self.ping = 0
      self.feed(": ping\n\n")
    end
  end
end

return tasmoflow()
