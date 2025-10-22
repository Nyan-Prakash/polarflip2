import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import Svg, { Circle, Line, Path, Rect } from 'react-native-svg';
import * as Haptics from 'expo-haptics';
import { Audio } from 'expo-av';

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

const ORB_RADIUS = 14;
const BASE_FORWARD_SPEED = 190;
const LATERAL_DAMPING = 0.9985;
const FORWARD_ACCEL = 260;
const MAGNET_ATTRACT_COEFF = 540;
const SPRING_STIFFNESS = 22;
const RADIAL_DAMPING = 3.2;
const TANGENTIAL_GAIN = 0.36;
const TANGENTIAL_BASE = 150;
const TANGENTIAL_RATE = 260;
const TANGENTIAL_MAX = 560;
const EDGE_REPEL = 140;
const HITSTOP_BASE = 0.08;
const COMBO_TIMEOUT = 3.2;
const LONG_ARC_THRESHOLD = 0.6;
const NEAR_MISS_FLASH = 0.35;

export default function App() {
  const { width, height } = useWindowDimensions();
  const gameRef = useRef<GameState>(createGameState(width, height));
  const [, setFrameVersion] = useState(0);
  const [frameSnapshot, setFrameSnapshot] = useState<FrameSnapshot>(() =>
    takeSnapshot(gameRef.current),
  );
  const [isHolding, setIsHolding] = useState(false);
  const holdRef = useRef(false);
  const whooshRef = useRef<Audio.Sound | null>(null);

  const resetGame = useCallback(() => {
    gameRef.current = createGameState(width, height);
    setFrameSnapshot(takeSnapshot(gameRef.current));
    setFrameVersion((v) => (v + 1) % 1_000_000);
  }, [height, width]);

  useEffect(() => {
    resetGame();
  }, [resetGame]);

  useEffect(() => {
    holdRef.current = isHolding;
  }, [isHolding]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { sound } = await Audio.Sound.createAsync(require('./assets/audio/whoosh.wav'));
        if (cancelled) {
          await sound.unloadAsync();
          return;
        }
        whooshRef.current = sound;
        await sound.setVolumeAsync(0.6);
      } catch (err) {
        console.warn('Failed to load whoosh sound', err);
      }
    })();
    return () => {
      cancelled = true;
      if (whooshRef.current) {
        whooshRef.current.unloadAsync();
        whooshRef.current = null;
      }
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

      const game = gameRef.current;
      const callbacks = {
        onPerfectGate: () => {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        },
        onNearMiss: () => {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        },
        onLongArc: () => {
          if (whooshRef.current) {
            whooshRef.current.replayAsync().catch(() => undefined);
          }
        },
        onCrash: () => {
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        },
      };

      updateGame(game, dt, holdRef.current, callbacks);
      setFrameSnapshot(takeSnapshot(game));
      setFrameVersion((v) => (v + 1) % 1_000_000);
      requestAnimationFrame(loop);
    };

    const raf = requestAnimationFrame(loop);
    return () => {
      mounted = false;
      cancelAnimationFrame(raf);
    };
  }, []);

  const handlePressIn = useCallback(() => {
    const game = gameRef.current;
    if (!game.runActive) {
      if (game.deathTimer <= 0) {
        resetGame();
      }
      return;
    }
    setIsHolding(true);
  }, [resetGame]);

  const handlePressOut = useCallback(() => {
    setIsHolding(false);
  }, []);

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

  return (
    <Pressable style={styles.root} onPressIn={handlePressIn} onPressOut={handlePressOut}>
      <StatusBar style="light" />
      <View style={styles.container}>
        <Svg style={StyleSheet.absoluteFill}>
          <Rect x={0} y={0} width={width} height={height} fill="#05060d" />
          <Rect
            x={game.corridor.minX}
            y={0}
            width={corridorWidth}
            height={height}
            fill="#0d101f"
          />
          <FieldLines game={game} />
          {rings.map((ring) => {
            const { x, y } = worldToScreen(game, ring.x, ring.z);
            const stroke = ring.kind === 'perfect' ? '#5ec8ff' : '#ff9f1c';
            return (
              <Circle
                key={`ring-${ring.id}`}
                cx={x}
                cy={y}
                r={ring.radius}
                stroke={stroke}
                strokeOpacity={ring.scored ? 0.24 : 0.9}
                strokeWidth={4}
                fill="none"
              />
            );
          })}
          {magnets.map((magnet) => {
            const { x, y } = worldToScreen(game, magnet.x, magnet.z);
            const fill = `hsl(${magnet.hue}, 70%, 52%)`;
            const isActive = magnet.id === magnetTarget?.id && isHolding;
            return (
              <Circle
                key={`mag-${magnet.id}`}
                cx={x}
                cy={y}
                r={magnet.radius}
                opacity={isActive ? 0.95 : 0.75}
                fill={fill}
              />
            );
          })}
          {magnetTarget && isHolding ? (
            <Line
              x1={orbScreen.x}
              y1={orbScreen.y}
              x2={worldToScreen(game, magnetTarget.x, magnetTarget.z).x}
              y2={worldToScreen(game, magnetTarget.x, magnetTarget.z).y}
              stroke="#4dd0e1"
              strokeWidth={3}
              strokeDasharray="6 10"
              strokeOpacity={0.8}
            />
          ) : null}
          <Circle
            cx={orbScreen.x}
            cy={orbScreen.y}
            r={ORB_RADIUS + 6}
            stroke="#132947"
            strokeWidth={3}
            fill="rgba(40,106,255,0.12)"
          />
          <Circle cx={orbScreen.x} cy={orbScreen.y} r={ORB_RADIUS} fill="#8ad6ff" />
          {frameSnapshot.nearMiss ? (
            <Circle
              cx={orbScreen.x}
              cy={orbScreen.y}
              r={ORB_RADIUS + 28}
              stroke="#fffb91"
              strokeWidth={2}
              strokeOpacity={0.6}
              fill="none"
            />
          ) : null}
        </Svg>
        <View style={styles.hud}>
          <View>
            <Text style={styles.title}>OLAR FLIP</Text>
            <Text style={styles.tagline}>
              Tap to pull. Release to fling. Thread the needle, ride the field lines, chase combos.
            </Text>
          </View>
          <View style={styles.scoreWrapper}>
            <Text style={styles.scoreLabel}>Score</Text>
            <Text style={styles.scoreValue}>{frameSnapshot.score.toLocaleString()}</Text>
          </View>
          <View style={styles.statsRow}>
            <Text style={styles.stat}>Combo {frameSnapshot.combo > 0 ? `×${frameSnapshot.combo}` : '—'}</Text>
            <Text style={styles.stat}>Best {frameSnapshot.bestCombo}</Text>
          </View>
          {!frameSnapshot.runActive ? (
            <Text style={styles.retry}>Crash! Release and tap again to reset.</Text>
          ) : (
            <Text style={styles.help}>
              Press & hold to lock onto a magnet. Release to fling. Nail rings and near misses to
              amp your multiplier.
            </Text>
          )}
        </View>
      </View>
    </Pressable>
  );
}

