# OLAR FLIP (working title)

Hypercasual magnetic slingshot runner built with Expo + React Native.

## Core Interaction
- Press & hold anywhere on screen to attract the orb to the nearest magnet pillar.
- Release to fling along the captured field line and arc forward.
- Thread luminous rings for perfect gates, skim magnets for near misses, and chain arcs to build a combo multiplier.
- Each perfect gate triggers a quick hit-stop, medium haptic pulse, and score burst. Long flowing arcs fire a sub-bass whoosh.

## Running the Prototype
```bash
npm install
npm run start
```

Use the Expo CLI UI to launch on iOS Simulator, Android Emulator, or a paired device (Expo Go works great for on-device feel + haptics).

## Notes
- Art direction is intentionally minimalist so shapes read instantly at high speed.
- Physics are deterministic and tuned for “one-thumb” play with an endless 20–90 second run loop.
- Audio/haptic cues run through Expo AV + Haptics; swap `assets/audio/whoosh.wav` with bespoke sound design once available.
