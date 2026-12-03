/*!
 * headtrack.js — AirPods head tracking for web pages, via the HeadBridge helper app.
 * https://github.com/markplaga/HeadBridge  ·  MIT License
 *
 * Usage:
 *   <script src="headtrack.js"></script>
 *   const head = HeadTrack.connect();
 *   head.on('pose', p => console.log(p.yaw, p.pitch, p.roll));
 *   head.on('nod', () => nextSlide());
 *
 * Angles are in degrees, relative to the last recenter():
 *   yaw   + = turned right     pitch + = looking up     roll + = tilted right
 */
(function (global) {
  'use strict';

  const DEFAULTS = {
    url: 'ws://localhost:8765',
    smoothing: 0.35,        // 0..1 — lower is smoother but laggier, 1 = raw
    autoRecenter: true,     // recenter on the first sample after connecting
    reconnectMs: 1500,
    invertYaw: false,
    invertPitch: false,
    invertRoll: false,
    gestures: {
      turnDeg: 25,          // turnleft / turnright
      tiltDeg: 20,          // tiltleft / tiltright
      nodDeg: 12,           // how far down a nod must dip
      nodMs: 900,
      shakeDeg: 12,         // how far each side a shake must swing
      shakeMs: 1200,
    },
  };

  function wrap180(a) {
    a = ((a + 180) % 360 + 360) % 360 - 180;
    return a === -180 ? 180 : a;
  }

  class HeadTracker {
    constructor(options) {
      this.opts = Object.assign({}, DEFAULTS, options || {});
      this.opts.gestures = Object.assign({}, DEFAULTS.gestures, (options || {}).gestures || {});
      this.listeners = {};
      this.ws = null;
      this.closed = false;
      this.center = null;        // { yaw, pitch, roll } in output convention
      this.needsCenter = this.opts.autoRecenter;
      this.smoothed = null;
      this.latest = null;
      this.status = { bridge: 'connecting', headphones: false, auth: 'unknown', available: null, source: 'airpods' };
      this._g = { turn: 0, tilt: 0, nodDownAt: 0, shake: [] };
      this._sim = null;
      this._open();
    }

    // ---------- events ----------
    on(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); return this; }
    off(name, fn) {
      const list = this.listeners[name]; if (!list) return this;
      this.listeners[name] = fn ? list.filter(f => f !== fn) : []; return this;
    }
    _emit(name, data) {
      (this.listeners[name] || []).forEach(fn => { try { fn(data); } catch (e) { console.error(e); } });
    }

    // ---------- connection ----------
    _open() {
      if (this.closed) return;
      let ws;
      try { ws = new WebSocket(this.opts.url); }
      catch (e) { this._setStatus({ bridge: 'closed' }); return this._retry(); }
      this.ws = ws;
      this._setStatus({ bridge: 'connecting' });
      ws.onopen = () => {
        this._setStatus({ bridge: 'open' });
        this.needsCenter = this.opts.autoRecenter || !this.center;
        try { ws.send(JSON.stringify({ type: 'hello' })); } catch (e) {}
      };
      ws.onmessage = (ev) => {
        let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.type === 'status') {
          this._setStatus({ headphones: !!msg.headphones, auth: msg.auth, available: msg.available, error: msg.error || null });
        } else if (msg.type === 'pose' && !this._sim) {
          if (!this.status.headphones) this._setStatus({ headphones: true });
          this._ingest(msg.yaw, msg.pitch, msg.roll, msg, 'airpods');
        }
      };
      ws.onclose = () => {
        this.ws = null;
        this._setStatus({ bridge: 'closed', headphones: false });
        this._retry();
      };
      ws.onerror = () => { /* onclose follows */ };
    }
    _retry() {
      if (this.closed) return;
      clearTimeout(this._retryTimer);
      this._retryTimer = setTimeout(() => this._open(), this.opts.reconnectMs);
    }
    _setStatus(patch) {
      const before = JSON.stringify(this.status);
      Object.assign(this.status, patch);
      if (JSON.stringify(this.status) !== before) this._emit('status', Object.assign({}, this.status));
    }
    close() {
      this.closed = true;
      clearTimeout(this._retryTimer);
      this.simulate(false);
      if (this.ws) this.ws.close();
    }

    // ---------- pose processing ----------
    // Raw CoreMotion angles: yaw is + to the left, so it is flipped here.
    _ingest(cmYaw, cmPitch, cmRoll, raw, source) {
      const o = this.opts;
      let yaw = source === 'airpods' ? -cmYaw : cmYaw;
      let pitch = cmPitch, roll = cmRoll;
      if (o.invertYaw) yaw = -yaw;
      if (o.invertPitch) pitch = -pitch;
      if (o.invertRoll) roll = -roll;
      const abs = { yaw, pitch, roll };

      if (this.needsCenter || !this.center) { this.center = abs; this.needsCenter = false; this.smoothed = null; }
      const rel = {
        yaw: wrap180(abs.yaw - this.center.yaw),
        pitch: abs.pitch - this.center.pitch,
        roll: wrap180(abs.roll - this.center.roll),
      };

      const a = Math.min(1, Math.max(0.01, o.smoothing));
      if (!this.smoothed) this.smoothed = Object.assign({}, rel);
      else {
        this.smoothed.yaw += a * wrap180(rel.yaw - this.smoothed.yaw);
        this.smoothed.pitch += a * (rel.pitch - this.smoothed.pitch);
        this.smoothed.roll += a * wrap180(rel.roll - this.smoothed.roll);
      }

      const now = performance.now();
      this.latest = {
        yaw: this.smoothed.yaw, pitch: this.smoothed.pitch, roll: this.smoothed.roll,
        rawYaw: rel.yaw, rawPitch: rel.pitch, rawRoll: rel.roll,
        quaternion: raw && raw.q ? raw.q : null,
        rotationRate: raw && raw.rate ? raw.rate : null,
        acceleration: raw && raw.accel ? raw.accel : null,
        source, time: now,
      };
      this._emit('pose', this.latest);
      this._gestures(rel, now);
    }

    recenter() {
      this.needsCenter = true;
      this._g = { turn: 0, tilt: 0, nodDownAt: 0, shake: [] };
      this._emit('recenter', {});
    }

    // ---------- gestures ----------
    _gestures(p, now) {
      const g = this.opts.gestures, s = this._g;

      // Turns: fire once past the threshold, re-arm near center.
      if (s.turn === 0 && Math.abs(p.yaw) > g.turnDeg) {
        s.turn = Math.sign(p.yaw);
        this._emit(s.turn > 0 ? 'turnright' : 'turnleft', { yaw: p.yaw });
      } else if (s.turn !== 0 && Math.abs(p.yaw) < g.turnDeg * 0.4) s.turn = 0;

      // Tilts.
      if (s.tilt === 0 && Math.abs(p.roll) > g.tiltDeg) {
        s.tilt = Math.sign(p.roll);
        this._emit(s.tilt > 0 ? 'tiltright' : 'tiltleft', { roll: p.roll });
      } else if (s.tilt !== 0 && Math.abs(p.roll) < g.tiltDeg * 0.4) s.tilt = 0;

      // Nod: dip down, then come back up, quickly.
      if (p.pitch < -g.nodDeg && !s.nodDownAt) s.nodDownAt = now;
      if (s.nodDownAt) {
        if (now - s.nodDownAt > g.nodMs) { if (p.pitch > -g.nodDeg / 3) s.nodDownAt = 0; }
        else if (p.pitch > -g.nodDeg / 3) { s.nodDownAt = 0; this._emit('nod', {}); }
      }

      // Shake: alternate left/right swings within the time window.
      const side = p.yaw > g.shakeDeg ? 1 : p.yaw < -g.shakeDeg ? -1 : 0;
      if (side !== 0) {
        const last = s.shake[s.shake.length - 1];
        if (!last || last.side !== side) s.shake.push({ side, t: now });
      }
      s.shake = s.shake.filter(e => now - e.t < g.shakeMs);
      if (s.shake.length >= 3) { s.shake = []; s.turn = Math.sign(p.yaw); this._emit('shake', {}); }
    }

    // ---------- mouse simulation (for testing without AirPods) ----------
    simulate(on, target) {
      if (!on) {
        if (this._sim) {
          this._sim.target.removeEventListener('pointermove', this._sim.fn);
          this._sim = null;
          this.needsCenter = true;
        }
        this._setStatus({ source: 'airpods' });
        return;
      }
      if (this._sim) return;
      const el = target || window;
      const fn = (e) => {
        const w = el === window ? window.innerWidth : el.clientWidth;
        const h = el === window ? window.innerHeight : el.clientHeight;
        const r = el === window ? { left: 0, top: 0 } : el.getBoundingClientRect();
        const nx = ((e.clientX - r.left) / w) * 2 - 1;
        const ny = ((e.clientY - r.top) / h) * 2 - 1;
        // Hold Shift to tilt (roll) instead of turn.
        const yaw = e.shiftKey ? (this.latest ? this.latest.rawYaw : 0) : nx * 45;
        const roll = e.shiftKey ? nx * 35 : (this.latest ? this.latest.rawRoll : 0);
        this._ingest(yaw, -ny * 30, roll, null, 'mouse');
      };
      this._sim = { target: el, fn };
      el.addEventListener('pointermove', fn);
      this.center = { yaw: 0, pitch: 0, roll: 0 };
      this.needsCenter = false;
      this._setStatus({ source: 'mouse' });
    }
  }

  const HeadTrack = {
    connect(options) { return new HeadTracker(options); },
    HeadTracker,
    version: '0.1.0',
  };

  global.HeadTrack = HeadTrack;
  if (typeof module !== 'undefined' && module.exports) module.exports = HeadTrack;
})(typeof window !== 'undefined' ? window : globalThis);