type GameCallbacks = {
  onPerfectGate: () => void;
  onNearMiss: () => void;
  onLongArc: () => void;
  onCrash: () => void;
};

function updateGame(game: GameState, dt: number, isHolding: boolean, callbacks: GameCallbacks) {
  spawnAhead(game);

  game.runTime += dt;
  if (!game.runActive) {
    game.deathTimer = Math.max(0, game.deathTimer - dt);
    return;
  }

  const previousZ = game.orb.z;

  const timeScale = game.hitStopTimer > 0 ? 0.2 : 1;
  game.hitStopTimer = Math.max(0, game.hitStopTimer - dt);
  const stepDt = dt * timeScale;

  const wasHolding = game.wasHolding;
  game.wasHolding = isHolding;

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
      const desiredRadius = magnet.radius + ORB_RADIUS * 1.12;
      const radiusError = distance - desiredRadius;
      const attraction =
        (magnet.strength * MAGNET_ATTRACT_COEFF) / Math.pow(distance + 18, 2);
      const radialAccel = -attraction - radiusError * SPRING_STIFFNESS - radialVelocity * RADIAL_DAMPING;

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
    if (wasHolding && game.holdTime > 0.08) {
      game.longArcCharge = Math.min(1.2, game.longArcCharge + game.holdTime * 0.4);
    }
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
  const minX = game.corridor.minX + 28;
  const maxX = game.corridor.maxX - 28;

  if (bootstrap) {
    game.spawnZ = game.orb.z + 200;
  }

  const target = game.scroll + game.lookAhead;
  while (game.spawnZ < target) {
    const magnet: Magnet = {
      id: game.nextId++,
      x: randomBetween(minX, maxX),
      z: game.spawnZ,
      radius: randomBetween(26, 34),
      strength: randomBetween(180, 260),
      hue: randomBetween(180, 260),
    };
    game.magnets.push(magnet);

    if (Math.random() > 0.25) {
      const ringRadius = randomBetween(46, 64);
      const ring: Ring = {
        id: game.nextId++,
        x: clamp(magnet.x + randomBetween(-70, 70), minX, maxX),
        z: magnet.z + randomBetween(90, 150),
        radius: ringRadius,
        scored: false,
        kind: Math.random() > 0.55 ? 'bonus' : 'perfect',
      };
      game.rings.push(ring);
    }

    game.spawnZ += randomBetween(210, 320);
  }
}

function createGameState(width: number, height: number): GameState {
  const corridorMargin = width * 0.18;
  const corridor = { minX: corridorMargin, maxX: width - corridorMargin };
  const zAnchor = height * 0.42;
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
    spawnZ: zAnchor + 260,
    lookAhead: height * 3,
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
  const steps = 5;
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
      stroke="rgba(80,120,255,0.12)"
      strokeWidth={1}
      strokeDasharray="8 18"
      fill="none"
    />
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  container: {
    flex: 1,
    backgroundColor: '#05060d',
  },
  hud: {
    position: 'absolute',
    left: 24,
    right: 24,
    top: 32,
    flexDirection: 'column',
    gap: 12,
  },
  title: {
    fontSize: 28,
    fontWeight: '700',
    color: '#f5f9ff',
    letterSpacing: 2,
  },
  tagline: {
    color: '#9fb5ff',
    fontSize: 14,
    lineHeight: 20,
  },
  scoreWrapper: {
    marginTop: 8,
  },
  scoreLabel: {
    fontSize: 12,
    color: '#7787ba',
    textTransform: 'uppercase',
    letterSpacing: 1.5,
  },
  scoreValue: {
    fontSize: 36,
    fontWeight: '700',
    color: '#f8fbff',
  },
  statsRow: {
    flexDirection: 'row',
    gap: 18,
  },
  stat: {
    color: '#c2d3ff',
    fontSize: 14,
  },
  help: {
    color: '#8f9ed4',
    fontSize: 12,
    lineHeight: 18,
  },
  retry: {
    color: '#ff7a88',
    fontSize: 14,
  },
});
