/*
 * 근처 찾기 — 웹 시뮬레이터 전용.
 *
 * 브라우저는 블루투스·같은 와이파이 기기 찾기를 못 하므로, 같은 공인 IP(= 대개 같은 공유기)의 시뮬레이터끼리
 * 처음 한 번만 공개 MQTT 중계로 연결 정보(WebRTC SDP, 암호화)를 주고받고, 그 뒤로는 폰끼리 직접(WebRTC) 오간다.
 * 이어진 상대는 smol 코어에 '근거리 무선(ESP-NOW) 이웃'으로 보인다. 실제 smol 기기는 ESP-NOW 로 이 과정 없이 찾는다.
 *
 *   smolNear.start(onState) / stop() / send(mac6, data) / state
 */
(function () {
  var BROKERS = ['wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt'];
  var ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
  var enc = new TextEncoder(), dec = new TextDecoder();
  var me = hex(crypto.getRandomValues(new Uint8Array(8)));
  var ws = null, topic = '', key = null, on = false, bi = 0, hello = null, ping = null, cb = function () {};
  var peers = {};                    /* id → {pc, dc, mac, open} */
  var BC = '255,255,255,255,255,255';

  function hex(b) { return Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }
  function macOf(id) { var m = []; for (var i = 0; i < 6; i++) m.push(parseInt(id.substr(i * 2, 2), 16)); return m; }
  function count() { var n = 0; for (var k in peers) if (peers[k].open) n++; return n; }
  function report(s) { api.state = s; cb(s, count()); }

  /* 공인 IP: STUN 응답(srflx 후보)에서 */
  function publicIp() {
    return new Promise(function (ok, no) {
      var pc = new RTCPeerConnection({ iceServers: ICE }), done = false, v6 = '';
      pc.createDataChannel('x');
      pc.onicecandidate = function (e) {
        if (done || !e.candidate) return;
        var c = e.candidate.candidate;
        var m = / (\d+\.\d+\.\d+\.\d+) \d+ typ srflx/.exec(c);
        if (m) { done = true; pc.close(); ok(m[1]); return; }
        var m6 = / ([0-9a-f]*:[0-9a-f:]+) \d+ typ srflx/i.exec(c);          // IPv6 만 있는 망: 앞 64비트(같은 공유기)로
        if (m6 && !v6) v6 = m6[1].toLowerCase().split(':').slice(0, 4).join(':');
      };
      pc.createOffer().then(function (o) { return pc.setLocalDescription(o); });
      setTimeout(function () { if (!done) { done = true; pc.close(); if (v6) ok('v6|' + v6); else no(new Error('stun')); } }, 6000);
    });
  }
  function sha(s) { return crypto.subtle.digest('SHA-256', enc.encode(s)).then(function (h) { return new Uint8Array(h); }); }

  /* ---- 아주 작은 MQTT 3.1.1 (QoS 0) ---- */
  function vlen(n) { var o = []; do { var b = n & 127; n >>= 7; if (n) b |= 128; o.push(b); } while (n); return o; }
  function mstr(s) { var b = enc.encode(s); return [b.length >> 8, b.length & 255].concat(Array.from(b)); }
  function pkt(type, body) { return new Uint8Array([type].concat(vlen(body.length), body)); }
  function mqConnect(url) {
    return new Promise(function (ok, no) {
      var w = new WebSocket(url, 'mqtt'), buf = new Uint8Array(0);
      w.binaryType = 'arraybuffer';
      var t = setTimeout(function () { w.close(); no(new Error('timeout')); }, 8000);
      w.onopen = function () {
        w.send(pkt(0x10, mstr('MQTT').concat([4, 2, 0, 60], mstr('smolsim-' + me))));
      };
      w.onmessage = function (e) {
        var a = new Uint8Array(e.data), c = new Uint8Array(buf.length + a.length); c.set(buf); c.set(a, buf.length); buf = c;
        for (;;) {
          if (buf.length < 2) return;
          var len = 0, mul = 1, i = 1, b;
          do { if (i >= buf.length) return; b = buf[i++]; len += (b & 127) * mul; mul *= 128; } while (b & 128);
          if (buf.length < i + len) return;
          var type = buf[0] >> 4, body = buf.subarray(i, i + len);
          buf = buf.slice(i + len);
          if (type === 2) { clearTimeout(t); ok(w); }
          else if (type === 3) { var tl = (body[0] << 8) | body[1]; onMsg(body.subarray(2 + tl)); }
        }
      };
      w.onerror = function () { clearTimeout(t); no(new Error('ws')); };
      w.onclose = function () { if (ws === w) { ws = null; if (on) { report('다시 잇는 중'); setTimeout(connect, 3000); } } };
    });
  }
  function publish(obj) {
    if (!ws || ws.readyState !== 1) return;
    var iv = crypto.getRandomValues(new Uint8Array(12));
    crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, enc.encode(JSON.stringify(obj))).then(function (ct) {
      var p = new Uint8Array(12 + ct.byteLength); p.set(iv); p.set(new Uint8Array(ct), 12);
      if (ws) ws.send(pkt(0x30, mstr(topic).concat(Array.from(p))));
    });
  }
  function onMsg(p) {
    if (p.length < 13) return;
    crypto.subtle.decrypt({ name: 'AES-GCM', iv: p.subarray(0, 12) }, key, p.subarray(12)).then(function (pt) {
      var m = JSON.parse(dec.decode(pt));
      if (m.from === me || (m.to && m.to !== me)) return;
      if (m.t === 'hi' && !peers[m.from] && me < m.from) offer(m.from);         /* id 가 작은 쪽이 먼저 건다 */
      else if (m.t === 'offer') answer(m.from, m.sdp);
      else if (m.t === 'answer' && peers[m.from]) peers[m.from].pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
    }).catch(function () {});
  }

  /* ---- WebRTC ---- */
  function gathered(pc) {
    return new Promise(function (ok) {
      if (pc.iceGatheringState === 'complete') return ok();
      pc.addEventListener('icegatheringstatechange', function () { if (pc.iceGatheringState === 'complete') ok(); });
      setTimeout(ok, 3000);
    });
  }
  function peer(id) {
    var pc = new RTCPeerConnection({ iceServers: ICE }), p = { pc: pc, dc: null, mac: macOf(id), open: false };
    peers[id] = p;
    pc.onconnectionstatechange = function () { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') drop(id); };
    setTimeout(function () { if (peers[id] === p && !p.open) drop(id); }, 20000);
    return p;
  }
  function wire(id, p, dc) {
    p.dc = dc; dc.binaryType = 'arraybuffer';
    dc.onopen = function () { p.open = true; report('이어짐'); };
    dc.onclose = function () { drop(id); };
    dc.onmessage = function (e) {
      var d = new Uint8Array(e.data);
      if (!window.Module || !Module._web_radio_push || d.length > 1500) return;
      var b = Module._web_radio_buf();
      Module.HEAPU8.set(p.mac, b); Module.HEAPU8.set(d, b + 6);
      Module._web_radio_push(d.length);
    };
  }
  function drop(id) {
    var p = peers[id]; if (!p) return;
    delete peers[id];
    try { p.pc.close(); } catch (e) {}
    if (on) report(count() ? '이어짐' : '찾는 중');
  }
  function offer(id) {
    var p = peer(id);
    wire(id, p, p.pc.createDataChannel('smol', { ordered: true, maxRetransmits: 0 })   /* 순서는 지킨다(악수 직후 메시지가 먼저 도착해 버려지지 않게) */);
    p.pc.createOffer().then(function (o) { return p.pc.setLocalDescription(o); }).then(function () { return gathered(p.pc); })
      .then(function () { publish({ t: 'offer', from: me, to: id, sdp: p.pc.localDescription.sdp }); });
  }
  function answer(id, sdp) {
    if (peers[id]) drop(id);
    var p = peer(id);
    p.pc.ondatachannel = function (e) { wire(id, p, e.channel); };
    p.pc.setRemoteDescription({ type: 'offer', sdp: sdp }).then(function () { return p.pc.createAnswer(); })
      .then(function (a) { return p.pc.setLocalDescription(a); }).then(function () { return gathered(p.pc); })
      .then(function () { publish({ t: 'answer', from: me, to: id, sdp: p.pc.localDescription.sdp }); });
  }

  function connect() {
    if (!on || ws) return;
    mqConnect(BROKERS[bi % BROKERS.length]).then(function (w) {
      ws = w;
      w.send(pkt(0x82, [0, 1].concat(mstr(topic), [0])));
      report(count() ? '이어짐' : '찾는 중');
      publish({ t: 'hi', from: me });
    }).catch(function () { bi++; if (on) { report('중계에 못 붙음 · 다시 시도'); setTimeout(connect, 3000); } });
  }

  var api = {
    state: '꺼짐',
    start: function (onState, room) {
      if (onState) cb = onState;
      if (on) return;
      room = (room || '').trim().toLowerCase();
      on = true; report(room ? '찾는 중' : '내 위치 확인 중');
      (room ? Promise.resolve('room|' + room) : publicIp()).then(function (ip) {
        return Promise.all([sha('smolsim-topic|' + ip), sha('smolsim-key|' + ip)]);
      }).then(function (h) {
        topic = 'smolsim/v1/' + hex(h[0].subarray(0, 12));
        return crypto.subtle.importKey('raw', h[1], 'AES-GCM', false, ['encrypt', 'decrypt']);
      }).then(function (k) {
        key = k; connect();
        hello = setInterval(function () { if (!document.hidden) publish({ t: 'hi', from: me }); }, 5000);
        ping = setInterval(function () { if (ws && ws.readyState === 1) ws.send(new Uint8Array([0xC0, 0])); }, 30000);
      }).catch(function () { on = false; report('못 찾음(인터넷 확인)'); });
    },
    stop: function () {
      on = false; clearInterval(hello); clearInterval(ping);
      for (var id in peers) drop(id);
      if (ws) { var w = ws; ws = null; w.close(); }
      report('꺼짐');
    },
    send: function (mac, data) {
      var bc = Array.from(mac).join(',') === BC;
      for (var id in peers) {
        var p = peers[id];
        if (!p.open || (!bc && p.mac.join(',') !== Array.from(mac).join(','))) continue;
        try { p.dc.send(data); } catch (e) {}
      }
    }
  };
  window.smolNear = api;
})();
