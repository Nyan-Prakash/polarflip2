import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View, useWindowDimensions } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import Svg, { Circle, Line, Path, Rect } from 'react-native-svg';
import * as Haptics from 'expo-haptics';
import { Audio } from 'expo-av';
import { LinearGradient } from 'expo-linear-gradient';

type OrbState = {
  x: number;
  z: number;
  vx: number;
  vz: number;
};

type Magnet = {
  id: number;
  x: number;
  z: number;
  radius: number;
  strength: number;
  hue: number;
};

type Ring = {
  id: number;
  x: number;
  z: number;
  radius: number;
  scored: boolean;
  kind: 'perfect' | 'bonus';
};

type GameState = {
  width: number;
  height: number;
  orb: OrbState;
  magnets: Magnet[];
  rings: Ring[];
  scroll: number;
  spawnZ: number;
  lookAhead: number;
  score: number;
  combo: number;
  comboTimer: number;
  bestCombo: number;
  runActive: boolean;
  deathTimer: number;
  hitStopTimer: number;
  nearMissTimer: number;
  longArcCharge: number;
  activeMagnetId: number | null;
  holdTime: number;
  runTime: number;
  zAnchor: number;
  corridor: { minX: number; maxX: number };
  nextId: number;
  wasHolding: boolean;
  swingDir: number;
};

type FrameSnapshot = {
  score: number;
  combo: number;
  bestCombo: number;
  runActive: boolean;
  nearMiss: boolean;
};

type Phase = 'menu' | 'running' | 'crashed';

const ORB_RADIUS = 14;
const BASE_FORWARD_SPEED = 190;
const LATERAL_DAMPING = 0.9985;
const FORWARD_ACCEL = 260;
const RADIAL_DAMPING = 3.2;
const TANGENTIAL_GAIN = 0.36;
const TANGENTIAL_BASE = 150;
const TANGENTIAL_RATE = 260;
const TANGENTIAL_MAX = 560;
const EDGE_REPEL = 140;
const ORBIT_RADIUS_FACTOR = 1.4;
const ORBIT_TOLERANCE = 6;
const INWARD_STIFFNESS = 18;
const OUTWARD_STIFFNESS = 32;
const UI_FPS = 60;
const HITSTOP_BASE = 0.08;
const COMBO_TIMEOUT = 3.2;
const LONG_ARC_THRESHOLD = 0.6;
const NEAR_MISS_FLASH = 0.35;

