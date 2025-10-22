# OLAR FLIP (working title)

Hypercasual magnetic slingshot runner built with Expo + React Native.

## Core Interaction
- Press & hold anywhere on screen to attract the orb to the nearest magnet pillar.
- Release to fling along the captured field line and arc forward.
- Thread luminous rings for perfect gates, skim magnets for near misses, and chain arcs to build a combo multiplier.
- Each perfect gate now hits with a crystalline chime, near misses spark a synth tick, and long arcs ride a sub-bass whoosh.

## Running the Prototype
```bash
npm install
npm run start
```

Use the Expo CLI UI to launch on iOS Simulator, Android Emulator, or a paired device (Expo Go works great for on-device feel + haptics).

## Recent Additions
- **Main menu flow** with quick restart + stats summary between runs.
- **Wider corridor** and refreshed lighting, gridlines, and combo HUD for clearer reads at speed.
- **Expanded soundscape** leveraging new chime/near miss/crash cues (see `assets/audio/`).

## Notes
- Core art stays minimalist so shapes read instantly at any velocity.
- Physics are deterministic and tuned for “one-thumb” play with an endless 20–90 second run loop.
- Audio/haptic cues run through Expo AV + Haptics; replace the prototype WAVs in `assets/audio/` with bespoke sound design for production.
