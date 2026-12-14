/* Smart Files peer-to-peer engine (WebRTC data channels).
 * Same code runs in two places:
 *   - SFHost: a hidden WebView inside the iPhone app. Serves the files the user picked to every
 *     receiver that opens the link, and accepts files they send back.
 *   - SFGuest: the receiver's browser (Windows, Mac, Android, iPhone, Linux; nothing to install).
 * Devices find each other through the free public PeerJS service (no account); file bytes go
 * device to device, or through PeerJS's TURN relay when a network blocks direct connections.
 * Two channels per receiver: "down" (phone -> receiver) and "up" (receiver -> phone).
 */
(function (g) {
  'use strict';

  var CH = 64 * 1024;             // bytes per data-channel message
  var HIGH = 4 * 1024 * 1024;     // pause above this much queued data
  var LOW = 512 * 1024;           // resume below this
  var BATCH = 1024 * 1024;        // host: bytes read from the phone's disk at a time

  var PREFIX = 'smartfiles-';      // PeerJS id of the phone: PREFIX + room code
  // Default config includes PeerJS's STUN + TURN servers. window.SF_PEER_OPTS can point at another PeerJS server.
  function peerOpts() { return Object.assign({ debug: 0, pingInterval: 5000 }, (typeof window !== 'undefined' && window.SF_PEER_OPTS) || {}); }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function drain(dc) {
    if (dc.bufferedAmount < HIGH) return Promise.resolve();
    return new Promise(function (resolve) {
      var done = false;
      var h = function () { if (done) return; done = true; dc.removeEventListener('bufferedamountlow', h); clearInterval(t); resolve(); };
      dc.bufferedAmountLowThreshold = LOW;
      dc.addEventListener('bufferedamountlow', h);
      var t = setInterval(function () { if (dc.readyState !== 'open' || dc.bufferedAmount < LOW) h(); }, 500);
    });
  }

  // ================================================================== HOST (iPhone)
  // o: { base, room, provider, on(event, data) }
  // provider: { stat(id, jpeg) -> {size, name}, read(id, off, len, jpeg) -> ArrayBuffer,
  //             openUpload(name, size) -> handle, append(handle, blob), closeUpload(handle) }
  function Host(o) {
    this.o = o;
    this.files = [];             // [{id,name,size,k,kind}]
    this.guests = {};            // id -> guest state
  }

  Host.prototype.emit = function (ev, d) { if (this.o.on) this.o.on(ev, d || {}); };

  Host.prototype.start = async function () {
    this.stopped = false;
    this.open();
  };

  Host.prototype.open = function () {
    var self = this;
    if (this.stopped) return;
    var peer = new window.Peer(PREFIX + this.o.room, peerOpts());
    this.peer = peer;
    var retry = function (ms) {
      if (self.stopped || self.peer !== peer) return;
      self.emit('status', { text: 'Reconnecting to the internet…', live: false });
      setTimeout(function () { if (self.peer !== peer || self.stopped) return; try { peer.destroy(); } catch (e) {} self.open(); }, ms);
    };
    peer.on('open', function () { self.emit('status', { text: 'Link is live', live: true }); });
    peer.on('connection', function (conn) { self.onConn(conn); });
    peer.on('disconnected', function () {
      if (self.stopped || self.peer !== peer) return;
      self.emit('status', { text: 'Reconnecting to the internet…', live: false });
      setTimeout(function () { try { if (!peer.destroyed) peer.reconnect(); } catch (e) { retry(1000); } }, 1000);
    });
    peer.on('error', function (err) {
      var t = err && err.type;
      if (t === 'unavailable-id') retry(4000);           // the previous session is still closing
      else if (t === 'network' || t === 'server-error' || t === 'socket-error' || t === 'socket-closed') retry(3000);
      else if (t !== 'peer-unavailable') self.emit('error', { text: String(t || err) });
    });
  };

  Host.prototype.onConn = function (conn) {
    var self = this, md = conn.metadata || {};
    if (!md.gid || (md.ch !== 'down' && md.ch !== 'up')) { try { conn.close(); } catch (e) {} return; }
    var gs = this.guests[md.gid];
    if (!gs) {
      gs = { id: md.gid, name: String(md.name || 'Browser').slice(0, 40), plat: md.plat || 'other', queue: [], sending: false, cancelled: {}, upload: null };
      this.guests[md.gid] = gs;
      this.emit('guest', { id: gs.id, name: gs.name, plat: gs.plat, state: 'joining' });
    }
    if (md.name) gs.name = String(md.name).slice(0, 40);
    conn.on('open', function () {
      if (self.guests[gs.id] !== gs) { self.guests[gs.id] = gs; }
      if (md.ch === 'down') {
        if (gs.downConn && gs.downConn !== conn) { try { gs.downConn.close(); } catch (e) {} }
        gs.downConn = conn; gs.down = conn.dataChannel;
        clearTimeout(gs.dropTimer);
        self.setupDown(gs);
      } else {
        if (gs.upConn && gs.upConn !== conn) { try { gs.upConn.close(); } catch (e) {} }
        gs.upConn = conn; gs.up = conn.dataChannel;
        self.setupUp(gs);
      }
    });
    conn.on('close', function () {
      if (md.ch !== 'down' || gs.downConn !== conn || self.guests[gs.id] !== gs) return;
      self.emit('guest', { id: gs.id, name: gs.name, state: 'reconnecting' });
      // Forget a receiver that doesn't come back within a minute.
      gs.dropTimer = setTimeout(function () { if (gs.downConn === conn) self.drop(gs.id); }, 60000);
    });
    conn.on('error', function () {});
  };

  Host.prototype.setFiles = function (files) {
    this.files = files;
    for (var id in this.guests) {
      var gs = this.guests[id];
      // A file added again after a cancel is sendable again.
      files.forEach(function (f) { delete gs.cancelled[f.k]; });
      if (gs.down && gs.down.readyState === 'open') gs.down.send(JSON.stringify({ t: 'files', files: files }));
    }
  };

  // Removes files from the link; receivers drop them and anything in progress stops.
  Host.prototype.cancel = function (keys) {
    var set = {}; keys.forEach(function (k) { set[k] = 1; });
    this.files = this.files.filter(function (f) { return !set[f.k]; });
    for (var id in this.guests) {
      var gs = this.guests[id];
      keys.forEach(function (k) { gs.cancelled[k] = 1; });
      if (gs.down && gs.down.readyState === 'open') gs.down.send(JSON.stringify({ t: 'cancel', keys: keys }));
    }
  };

  Host.prototype.kick = function (gid) {
    var gs = this.guests[gid]; if (!gs) return;
    try { gs.down && gs.down.send(JSON.stringify({ t: 'bye' })); } catch (e) {}
    this.drop(gid);
  };

  Host.prototype.drop = function (gid) {
    var gs = this.guests[gid]; if (!gs) return;
    clearTimeout(gs.dropTimer);
    try { gs.downConn && gs.downConn.close(); } catch (e) {}
    try { gs.upConn && gs.upConn.close(); } catch (e) {}
    delete this.guests[gid];
    this.emit('guest', { id: gid, name: gs.name, state: 'left' });
  };

  Host.prototype.stop = function () {
    this.stopped = true;
    for (var id in this.guests) { var gs = this.guests[id]; try { gs.downConn && gs.downConn.close(); gs.upConn && gs.upConn.close(); } catch (e) {} }
    this.guests = {};
    try { if (this.peer) this.peer.destroy(); } catch (e) {}
  };

  Host.prototype.setupDown = function (gs) {
    var self = this, dc = gs.down;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW;
    gs.sending = false; gs.queue = [];
    self.emit('guest', { id: gs.id, name: gs.name, plat: gs.plat, state: 'connected' });
    dc.send(JSON.stringify({ t: 'hello', phone: self.o.phone || 'iPhone', files: self.files }));
    dc.onmessage = function (e) {
      if (typeof e.data !== 'string') return;
      var m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.t === 'get') { gs.queue.push(m); self.pump(gs); }
      else if (m.t === 'got') { self.emit('delivered', { guest: gs.id, name: gs.name, k: m.k }); }
      else if (m.t === 'name') { gs.name = (m.name || gs.name).slice(0, 40); self.emit('guest', { id: gs.id, name: gs.name, plat: gs.plat, state: 'connected' }); }
    };
  };

  Host.prototype.fileByID = function (id) {
    for (var i = 0; i < this.files.length; i++) if (this.files[i].id === id) return this.files[i];
    return null;
  };

  Host.prototype.pump = async function (gs) {
    if (gs.sending) return;
    gs.sending = true;
    try {
      while (gs.queue.length && this.guests[gs.id] === gs) {
        var req = gs.queue.shift();
        var f = this.fileByID(req.id);
        if (!f || gs.cancelled[f.k]) { gs.down.send(JSON.stringify({ t: 'missing', id: req.id })); continue; }
        await this.sendFile(gs, f, req.start || 0, !!req.jpeg);
      }
    } catch (e) {
      this.emit('error', { text: String(e) });
    }
    gs.sending = false;
  };

  Host.prototype.sendFile = async function (gs, f, start, jpeg) {
    var p = this.o.provider, dc = gs.down;
    var st = await p.stat(f.id, jpeg);
    gs.cancelled[f.k] = 0;
    dc.send(JSON.stringify({ t: 'begin', id: f.id, k: f.k, name: st.name, size: st.size, start: start }));
    var off = start, lastTick = 0;
    while (off < st.size) {
      if (gs.cancelled[f.k] === 1 || this.guests[gs.id] !== gs) {
        if (dc.readyState === 'open') dc.send(JSON.stringify({ t: 'abort', id: f.id, k: f.k }));
        this.emit('progress', { guest: gs.id, name: gs.name, k: f.k, file: f.name, done: off, total: st.size, cancelled: true });
        return;
      }
      var len = Math.min(BATCH, st.size - off);
      var buf = await p.read(f.id, off, len, jpeg);
      for (var q = 0; q < buf.byteLength; q += CH) {
        await drain(dc);
        if (dc.readyState !== 'open') throw new Error('Connection lost');
        dc.send(buf.slice(q, Math.min(q + CH, buf.byteLength)));
      }
      off += buf.byteLength;
      if (!buf.byteLength) throw new Error('Read failed');
      var now = Date.now();
      if (now - lastTick > 300) {
        lastTick = now;
        this.emit('progress', { guest: gs.id, name: gs.name, k: f.k, file: f.name, done: off, total: st.size });
      }
    }
    dc.send(JSON.stringify({ t: 'end', id: f.id, k: f.k }));
    this.emit('progress', { guest: gs.id, name: gs.name, k: f.k, file: f.name, done: st.size, total: st.size, finished: true });
  };

  // Files the receiver sends to the phone.
  Host.prototype.setupUp = function (gs) {
    var self = this, dc = gs.up, p = this.o.provider;
    dc.binaryType = 'arraybuffer';
    dc.onmessage = async function (e) {
      var u = gs.upload;
      if (typeof e.data !== 'string') {
        if (!u || u.cancelled) return;
        u.buf.push(e.data); u.bytes += e.data.byteLength; u.got += e.data.byteLength;
        if (u.bytes >= BATCH) flush(false);
        var now = Date.now();
        if (now - u.tick > 300) { u.tick = now; self.emit('incoming', { guest: gs.id, name: gs.name, uid: u.uid, file: u.name, done: u.got, total: u.size }); }
        return;
      }
      var m; try { m = JSON.parse(e.data); } catch (x) { return; }
      try {
        if (m.t === 'put') {
          var handle = await p.openUpload(m.name, m.size);
          gs.upload = { uid: m.uid, handle: handle, name: m.name, size: m.size, got: 0, buf: [], bytes: 0, tick: 0, chain: Promise.resolve(), cancelled: false };
          dc.send(JSON.stringify({ t: 'ready', uid: m.uid }));
        } else if (m.t === 'putend' && u && u.uid === m.uid) {
          flush(true);
          await u.chain;
          await p.closeUpload(u.handle);
          gs.upload = null;
          self.emit('incoming', { guest: gs.id, name: gs.name, uid: u.uid, file: u.name, done: u.size, total: u.size, finished: true });
          dc.send(JSON.stringify({ t: 'stored', uid: m.uid }));
        } else if (m.t === 'putcancel' && u && u.uid === m.uid) {
          u.cancelled = true; gs.upload = null;
          try { await p.abortUpload(u.handle); } catch (x) {}
          self.emit('incoming', { guest: gs.id, name: gs.name, uid: u.uid, file: u.name, done: u.got, total: u.size, cancelled: true });
        }
      } catch (err) { self.emit('error', { text: String(err) }); }
      function flush(force) {
        var cur = gs.upload; if (!cur || cur.bytes === 0 || (!force && cur.bytes < BATCH)) return;
        var blob = new Blob(cur.buf); cur.buf = []; cur.bytes = 0;
        var h = cur.handle;
        cur.chain = cur.chain.then(function () { return p.append(h, blob); });
      }
    };
  };

  // Phone cancels a file a receiver is sending.
  Host.prototype.cancelIncoming = function (gid, uid) {
    var gs = this.guests[gid]; if (!gs) return;
    if (gs.up && gs.up.readyState === 'open') gs.up.send(JSON.stringify({ t: 'reject', uid: uid }));
    if (gs.upload && gs.upload.uid === uid) {
      var u = gs.upload; u.cancelled = true; gs.upload = null;
      try { this.o.provider.abortUpload(u.handle); } catch (e) {}
    }
  };

  // ================================================================== GUEST (receiver's browser)
  // o: { base, room, id, name, plat, on(event, data), sink(meta) -> {write(ab), close(), abort()} }
  function Guest(o) {
    this.o = o;
    this.peer = null; this.down = null; this.up = null;
    this.cur = null;
    this.waiters = {};
  }
  Guest.prototype.emit = function (ev, d) { if (this.o.on) this.o.on(ev, d || {}); };

  Guest.prototype.start = async function () {
    this.openPeer();
  };

  Guest.prototype.openPeer = function () {
    var self = this;
    var peer = new window.Peer(peerOpts());
    this.peer = peer;
    peer.on('open', function () { self.connectHost(); });
    peer.on('disconnected', function () {
      if (self.peer !== peer) return;
      self.emit('state', { state: 'offline' });
      setTimeout(function () { try { if (!peer.destroyed) peer.reconnect(); } catch (e) {} }, 1500);
    });
    peer.on('error', function (err) {
      var t = err && err.type;
      if (t === 'peer-unavailable') { self.emit('state', { state: 'phone-away' }); self.retry(4000); }
      else if (t === 'network' || t === 'server-error' || t === 'socket-error' || t === 'socket-closed') {
        self.emit('state', { state: 'offline' });
        setTimeout(function () { if (self.peer === peer) { try { peer.destroy(); } catch (e) {} self.openPeer(); } }, 3000);
      }
    });
  };

  Guest.prototype.retry = function (ms) {
    var self = this;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(function () { self.connectHost(); }, ms);
  };

  Guest.prototype.connectHost = function () {
    var self = this, peer = this.peer;
    if (!peer || peer.destroyed) return;
    if (peer.disconnected) { this.retry(2000); return; }
    var md = { gid: this.o.id, name: this.o.name, plat: this.o.plat };
    var opts = function (ch) { return { label: ch, serialization: 'raw', reliable: true, metadata: Object.assign({ ch: ch }, md) }; };
    try { if (this.downConn) this.downConn.close(); if (this.upConn) this.upConn.close(); } catch (e) {}
    var down = peer.connect(PREFIX + this.o.room, opts('down'));
    var up = peer.connect(PREFIX + this.o.room, opts('up'));
    this.downConn = down; this.upConn = up;
    this.emit('state', { state: 'connecting' });
    var opened = false;
    down.on('open', function () { opened = true; self.setupDown(down.dataChannel); });
    up.on('open', function () { self.setupUp(up.dataChannel); });
    down.on('close', function () {
      if (self.downConn !== down) return;
      self.failCurrent();
      self.emit('state', { state: 'connecting' });
      self.retry(2000);
    });
    down.on('error', function () {});
    up.on('error', function () {});
    // No answer in 25 s (blocked network): try again.
    setTimeout(function () { if (!opened && self.downConn === down) { self.emit('state', { state: 'failed' }); self.retry(1000); } }, 25000);
  };

  Guest.prototype.stop = function () {
    clearTimeout(this.retryTimer);
    try { if (this.peer) this.peer.destroy(); } catch (e) {}
  };

  Guest.prototype.setupDown = function (dc) {
    var self = this;
    this.down = dc;
    dc.binaryType = 'arraybuffer';
    self.emit('state', { state: 'connected' });
    dc.onmessage = function (e) {
      if (typeof e.data !== 'string') { self.onChunk(e.data); return; }
      var m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.t === 'hello') { self.emit('hello', m); }
      else if (m.t === 'files') { self.emit('files', m); }
      else if (m.t === 'cancel') { self.emit('cancel', m); if (self.cur && m.keys.indexOf(self.cur.k) >= 0) self.abortCurrent(); }
      else if (m.t === 'begin') { self.onBegin(m); }
      else if (m.t === 'end') { self.onEnd(m); }
      else if (m.t === 'abort') { self.abortCurrent(); self.fire('end', false); }
      else if (m.t === 'missing') { self.emit('missing', { id: m.id }); self.abortCurrent(); self.fire('end', false); }
      else if (m.t === 'bye') { self.emit('state', { state: 'removed' }); }
    };
  };

  Guest.prototype.setupUp = function (dc) {
    var self = this;
    this.up = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW;
    dc.onmessage = function (e) {
      var m; try { m = JSON.parse(e.data); } catch (x) { return; }
      if (m.t === 'ready') self.fire('ready:' + m.uid, true);
      else if (m.t === 'stored') self.fire('stored:' + m.uid, true);
      else if (m.t === 'reject') { self.emit('rejected', m); self.fire('ready:' + m.uid, false); self.fire('stored:' + m.uid, false); }
    };
  };

  Guest.prototype.wait = function (name, ms) {
    var self = this;
    return new Promise(function (resolve) {
      self.waiters[name] = resolve;
      if (ms) setTimeout(function () { if (self.waiters[name] === resolve) { delete self.waiters[name]; resolve(false); } }, ms);
    });
  };
  Guest.prototype.fire = function (name, v) { var w = this.waiters[name]; if (w) { delete this.waiters[name]; w(v); } };

  // Download one file; resolves true when saved, false if cancelled or the connection dropped.
  Guest.prototype.fetchFile = async function (f, jpeg) {
    if (!this.down || this.down.readyState !== 'open') return false;
    var done = this.wait('end');
    this.pendingMeta = f;
    this.down.send(JSON.stringify({ t: 'get', id: f.id, start: 0, jpeg: !!jpeg }));
    return done;
  };

  Guest.prototype.onBegin = async function (m) {
    var f = this.pendingMeta || {};
    this.cur = { id: m.id, k: m.k, name: m.name, size: m.size, got: 0, chain: Promise.resolve(), sink: null, tick: 0 };
    try { this.cur.sink = await this.o.sink({ id: m.id, k: m.k, name: m.name, size: m.size, kind: f.kind }); }
    catch (e) { this.cur.sink = null; this.emit('error', { text: 'Couldn’t save ' + m.name + ': ' + e }); }
    if (this.cur && this.cur.early) {
      var early = this.cur.early; this.cur.early = null;
      for (var i = 0; i < early.length; i++) this.onChunk(early[i]);
    }
  };

  Guest.prototype.onChunk = function (buf) {
    var c = this.cur; if (!c) return;
    if (!c.sink) { (c.early = c.early || []).push(buf); return; }
    c.got += buf.byteLength;
    var sink = c.sink;
    c.chain = c.chain.then(function () { return sink.write(buf); });
    var now = Date.now();
    if (now - c.tick > 250) { c.tick = now; this.emit('progress', { k: c.k, done: c.got, total: c.size }); }
  };

  Guest.prototype.onEnd = async function (m) {
    var c = this.cur; if (!c) { this.fire('end', false); return; }
    // Wait until the begin handler has attached the sink and all chunks are written.
    for (var i = 0; i < 100 && !c.sink; i++) await sleep(50);
    await c.chain;
    try { if (c.sink) await c.sink.close(); } catch (e) {}
    this.cur = null;
    this.emit('progress', { k: c.k, done: c.size, total: c.size, finished: true });
    if (this.down && this.down.readyState === 'open') this.down.send(JSON.stringify({ t: 'got', k: c.k }));
    this.fire('end', true);
  };

  Guest.prototype.abortCurrent = function () {
    var c = this.cur; if (!c) return;
    this.cur = null;
    try { if (c.sink && c.sink.abort) c.sink.abort(); } catch (e) {}
    this.fire('end', false);
  };
  Guest.prototype.failCurrent = function () { if (this.cur) this.abortCurrent(); };

  // Send a file to the phone. onprog(bytes). Resolves 'ok' | 'cancelled' | 'failed'.
  Guest.prototype.send = async function (file, uid, onprog, isCancelled) {
    var dc = this.up;
    if (!dc || dc.readyState !== 'open') return 'failed';
    var ready = this.wait('ready:' + uid, 15000);
    dc.send(JSON.stringify({ t: 'put', uid: uid, name: file.name, size: file.size }));
    if (!(await ready)) return 'failed';
    var off = 0;
    while (off < file.size) {
      if (isCancelled()) { dc.send(JSON.stringify({ t: 'putcancel', uid: uid })); return 'cancelled'; }
      var chunk = await file.slice(off, off + CH).arrayBuffer();
      await drain(dc);
      if (dc.readyState !== 'open') return 'failed';
      dc.send(chunk);
      off += chunk.byteLength;
      onprog(off);
    }
    var stored = this.wait('stored:' + uid, 120000);
    dc.send(JSON.stringify({ t: 'putend', uid: uid }));
    return (await stored) ? 'ok' : 'failed';
  };

  g.SFHost = Host;
  g.SFGuest = Guest;
})(typeof window !== 'undefined' ? window : this);