export default function App() {
  const { width, height } = useWindowDimensions();
  const gameRef = useRef<GameState>(createGameState(width, height));
  const [frameSnapshot, setFrameSnapshot] = useState<FrameSnapshot>(() =>
    takeSnapshot(gameRef.current),
  );
  const [phase, setPhase] = useState<Phase>('menu');
  const phaseRef = useRef<Phase>('menu');
  const [bestScore, setBestScore] = useState(0);
  const [isHolding, setIsHolding] = useState(false);
  const holdRef = useRef(false);
  const uiAccRef = useRef(0);
  const skipUiOneFrameRef = useRef(false);
  const audioRefs = useRef<{
    whoosh: Audio.Sound | null;
    chime: Audio.Sound | null;
    crash: Audio.Sound | null;
    near: Audio.Sound | null;
  }>({ whoosh: null, chime: null, crash: null, near: null });
  const lastSfxRef = useRef(0);
  const sfxCooldownMs = 80;

  const canPlaySfx = useCallback(() => {
    const now = performance.now();
    if (now - lastSfxRef.current < sfxCooldownMs) {
      return false;
    }
    lastSfxRef.current = now;
    return true;
  }, [sfxCooldownMs]);

  const resetGame = useCallback(
    (nextPhase: Phase = 'running') => {
      gameRef.current = createGameState(width, height);
      const snapshot = takeSnapshot(gameRef.current);
      setFrameSnapshot(snapshot);
      setPhase(nextPhase);
      phaseRef.current = nextPhase;
      setIsHolding(false);
      holdRef.current = false;
      uiAccRef.current = 0;
      skipUiOneFrameRef.current = false;
    },
    [height, width],
  );

  useEffect(() => {
    resetGame('menu');
  }, [resetGame]);

  useEffect(() => {
    phaseRef.current = phase;
    if (phase !== 'running') {
      setIsHolding(false);
    }
  }, [phase]);

  useEffect(() => {
    holdRef.current = phase === 'running' && isHolding;
  }, [isHolding, phase]);

  useEffect(() => {
    let cancelled = false;
    const manifest = [
      ['whoosh', require('./assets/audio/whoosh.wav')],
      ['chime', require('./assets/audio/perfect_chime.wav')],
      ['crash', require('./assets/audio/crash_hit.wav')],
      ['near', require('./assets/audio/near_miss.wav')],
    ] as const;

    (async () => {
      for (const [key, asset] of manifest) {
        try {
          const { sound } = await Audio.Sound.createAsync(asset);
          if (cancelled) {
            await sound.unloadAsync();
            return;
          }
          audioRefs.current[key] = sound;
          if (key === 'whoosh') {
            await sound.setVolumeAsync(0.55);
          } else if (key === 'chime') {
            await sound.setVolumeAsync(0.75);
          } else if (key === 'crash') {
            await sound.setVolumeAsync(0.7);
          } else if (key === 'near') {
            await sound.setVolumeAsync(0.55);
          }
        } catch (err) {
          console.warn('Failed to load sound', key, err);
        }
      }
    })();

    return () => {
      cancelled = true;
      (async () => {
        for (const sound of Object.values(audioRefs.current)) {
          if (sound) {
            try {
              await sound.unloadAsync();
            } catch {
              // ignore
            }
          }
        }
        audioRefs.current = { whoosh: null, chime: null, crash: null, near: null };
      })();
    };
  }, []);

  useEffect(() => {
    let mounted = true;
    let previousTimestamp = performance.now();

    const loop = (timestamp: number) => {
      if (!mounted) {
        return;
      }
      const rawDt = (timestamp - previousTimestamp) / 1000;
      previousTimestamp = timestamp;
      const dt = Math.max(0.001, Math.min(rawDt, 0.05));
      if (rawDt > 0.3) {
        console.warn('Frame stall (ms):', Math.round(rawDt * 1000));
      }

      if (phaseRef.current === 'running') {
        const game = gameRef.current;
        const callbacks = {
          onPerfectGate: () => {
            if (canPlaySfx()) {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              audioRefs.current.chime?.replayAsync().catch(() => undefined);
            }
          },
          onNearMiss: () => {
            if (canPlaySfx()) {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              audioRefs.current.near?.replayAsync().catch(() => undefined);
            }
          },
          onLongArc: () => {
            if (canPlaySfx()) {
              audioRefs.current.whoosh?.replayAsync().catch(() => undefined);
            }
          },
          onCrash: () => {
            if (canPlaySfx()) {
              Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
              audioRefs.current.crash?.replayAsync().catch(() => undefined);
            }
            setPhase('crashed');
            phaseRef.current = 'crashed';
            setIsHolding(false);
            holdRef.current = false;
          },
        };

        updateGame(game, dt, holdRef.current, callbacks);

        uiAccRef.current += dt;
        if (uiAccRef.current >= 1 / UI_FPS) {
          uiAccRef.current = 0;
          if (skipUiOneFrameRef.current) {
            skipUiOneFrameRef.current = false;
          } else {
            const snapshot = takeSnapshot(game);
            setFrameSnapshot(snapshot);
            setBestScore((prev) => (snapshot.score > prev ? snapshot.score : prev));
          }
        }
        if (!game.runActive && phaseRef.current === 'running') {
          setPhase('crashed');
          phaseRef.current = 'crashed';
          setIsHolding(false);
          holdRef.current = false;
        }
      }

      requestAnimationFrame(loop);
    };

    const raf = requestAnimationFrame(loop);
    return () => {
      mounted = false;
      cancelAnimationFrame(raf);
    };
  }, []);

  const handleHoldStart = useCallback(() => {
    if (phaseRef.current !== 'running') {
      return;
    }
    const game = gameRef.current;
    if (!game.runActive) {
      return;
    }
    setIsHolding(true);
    holdRef.current = true;
  }, []);

  const handleHoldEnd = useCallback(() => {
    setIsHolding(false);
    holdRef.current = false;
    const game = gameRef.current;
    if (game.holdTime > 0.08) {
      game.longArcCharge = Math.min(1.2, game.longArcCharge + game.holdTime * 0.4);
    }
    snapRelease(game);
    game.activeMagnetId = null;
    game.swingDir = 0;
    game.wasHolding = false;
    game.holdTime = 0;
    game.hitStopTimer = 0;
    skipUiOneFrameRef.current = true;
  }, []);

  const startRun = useCallback(() => {
    resetGame('running');
  }, [resetGame]);

  const returnToMenu = useCallback(() => {
    resetGame('menu');
  }, [resetGame]);

  const game = gameRef.current;
  const orbScreen = worldToScreen(game, game.orb.x, game.orb.z);
  const corridorWidth = game.corridor.maxX - game.corridor.minX;
  const magnets = game.magnets;
  const rings = game.rings;

  const magnetTarget = useMemo(() => {
    if (game.activeMagnetId == null) {
      return null;
    }
    return magnets.find((m) => m.id === game.activeMagnetId) ?? null;
  }, [game.activeMagnetId, magnets]);

  const runClock = formatTime(game.runTime);
  const showCombo = frameSnapshot.combo > 1;
  const holdActive = phase === 'running' && isHolding;

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <LinearGradient
        colors={['#050513', '#040b1f', '#02030b']}
        style={StyleSheet.absoluteFill}
        locations={[0, 0.55, 1]}
      />
      <View style={styles.container}>
        <Svg style={StyleSheet.absoluteFill}>
          <Rect x={0} y={0} width={width} height={height} fill="rgba(8,12,26,0.75)" />
          <Rect
            x={game.corridor.minX - 60}
            y={0}
            width={corridorWidth + 120}
            height={height}
            fill="rgba(12,17,36,0.7)"
          />
          <Rect
            x={game.corridor.minX - 16}
            y={0}
            width={corridorWidth + 32}
            height={height}
            fill="rgba(16,27,58,0.82)"
          />
          <DepthGrid game={game} />
          <FieldLines game={game} />
          {rings.map((ring) => {
            const { x, y } = worldToScreen(game, ring.x, ring.z);
            const stroke = ring.kind === 'perfect' ? '#66d4ff' : '#ffb347';
            const halo = ring.kind === 'perfect' ? 'rgba(102,212,255,0.22)' : 'rgba(255,179,71,0.22)';
            return (
              <React.Fragment key={`ring-${ring.id}`}>
                <Circle cx={x} cy={y} r={ring.radius + 10} fill={halo} opacity={ring.scored ? 0.15 : 0.35} />
                <Circle
                  cx={x}
                  cy={y}
                  r={ring.radius}
                  stroke={stroke}
                  strokeOpacity={ring.scored ? 0.25 : 0.95}
                  strokeWidth={ring.kind === 'perfect' ? 5 : 4}
                  fill="none"
                />
              </React.Fragment>
            );
          })}
          {magnets.map((magnet) => {
            const { x, y } = worldToScreen(game, magnet.x, magnet.z);
            const hue = magnet.hue;
            const fill = `hsl(${hue}, 80%, 58%)`;
            const glow = `hsla(${hue}, 100%, 74%, 0.25)`;
            const isActive = magnet.id === magnetTarget?.id && holdActive;
            return (
              <React.Fragment key={`mag-${magnet.id}`}>
                <Circle cx={x} cy={y} r={magnet.radius * 1.9} fill={glow} opacity={isActive ? 0.5 : 0.28} />
                <Circle
                  cx={x}
                  cy={y}
                  r={magnet.radius}
                  opacity={isActive ? 1 : 0.82}
                  fill={fill}
                  stroke="rgba(12,21,38,0.6)"
                  strokeWidth={2}
                />
              </React.Fragment>
            );
          })}
          {magnetTarget && holdActive ? (
            <Line
              x1={orbScreen.x}
              y1={orbScreen.y}
              x2={worldToScreen(game, magnetTarget.x, magnetTarget.z).x}
              y2={worldToScreen(game, magnetTarget.x, magnetTarget.z).y}
              stroke="#71e5ff"
              strokeWidth={3.5}
              strokeDasharray="10 12"
              strokeOpacity={0.9}
            />
          ) : null}
          <Circle
            cx={orbScreen.x}
            cy={orbScreen.y}
            r={ORB_RADIUS + 28}
            fill="rgba(80,150,255,0.12)"
          />
          <Circle
            cx={orbScreen.x}
            cy={orbScreen.y}
            r={ORB_RADIUS + 8}
            stroke="#163a72"
            strokeWidth={3}
            fill="rgba(55,125,255,0.2)"
          />
          <Circle cx={orbScreen.x} cy={orbScreen.y} r={ORB_RADIUS} fill="#b9f1ff" />
          {frameSnapshot.nearMiss ? (
            <Circle
              cx={orbScreen.x}
              cy={orbScreen.y}
              r={ORB_RADIUS + 34}
              stroke="#fff7b1"
              strokeWidth={2}
              strokeOpacity={0.7}
              fill="none"
            />
          ) : null}
        </Svg>
        {showCombo ? <ComboBadge combo={frameSnapshot.combo} /> : null}
        <ScoreHud snapshot={frameSnapshot} bestScore={bestScore} runClock={runClock} />
        <BottomTips phase={phase} />
        <PhaseOverlay
          phase={phase}
          snapshot={frameSnapshot}
          bestScore={bestScore}
          onStart={startRun}
          onMenu={returnToMenu}
        />
      </View>
      <View
        style={StyleSheet.absoluteFill}
        pointerEvents={phase === 'running' ? 'auto' : 'none'}
        onStartShouldSetResponder={() => true}
        onResponderGrant={handleHoldStart}
        onResponderRelease={handleHoldEnd}
        onResponderTerminate={handleHoldEnd}
      />
    </View>
  );
}

