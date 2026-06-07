# 🛻 Mud Drag Racing

A side-view mud-drag simulator. Race the CPU down a 300-foot mud pit where the
whole game is **traction management**: mash the gas and your tires spin, dig a
hole, and bog down — feather the throttle to keep the tires hooked up and you'll
launch hard and pull away.

**[▶ Play it](https://mud-drag-racing.vercel.app)**

## How to play

- **Space** / **GAS** button — throttle (hold). Don't just mash it off the line.
- **↑** / **Shift** / **SHIFT** button — upshift (watch the shift light).
- Wait for the **green**, then launch clean — jump it and you red-light.

A clean, feathered pass runs about **6.4s at 66 mph**. Bury the throttle and
you'll bog down to a crawl. Beat the CPU and chase your best ET.

## Features

- Christmas-tree start with reaction timing and red-light fouls
- Slip-based mud traction model — wheelspin, dig-in/bog, grip that firms up with speed
- 4-speed gearbox with a shift light, RPM tach, speed, and a live grip meter
- Mud rooster-tails, screen splatter, and a synthesized engine note
- Drag-style timing slip (Reaction / 60-foot / ET / trap mph) and a saved best ET
- Works on desktop (keyboard/mouse) and touch

## Tech

Plain vanilla JavaScript + HTML5 canvas. No build step, no dependencies — just
`index.html`, `style.css`, and `game.js`. Run it with any static server, e.g.:

```sh
python3 -m http.server 8775
```
