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
      this.status = { bridge: 'connecting', headphones: false, auth: 'unknown', available: null, source: 'airpods', hand: 'off', handVisible: false };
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
        if (!this._sim && !this._hand) this.needsCenter = this.opts.autoRecenter || !this.center;
        try { ws.send(JSON.stringify({ type: 'hello' })); } catch (e) {}
      };
      ws.onmessage = (ev) => {
        let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.type === 'status') {
          this._setStatus({ headphones: !!msg.headphones, auth: msg.auth, available: msg.available, error: msg.error || null });
        } else if (msg.type === 'pose' && !this._sim && !this._hand) {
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
      this.useHand(false);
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
      this.useHand(false);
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

    // ---------- hand tracking (webcam, no helper app needed) ----------
    // Hold one hand up comfortably (palm down like a tray, or palm to the camera). Its starting
    // position is "neutral"; recenter() resets that. Movement is measured around the camera's axes:
    //   tilt it left/right (right side down = right) -> roll
    //   tip it forward/back (forward = fingertips down or toward the screen) -> pitch (forward = negative)
    //   twist it so the palm turns left/right          -> yaw
    //   a quick forward-and-back flick counts as a nod.
    async useHand(on, options) {
      if (!on) {
        if (this._hand) {
          const h = this._hand; this._hand = null;
          h.stopped = true;
          try { h.stream && h.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
          try { h.landmarker && h.landmarker.close(); } catch (e) {}
          if (h.box && h.box.parentNode) h.box.parentNode.removeChild(h.box);
          this.needsCenter = true;
          this._setStatus({ source: 'airpods', hand: 'off', handVisible: false });
        }
        return;
      }
      if (this._hand) return;
      this.simulate(false);
      const o = Object.assign({ gain: 0.8, preview: true, mirror: true, flip: false }, this.opts.hand || {}, options || {});
      const h = this._hand = { o, stopped: false, seen: false, lastSeen: 0 };
      this._setStatus({ source: 'hand', hand: 'loading', handVisible: false });

      try {
        const vision = await import(HAND_LIB);
        if (h.stopped) return;
        const fileset = await vision.FilesetResolver.forVisionTasks(HAND_WASM);
        const make = (delegate) => vision.HandLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: HAND_MODEL, delegate },
          runningMode: 'VIDEO', numHands: 1,
          minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5,
        });
        try { h.landmarker = await make('GPU'); } catch (e) { h.landmarker = await make('CPU'); }
        if (h.stopped) { h.landmarker.close(); return; }

        h.stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480, facingMode: 'user' }, audio: false });
        if (h.stopped) { h.stream.getTracks().forEach(t => t.stop()); return; }
        const video = h.video = document.createElement('video');
        video.playsInline = true; video.muted = true; video.srcObject = h.stream;
        await video.play();
        this._buildPreview(h);
        this._setStatus({ hand: 'ready' });
      } catch (err) {
        console.error('HeadTrack hand tracking failed:', err);
        const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
        this._hand = null;
        if (h.stream) h.stream.getTracks().forEach(t => t.stop());
        this._setStatus({ source: 'airpods', hand: denied ? 'denied' : 'error', handVisible: false });
        this._emit('handerror', { error: err, denied });
        return;
      }

      let lastT = -1;
      const tick = () => {
        if (h.stopped || this._hand !== h) return;
        const now = performance.now();
        if (h.video.readyState >= 2 && h.video.currentTime !== lastT) {
          lastT = h.video.currentTime;
          let res = null;
          try { res = h.landmarker.detectForVideo(h.video, now); } catch (e) {}
          const lm = res && res.landmarks && res.landmarks[0];
          const wl = res && res.worldLandmarks && res.worldLandmarks[0];
          if (lm && wl) {
            h.lastSeen = now;
            if (!this.status.handVisible) this._setStatus({ handVisible: true });
            if (!h.seen) { h.seen = true; this.needsCenter = true; }
            const F = handFrame(wl, h.o.mirror);
            if (!h.F0 || this.needsCenter) h.F0 = F;      // "neutral" = how the hand is held right now
            const a = handAngles(F, h.F0);
            const g = h.o.flip ? -h.o.gain : h.o.gain;
            this._ingest(a.yaw * g, a.pitch * g, a.roll * g, { hand: a, landmarks: lm }, 'hand');
          } else if (now - h.lastSeen > 250) {
            if (this.status.handVisible) this._setStatus({ handVisible: false });
            this._relax();
          }
          this._drawPreview(h, lm);
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }

    // With no hand in view, ease the pose back to neutral so games don't keep drifting.
    _relax() {
      if (!this.smoothed) return;
      const k = 0.15;
      this.smoothed.yaw *= 1 - k; this.smoothed.pitch *= 1 - k; this.smoothed.roll *= 1 - k;
      this.latest = Object.assign({}, this.latest || {}, {
        yaw: this.smoothed.yaw, pitch: this.smoothed.pitch, roll: this.smoothed.roll,
        rawYaw: 0, rawPitch: 0, rawRoll: 0, source: 'hand', time: performance.now(),
      });
      this._emit('pose', this.latest);
    }

    _buildPreview(h) {
      if (!h.o.preview) return;
      const box = h.box = document.createElement('div');
      box.style.cssText = 'position:fixed;left:14px;bottom:14px;width:176px;height:132px;border-radius:12px;overflow:hidden;' +
        'z-index:2147483000;box-shadow:0 6px 18px rgba(0,0,0,.35);background:#111;border:2px solid rgba(255,255,255,.6);pointer-events:none';
      const v = h.video;
      v.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:.85;' + (h.o.mirror ? 'transform:scaleX(-1);' : '');
      const c = h.canvas = document.createElement('canvas');
      c.width = 176 * 2; c.height = 132 * 2;
      c.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;';
      const label = h.label = document.createElement('div');
      label.style.cssText = 'position:absolute;left:0;right:0;bottom:0;padding:3px 6px;font:11px -apple-system,Arial,sans-serif;color:#fff;background:rgba(0,0,0,.45);text-align:center';
      label.textContent = 'Show one hand, palm to camera';
      box.appendChild(v); box.appendChild(c); box.appendChild(label);
      document.body.appendChild(box);
    }

    _drawPreview(h, lm) {
      if (!h.canvas) return;
      const c = h.canvas, g = c.getContext('2d');
      g.clearRect(0, 0, c.width, c.height);
      h.box.style.borderColor = lm ? 'rgba(126,224,138,.9)' : 'rgba(255,255,255,.5)';
      h.label.textContent = lm ? 'Hand tracking' : 'Show one hand, palm to camera';
      if (!lm) return;
      // Match object-fit: cover for a 4:3 video in a 4:3 box.
      const X = (p) => (h.o.mirror ? 1 - p.x : p.x) * c.width, Y = (p) => p.y * c.height;
      g.strokeStyle = 'rgba(126,224,138,.95)'; g.lineWidth = 3;
      for (const [a, b] of HAND_BONES) { g.beginPath(); g.moveTo(X(lm[a]), Y(lm[a])); g.lineTo(X(lm[b]), Y(lm[b])); g.stroke(); }
      g.fillStyle = '#ffb347';
      for (const p of lm) { g.beginPath(); g.arc(X(p), Y(p), 4, 0, Math.PI * 2); g.fill(); }
    }
  }

  // ---------- hand tracking helpers ----------
  const HAND_LIB = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
  const HAND_WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
  const HAND_MODEL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
  const HAND_BONES = [[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],[9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]];

  // Hand orientation from MediaPipe world landmarks (meters; x right, y down, z away from camera),
  // as a 3x3 frame (columns: across the knuckles, wrist->fingers, palm normal), in mirror space.
  function handFrame(w, mirror) {
    const P = (i) => [mirror ? -w[i].x : w[i].x, w[i].y, w[i].z];
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const norm = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const e1 = norm(sub(P(5), P(17)));            // pinky knuckle -> index knuckle
    let e2 = norm(sub(P(9), P(0)));               // wrist -> middle knuckle
    const e3 = norm(cross(e1, e2));               // palm normal
    e2 = cross(e3, e1);
    return [[e1[0], e2[0], e3[0]], [e1[1], e2[1], e3[1]], [e1[2], e2[2], e3[2]]];
  }

  // How the hand has rotated since the reference frame, measured around the camera's own axes,
  // so it works the same whether the palm faces the camera or the floor:
  //   roll  + = tilted right (right side down / fingers lean right)
  //   pitch + = tipped back (fingertips up or away);  pitch - = tipped forward
  //   yaw   + = twisted so the palm turns to the right
  function handAngles(F, F0) {
    const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++)
      R[i][j] = F[i][0] * F0[j][0] + F[i][1] * F0[j][1] + F[i][2] * F0[j][2];
    const tr = R[0][0] + R[1][1] + R[2][2];
    const ang = Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2)));
    let v = [R[2][1] - R[1][2], R[0][2] - R[2][0], R[1][0] - R[0][1]];
    const s = Math.sin(ang);
    if (s > 1e-6) v = v.map(c => c / (2 * s) * ang); else v = v.map(c => c / 2);
    const D = 180 / Math.PI;
    return { roll: v[2] * D, pitch: -v[0] * D, yaw: -v[1] * D };
  }

  const HeadTrack = {
    connect(options) { return new HeadTracker(options); },
    HeadTracker,
    handAngles,
    handFrame,
    version: '0.1.0',
  };

  global.HeadTrack = HeadTrack;
  if (typeof module !== 'undefined' && module.exports) module.exports = HeadTrack;
})(typeof window !== 'undefined' ? window : globalThis);