type GameCallbacks = {
  onPerfectGate: () => void;
  onNearMiss: () => void;
  onLongArc: () => void;
  onCrash: () => void;
};

function snapRelease(game: GameState) {
  const id = game.activeMagnetId;
  if (id == null) {
    return;
  }
  const magnet = game.magnets.find((m) => m.id === id);
  if (!magnet) {
    return;
  }

  const rx = game.orb.x - magnet.x;
  const rz = game.orb.z - magnet.z;
  const dist = Math.max(1e-3, Math.hypot(rx, rz));
  const radialX = rx / dist;
  const radialZ = rz / dist;
  const tangentialX = -radialZ;
  const tangentialZ = radialX;

  const radialVelocity = game.orb.vx * radialX + game.orb.vz * radialZ;
  game.orb.vx -= radialX * radialVelocity;
  game.orb.vz -= radialZ * radialVelocity;

  const boost =
    clamp(TANGENTIAL_BASE + game.holdTime * TANGENTIAL_RATE, TANGENTIAL_BASE, TANGENTIAL_MAX) *
    0.05;
  game.orb.vx += tangentialX * boost;
  game.orb.vz += tangentialZ * boost;
}

function updateGame(game: GameState, dt: number, isHolding: boolean, callbacks: GameCallbacks) {
  spawnAhead(game);

  game.runTime += dt;
  if (!game.runActive) {
    game.deathTimer = Math.max(0, game.deathTimer - dt);
    return;
  }

  const previousZ = game.orb.z;

  const wasHolding = game.wasHolding;
  game.wasHolding = isHolding;
  const justReleased = !isHolding && wasHolding;
  if (justReleased) {
    snapRelease(game);
    game.hitStopTimer = 0;
  }

  const timeScale = game.hitStopTimer > 0 ? 0.2 : 1;
  game.hitStopTimer = Math.max(0, game.hitStopTimer - dt);
  const stepDt = dt * timeScale;

  const targetForward = BASE_FORWARD_SPEED + Math.min(120, game.combo * 12);
  const forwardError = targetForward - game.orb.vz;
  const forwardAccel = clamp(forwardError * 2.2, -FORWARD_ACCEL, FORWARD_ACCEL);
  game.orb.vz += forwardAccel * stepDt;

  const lateralDrag = Math.exp(Math.log(LATERAL_DAMPING) * stepDt * 60);
  game.orb.vx *= lateralDrag;

  if (isHolding) {
    const magnet = findNearestMagnet(game);
    if (magnet) {
      const rx = game.orb.x - magnet.x;
      const rz = game.orb.z - magnet.z;
      const distance = Math.max(4, Math.hypot(rx, rz));
      const radialX = rx / distance;
      const radialZ = rz / distance;
      const tangentialX = -radialZ;
      const tangentialZ = radialX;

      const radialVelocity = game.orb.vx * radialX + game.orb.vz * radialZ;
      const tangentialVelocity = game.orb.vx * tangentialX + game.orb.vz * tangentialZ;
      const cross = game.orb.vx * radialZ - game.orb.vz * radialX;

      if (!wasHolding || game.activeMagnetId !== magnet.id) {
        let dir = 0;
        if (Math.abs(tangentialVelocity) > 1.5) {
          dir = Math.sign(tangentialVelocity);
        }
        if (!dir && Math.abs(cross) > 0.001) {
          dir = Math.sign(cross);
        }
        if (!dir && Math.abs(game.orb.vx) > 0.6) {
          dir = Math.sign(game.orb.vx);
        }
        if (!dir) {
          dir = game.swingDir || 1;
        }
        game.swingDir = dir;
      } else if (Math.abs(tangentialVelocity) > 1.2) {
        game.swingDir = Math.sign(tangentialVelocity);
      }

      const swingDirection = game.swingDir || (Math.sign(tangentialVelocity) || 1);
      const desiredRadius = magnet.radius + ORB_RADIUS * ORBIT_RADIUS_FACTOR;
      const radiusError = distance - desiredRadius;
      let radialAccel = 0;
      if (radiusError > ORBIT_TOLERANCE) {
        radialAccel =
          -Math.min(radiusError * INWARD_STIFFNESS, 420) -
          radialVelocity * (RADIAL_DAMPING * 0.6);
      } else if (radiusError < -ORBIT_TOLERANCE) {
        radialAccel =
          Math.min(-radiusError * OUTWARD_STIFFNESS, 520) -
          radialVelocity * (RADIAL_DAMPING * 0.9);
      } else {
        radialAccel = -radialVelocity * (RADIAL_DAMPING * 0.65);
      }

      const tangentialTarget =
        swingDirection *
        clamp(
          TANGENTIAL_BASE + game.holdTime * TANGENTIAL_RATE,
          TANGENTIAL_BASE,
          TANGENTIAL_MAX,
        );
      const tangentialAccel = (tangentialTarget - tangentialVelocity) * TANGENTIAL_GAIN;

      game.orb.vx += (radialX * radialAccel + tangentialX * tangentialAccel) * stepDt;
      game.orb.vz += (radialZ * radialAccel + tangentialZ * tangentialAccel) * stepDt;

      const minDistance = magnet.radius + ORB_RADIUS * 0.8;
      if (distance < minDistance) {
        const pushOut = (minDistance - distance) * EDGE_REPEL;
        game.orb.vx += radialX * pushOut * stepDt;
        game.orb.vz += radialZ * pushOut * stepDt;
      }

      game.activeMagnetId = magnet.id;
      game.holdTime += stepDt;
      game.longArcCharge = 0;
    }
  } else {
    game.activeMagnetId = null;
    game.holdTime = 0;
    game.swingDir = 0;
  }

  if (!isHolding && Math.abs(game.orb.vx) > 45) {
    game.longArcCharge += stepDt;
    if (game.longArcCharge > LONG_ARC_THRESHOLD) {
      callbacks.onLongArc();
      game.longArcCharge = 0;
    }
  } else if (isHolding) {
    game.longArcCharge = 0;
  } else {
    game.longArcCharge = Math.max(0, game.longArcCharge - stepDt * 0.6);
  }

  game.orb.x += game.orb.vx * stepDt;
  game.orb.z += game.orb.vz * stepDt;
  game.scroll = game.orb.z - game.zAnchor;

  const minX = game.corridor.minX + ORB_RADIUS;
  const maxX = game.corridor.maxX - ORB_RADIUS;
  if (game.orb.x < minX) {
    game.orb.x = minX;
    game.orb.vx = Math.abs(game.orb.vx) * 0.6;
    game.nearMissTimer = Math.max(game.nearMissTimer, 0.15);
  } else if (game.orb.x > maxX) {
    game.orb.x = maxX;
    game.orb.vx = -Math.abs(game.orb.vx) * 0.6;
    game.nearMissTimer = Math.max(game.nearMissTimer, 0.15);
  }

  game.score += Math.floor((game.orb.vz * stepDt) * (1 + game.combo * 0.12));

  // Rings
  for (const ring of game.rings) {
    if (ring.scored) {
      continue;
    }
    if (previousZ <= ring.z && game.orb.z >= ring.z) {
      const lateral = Math.abs(game.orb.x - ring.x);
      if (lateral <= ring.radius - ORB_RADIUS * 0.35) {
        ring.scored = true;
        game.combo += 1;
        game.bestCombo = Math.max(game.bestCombo, game.combo);
        game.comboTimer = COMBO_TIMEOUT;
        game.score += 320 + game.combo * 140;
        game.hitStopTimer = HITSTOP_BASE + Math.min(0.06, game.combo * 0.01);
        callbacks.onPerfectGate();
      } else if (lateral <= ring.radius + 24) {
        ring.scored = true;
        game.score += 150;
        game.nearMissTimer = NEAR_MISS_FLASH;
        callbacks.onNearMiss();
      } else {
        game.combo = 0;
      }
    }
  }
  game.rings = game.rings.filter((ring) => ring.z > game.scroll - 120 && !ring.scored);

  // Magnets
  let crashed = false;
  for (const magnet of game.magnets) {
    const dist = Math.hypot(game.orb.x - magnet.x, game.orb.z - magnet.z);
    if (dist < magnet.radius + ORB_RADIUS * 0.65) {
      crashed = true;
      break;
    }
    if (!isHolding && dist > magnet.radius + 6 && dist < magnet.radius + 18 && game.orb.z > magnet.z) {
      game.nearMissTimer = NEAR_MISS_FLASH;
      callbacks.onNearMiss();
    }
  }
  if (crashed) {
    game.runActive = false;
    game.deathTimer = 0.9;
    game.combo = 0;
    game.comboTimer = 0;
    game.hitStopTimer = 0.1;
    callbacks.onCrash();
  }
  game.magnets = game.magnets.filter((magnet) => magnet.z > game.scroll - 160);

  if (game.combo > 0) {
    game.comboTimer -= dt;
    if (game.comboTimer <= 0) {
      game.combo = 0;
      game.comboTimer = 0;
    }
  }

  game.nearMissTimer = Math.max(0, game.nearMissTimer - dt);
}

