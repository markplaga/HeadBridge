# HeadBridge

AirPods head tracking for any web page.

HeadBridge is a tiny menu bar app for the Mac that reads the motion sensors in your AirPods and streams your head's turn, look and tilt to web pages over a local WebSocket. A small JavaScript library, `headtrack.js`, turns that stream into smooth angles and simple gestures (nod, shake, turn, tilt) that any page can use.

```
AirPods  ──Bluetooth──▶  HeadBridge.app (Mac menu bar)  ──ws://localhost:8765──▶  your web page + headtrack.js
```

**Live demo:** https://markplaga.github.io/HeadBridge/ (works without AirPods too: click "Use mouse instead").

**Game:** [Wormhole](https://markplaga.github.io/HeadBridge/wormhole.html) — fly through a twisting tunnel of rings by turning, nodding and tilting your head. Nod to start, keep a streak going for multipliers, and don't scrape the rings. Mouse and arrow keys work too.

**Game:** [Tilt Maze](https://markplaga.github.io/HeadBridge/tilt.html) — tilt your head to tip a wooden maze board and roll a steel ball past the holes to the goal. Endless generated levels, best times, and a "Laser SVG" button that exports any level for the laser cutter (red = cut, blue = score).

**Story:** [The Night the Moon Went Missing](https://markplaga.github.io/HeadBridge/story.html) — a spoken mystery with four animal witnesses standing around you. Turn toward one and hold your gaze to hear their testimony in their own voice; when you've worked it out, look at the culprit and nod. Characters, voices and lines are all in one `CAST` list at the top of the script, so new stories are easy to write.

**Audio game:** [Echo Tunnel](https://markplaga.github.io/HeadBridge/echo.html) — the tunnel game with no visuals. A 3D guide tone floats around you; turn your head to keep it straight ahead (bright and harmonized = on target, dull and off to one side = off target, higher pitch = look up). Gates whoosh in along the tone and chime if you're on it. Play with your eyes closed; press V to peek.

## Why

Browsers can't talk to AirPods sensors directly (Web Bluetooth only speaks BLE, and AirPods send motion over classic Bluetooth). Apple's own API, `CMHeadphoneMotionManager`, only works in native apps. HeadBridge is the missing link: one small native app, and then head tracking is just another event in JavaScript.

## Supported hardware

- **Mac:** macOS 14 Sonoma or later.
- **Headphones:** anything that does Spatial Audio with head tracking: AirPods Pro (all), AirPods 3rd gen, AirPods 4, AirPods Max, some Beats.

## Setup (Mac)

1. Install Xcode (or just the command line tools: `xcode-select --install`).
2. Build the app:
   ```bash
   git clone https://github.com/markplaga/HeadBridge.git
   cd HeadBridge/mac
   ./build.sh
   open build/HeadBridge.app
   ```
3. Allow **Motion & Fitness** access when macOS asks. (If you missed it: menu bar icon → *Motion Permission Settings…*)
4. Put your AirPods in. The menu bar icon brightens when motion is streaming.
5. Open the demo page, or your own page using `headtrack.js`.

The server only listens on `localhost`, so nothing is reachable from your network.

## Using it in your own page

```html
<script src="https://markplaga.github.io/HeadBridge/headtrack.js"></script>
<script>
  const head = HeadTrack.connect();

  head.on('pose', p => {
    // degrees, relative to the last recenter()
    // p.yaw   + = turned right
    // p.pitch + = looking up
    // p.roll  + = tilted right
    myThing.style.transform = `rotate(${p.roll}deg)`;
  });

  head.on('nod', () => console.log('yes'));
  head.on('shake', () => console.log('no'));
  head.on('turnright', () => nextSlide());
  head.on('turnleft', () => prevSlide());

  head.on('status', s => console.log(s.bridge, s.headphones));

  // Later:
  head.recenter();                 // "straight ahead is wherever I'm looking now"
  head.simulate(true);             // drive it with the mouse while testing
</script>
```

### Options

```js
HeadTrack.connect({
  url: 'ws://localhost:8765',
  smoothing: 0.35,       // 0..1, lower = smoother, 1 = raw
  autoRecenter: true,    // recenter on the first sample after connecting
  invertYaw: false, invertPitch: false, invertRoll: false,
  gestures: { turnDeg: 25, tiltDeg: 20, nodDeg: 12, nodMs: 900, shakeDeg: 12, shakeMs: 1200 },
});
```

### Pose object

| Field | Meaning |
|---|---|
| `yaw`, `pitch`, `roll` | Smoothed angles in degrees |
| `rawYaw`, `rawPitch`, `rawRoll` | Unsmoothed angles |
| `quaternion` | Raw CoreMotion attitude `[x, y, z, w]` |
| `rotationRate` | Gyro, radians/second |
| `acceleration` | User acceleration, in g |
| `source` | `"airpods"` or `"mouse"` |

### Events

`pose`, `status`, `recenter`, `nod`, `shake`, `turnleft`, `turnright`, `tiltleft`, `tiltright`

## Wire format

If you'd rather not use the library, connect to `ws://localhost:8765` and read JSON messages:

```json
{"type":"status","app":"HeadBridge","version":"0.1.0","available":true,"headphones":true,"auth":"authorized","error":null}
{"type":"pose","t":1234.5678,"q":[0.01,0.02,0.1,0.99],"yaw":-11.4,"pitch":3.2,"roll":0.8,
 "rate":[0.01,0.0,-0.2],"accel":[0.0,0.0,0.01],"gravity":[0.0,-0.98,-0.1]}
```

Raw `yaw` here is CoreMotion's convention (positive = turned **left**). `headtrack.js` flips it so positive = right.

Send `{"type":"hello"}` to get a fresh status message.

## Hand tracking (no AirPods needed)

Every page also works with a hand in front of the webcam instead of AirPods, using Google's MediaPipe hand tracker (it runs entirely in the browser; video never leaves your computer). Click **Use hand**, allow the camera, and hold one hand up comfortably, palm down like a tray or palm toward the camera. Wherever it starts is "neutral" (Recenter resets it). Rotation is measured around the camera's axes, so it works the same in either position and with either hand:

| Hand movement | `pose` value |
|---|---|
| Tilt left / right (right side down = right) | `roll` (+ = right) |
| Tip back / forward (forward = fingertips down or toward the screen) | `pitch` (+ = back, − = forward) |
| Twist so the palm turns left / right | `yaw` (+ = right) |
| A quick forward-and-back flick | `nod` event |

In Tilt Maze your hand *is* the board (tip forward, the ball rolls to the top). In Wormhole you fly it like a paper plane (tilt to steer, tip forward to dive).

```js
head.useHand(true);                  // switch to the webcam hand
head.useHand(true, { gain: 1.2 });   // more sensitive (default 0.8)
head.useHand(true, { flip: true });  // reverse every hand direction
head.useHand(false);                 // back to AirPods
head.on('status', s => console.log(s.hand, s.handVisible));
```

A small camera preview with the tracked hand shows in the bottom-left corner. Hand mode doesn't need the HeadBridge helper app, so it works on any computer with a webcam (Chrome works best).

## Browser notes

- **Chrome, Edge, Firefox:** a page on `https://` may connect to `ws://localhost`. The GitHub Pages demo works.
- **Safari:** may block `ws://` from an `https://` page. Use Chrome, or serve your page locally (`python3 -m http.server`) and open it at `http://localhost:8000`.

## Status

Version 0.1, untested on real hardware at the time of the first commit. Things to check:

- The direction of each axis. If something moves backwards, tick the "Flip" boxes on the demo page (or use the `invert…` options) and open an issue so the default can be fixed.
- Gesture thresholds may want tuning.

## Ideas for later

- **iPhone helper:** same thing as an iOS app, streaming over Wi-Fi to pages on other devices.
- **Linux:** [MousePods](https://github.com/starman-tech/mousepods) already reads AirPods sensors on Linux without an Apple device; a small adapter could forward its data in this same format.
- **OSC output** for TouchDesigner, Max/MSP, Processing.

## Credits

Built by Mark Plaga with Claude. Thanks to the MousePods and LibrePods projects for showing what AirPods can do outside Apple's walls.

## License

MIT

## Install it on a phone

Open the GitHub Pages link, then:

- **iPhone (Safari):** Share → **Add to Home Screen**.
- **Android (Chrome):** menu → **Install app** (or **Add to Home screen**).

It opens full screen with its own icon, and works offline after the first visit.