function findNearestMagnet(game: GameState): Magnet | null {
  if (game.activeMagnetId != null) {
    const current = game.magnets.find((m) => m.id === game.activeMagnetId);
    if (current) {
      return current;
    }
  }
  let nearest: Magnet | null = null;
  let bestDist = Number.MAX_VALUE;
  for (const magnet of game.magnets) {
    if (magnet.z < game.orb.z - 120) {
      continue;
    }
    const dist = Math.hypot(game.orb.x - magnet.x, game.orb.z - magnet.z);
    if (dist < bestDist) {
      bestDist = dist;
      nearest = magnet;
    }
  }
  return nearest;
}

function spawnAhead(game: GameState, bootstrap = false) {
  const minX = game.corridor.minX + 32;
  const maxX = game.corridor.maxX - 32;

  if (bootstrap) {
    game.spawnZ = game.orb.z + 200;
  }

  const target = game.scroll + game.lookAhead;
  while (game.spawnZ < target) {
    const magnet: Magnet = {
      id: game.nextId++,
      x: randomBetween(minX, maxX),
      z: game.spawnZ,
      radius: randomBetween(28, 36),
      strength: randomBetween(180, 260),
      hue: randomBetween(180, 260),
    };
    game.magnets.push(magnet);

    if (Math.random() > 0.25) {
      const ringRadius = randomBetween(52, 74);
      const ring: Ring = {
        id: game.nextId++,
        x: clamp(magnet.x + randomBetween(-84, 84), minX, maxX),
        z: magnet.z + randomBetween(96, 168),
        radius: ringRadius,
        scored: false,
        kind: Math.random() > 0.55 ? 'bonus' : 'perfect',
      };
      game.rings.push(ring);
    }

    game.spawnZ += randomBetween(230, 340);
  }
}

function createGameState(width: number, height: number): GameState {
  const corridorMargin = Math.max(width * 0.12, 56);
  const corridor = { minX: corridorMargin, maxX: width - corridorMargin };
  const zAnchor = height * 0.46;
  const game: GameState = {
    width,
    height,
    orb: {
      x: (corridor.minX + corridor.maxX) / 2,
      z: zAnchor,
      vx: 0,
      vz: BASE_FORWARD_SPEED,
    },
    magnets: [],
    rings: [],
    scroll: 0,
    spawnZ: zAnchor + 280,
    lookAhead: height * 3.6,
    score: 0,
    combo: 0,
    comboTimer: 0,
    bestCombo: 0,
    runActive: true,
    deathTimer: 0,
    hitStopTimer: 0,
    nearMissTimer: 0,
    longArcCharge: 0,
    activeMagnetId: null,
    holdTime: 0,
    runTime: 0,
    zAnchor,
    corridor,
    nextId: 1,
    wasHolding: false,
    swingDir: 0,
  };
  spawnAhead(game, true);
  return game;
}

function worldToScreen(game: GameState, x: number, z: number) {
  const y = game.height - (z - game.scroll);
  return { x, y };
}

function takeSnapshot(game: GameState): FrameSnapshot {
  return {
    score: Math.max(0, Math.floor(game.score)),
    combo: game.combo,
    bestCombo: game.bestCombo,
    runActive: game.runActive,
    nearMiss: game.nearMissTimer > 0,
  };
}

const randomBetween = (min: number, max: number) => min + Math.random() * (max - min);
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function FieldLines({ game }: { game: GameState }) {
  const steps = 7;
  const segments: string[] = [];
  for (let i = 0; i < steps; i += 1) {
    const offset = (i / (steps - 1 || 1) - 0.5) * 0.9;
    const x = clamp(
      game.orb.x + offset * (game.corridor.maxX - game.corridor.minX),
      game.corridor.minX + 12,
      game.corridor.maxX - 12,
    );
    const yStart = 0;
    const yEnd = game.height;
    segments.push(`M${x} ${yStart} L${x} ${yEnd}`);
  }

  return (
    <Path
      d={segments.join(' ')}
      stroke="rgba(90,140,255,0.1)"
      strokeWidth={1.2}
      strokeDasharray="10 20"
      fill="none"
    />
  );
}

function DepthGrid({ game }: { game: GameState }) {
  const lines = [];
  const spacing = 160;
  const start = Math.floor((game.scroll - 120) / spacing) * spacing;
  for (let z = start; z < game.scroll + game.lookAhead; z += spacing) {
    const screen = worldToScreen(game, game.corridor.minX, z);
    const alpha = clamp(1 - (z - game.scroll) / game.lookAhead, 0.05, 0.4);
    lines.push(
      <Line
        key={`grid-${z}`}
        x1={game.corridor.minX - 50}
        x2={game.corridor.maxX + 50}
        y1={screen.y}
        y2={screen.y}
        stroke={`rgba(100,140,255,${alpha * 0.35})`}
        strokeWidth={1.4}
      />,
    );
  }
  return <>{lines}</>;
}

function ComboBadge({ combo }: { combo: number }) {
  return (
    <View style={styles.comboBadge}>
      <Text style={styles.comboText}>Combo ×{combo}</Text>
      <Text style={styles.comboSub}>Keep threading rings to ride the multiplier</Text>
    </View>
  );
}

function ScoreHud({
  snapshot,
  bestScore,
  runClock,
}: {
  snapshot: FrameSnapshot;
  bestScore: number;
  runClock: string;
}) {
  return (
    <View style={styles.scoreHud}>
      <View style={styles.scorePrimary}>
        <Text style={styles.scoreLabel}>Score</Text>
        <Text style={styles.scoreValue}>{snapshot.score.toLocaleString()}</Text>
      </View>
      <View style={styles.scoreSplit} />
      <View style={styles.statBlock}>
        <Text style={styles.statLabel}>Best</Text>
        <Text style={styles.statValue}>{bestScore.toLocaleString()}</Text>
      </View>
      <View style={styles.statBlock}>
        <Text style={styles.statLabel}>Combo</Text>
        <Text style={styles.statValue}>
          {snapshot.combo > 0 ? `×${snapshot.combo}` : '—'}
        </Text>
      </View>
      <View style={styles.statBlock}>
        <Text style={styles.statLabel}>Best Chain</Text>
        <Text style={styles.statValue}>{snapshot.bestCombo}</Text>
      </View>
      <View style={styles.timerPill}>
        <Text style={styles.timerLabel}>Run</Text>
        <Text style={styles.timerValue}>{runClock}</Text>
      </View>
    </View>
  );
}

function BottomTips({ phase }: { phase: Phase }) {
  const label =
    phase === 'running'
      ? 'Press & hold to orbit a magnet • Release on the apex for maximum velocity'
      : 'Hold anywhere during play to latch onto the nearest pillar and fling the orb forward';
  return (
    <View style={styles.bottomTips}>
      <Text style={styles.tipText}>{label}</Text>
    </View>
  );
}

function PhaseOverlay({
  phase,
  snapshot,
  bestScore,
  onStart,
  onMenu,
}: {
  phase: Phase;
  snapshot: FrameSnapshot;
  bestScore: number;
  onStart: () => void;
  onMenu: () => void;
}) {
  if (phase === 'running') {
    return null;
  }
  const isMenu = phase === 'menu';
  return (
    <View style={styles.overlay}>
      <View style={styles.overlayCard}>
        <Text style={styles.overlayTitle}>OLAR FLIP</Text>
        <Text style={styles.overlaySubtitle}>
          Tap to pull. Release to fling. Thread the rings, skim the pillars, and chase impossible
          streaks.
        </Text>
        {!isMenu ? (
          <View style={styles.scoreSummary}>
            <View style={styles.summaryBlock}>
              <Text style={styles.summaryLabel}>Last Run</Text>
              <Text style={styles.summaryValue}>{snapshot.score.toLocaleString()}</Text>
            </View>
            <View style={styles.summaryBlock}>
              <Text style={styles.summaryLabel}>Best Score</Text>
              <Text style={styles.summaryValue}>{bestScore.toLocaleString()}</Text>
            </View>
            <View style={styles.summaryBlock}>
              <Text style={styles.summaryLabel}>Best Combo</Text>
              <Text style={styles.summaryValue}>{snapshot.bestCombo}</Text>
            </View>
          </View>
        ) : null}
        <View style={styles.ctaRow}>
          <TouchableOpacity style={styles.ctaPrimary} onPress={onStart} activeOpacity={0.85}>
            <Text style={styles.ctaLabel}>{isMenu ? 'Start Run' : 'Retry'}</Text>
          </TouchableOpacity>
          {!isMenu ? (
            <TouchableOpacity style={styles.ctaSecondary} onPress={onMenu} activeOpacity={0.8}>
              <Text style={styles.ctaLabel}>Main Menu</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      </View>
    </View>
  );
}

function formatTime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#03030a',
  },
  container: {
    flex: 1,
    overflow: 'hidden',
    borderRadius: 0,
    margin: 0,
  },
  scoreHud: {
    position: 'absolute',
    top: 24,
    left: 18,
    right: 18,
    paddingVertical: 12,
    paddingHorizontal: 18,
    borderRadius: 18,
    backgroundColor: 'rgba(8,12,26,0.7)',
    borderWidth: 1,
    borderColor: 'rgba(90,130,255,0.18)',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  scorePrimary: {
    flexDirection: 'column',
    gap: 6,
  },
  scoreLabel: {
    fontSize: 12,
    letterSpacing: 1.4,
    color: '#7ea8ff',
    textTransform: 'uppercase',
  },
  scoreValue: {
    fontSize: 32,
    fontWeight: '700',
    color: '#f5fbff',
  },
  scoreSplit: {
    width: 1,
    height: 40,
    backgroundColor: 'rgba(120,160,255,0.18)',
  },
  statBlock: {
    flexDirection: 'column',
    gap: 4,
  },
  statLabel: {
    fontSize: 11,
    letterSpacing: 1.1,
    color: '#7b8ec4',
    textTransform: 'uppercase',
  },
  statValue: {
    fontSize: 18,
    fontWeight: '600',
    color: '#e3edff',
  },
  timerPill: {
    marginLeft: 'auto',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: 'rgba(40,60,150,0.35)',
    borderWidth: 1,
    borderColor: 'rgba(120,150,255,0.26)',
  },
  timerLabel: {
    fontSize: 10,
    letterSpacing: 1.2,
    color: '#9bb0ff',
    textTransform: 'uppercase',
  },
  timerValue: {
    fontSize: 16,
    fontWeight: '600',
    color: '#f5fbff',
  },
  comboBadge: {
    position: 'absolute',
    top: 112,
    alignSelf: 'center',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 999,
    backgroundColor: 'rgba(120,190,255,0.22)',
    borderWidth: 1,
    borderColor: 'rgba(120,190,255,0.4)',
  },
  comboText: {
    fontSize: 18,
    fontWeight: '700',
    color: '#e9fbff',
    textAlign: 'center',
  },
  comboSub: {
    fontSize: 12,
    color: '#c2daff',
    textAlign: 'center',
    marginTop: 2,
  },
  bottomTips: {
    position: 'absolute',
    bottom: 22,
    left: 26,
    right: 26,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 16,
    backgroundColor: 'rgba(6,12,28,0.7)',
    borderWidth: 1,
    borderColor: 'rgba(80,120,255,0.18)',
  },
  tipText: {
    color: '#9fb9ff',
    fontSize: 13,
    textAlign: 'center',
  },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    backgroundColor: 'rgba(2,6,16,0.72)',
  },
  overlayCard: {
    width: '100%',
    maxWidth: 420,
    paddingVertical: 32,
    paddingHorizontal: 28,
    borderRadius: 28,
    backgroundColor: 'rgba(8,12,26,0.9)',
    borderWidth: 1,
    borderColor: 'rgba(120,160,255,0.25)',
    gap: 18,
  },
  overlayTitle: {
    fontSize: 34,
    fontWeight: '800',
    letterSpacing: 4,
    color: '#f5fbff',
    textAlign: 'center',
  },
  overlaySubtitle: {
    fontSize: 15,
    lineHeight: 22,
    color: '#b0c7ff',
    textAlign: 'center',
  },
  scoreSummary: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 16,
  },
  summaryBlock: {
    flex: 1,
    paddingVertical: 12,
    paddingHorizontal: 10,
    borderRadius: 16,
    backgroundColor: 'rgba(16,26,52,0.65)',
    borderWidth: 1,
    borderColor: 'rgba(120,150,255,0.2)',
    alignItems: 'center',
    gap: 6,
  },
  summaryLabel: {
    fontSize: 11,
    letterSpacing: 1.1,
    color: '#8aa5ff',
    textTransform: 'uppercase',
  },
  summaryValue: {
    fontSize: 20,
    fontWeight: '700',
    color: '#f0f6ff',
  },
  ctaRow: {
    flexDirection: 'row',
    gap: 14,
    justifyContent: 'center',
  },
  ctaPrimary: {
    flex: 1,
    paddingVertical: 14,
    borderRadius: 16,
    backgroundColor: '#5c8aff',
    alignItems: 'center',
    shadowColor: '#5c8aff',
    shadowOpacity: 0.4,
    shadowOffset: { width: 0, height: 10 },
    shadowRadius: 18,
    elevation: 6,
  },
  ctaSecondary: {
    flex: 1,
    paddingVertical: 14,
    borderRadius: 16,
    backgroundColor: 'rgba(20,30,60,0.7)',
    borderWidth: 1,
    borderColor: 'rgba(120,150,255,0.25)',
    alignItems: 'center',
  },
  ctaLabel: {
    fontSize: 16,
    fontWeight: '600',
    color: '#f5fbff',
    textTransform: 'uppercase',
    letterSpacing: 1.2,
  },
});
