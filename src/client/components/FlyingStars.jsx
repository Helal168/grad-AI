import { useMemo } from "react";

// ─────────────────────────────────────────────────────────────────
// FlyingStars — Layered night-sky starfield for Grad AI ("كشكول الليل")
// Separates track motion (translate3d) from body animation (twinkle/spin)
// so CSS transform animations never override each other.
// ─────────────────────────────────────────────────────────────────

const DOT_COUNT = 34;
const SPARKLE_COUNT = 10;
const METEOR_COUNT = 5;

const FLIGHT_PATHS = [
  "star-float-up",
  "star-glide-ne",
  "star-glide-nw",
  "star-glide-sw",
  "star-wave-cruise",
  "star-orbit-drift",
];

const DOT_TWINKLES = [
  "star-twinkle-soft",
  "star-twinkle-pulse",
  "star-twinkle-flicker",
];

const SPARKLE_ANIMS = [
  "star-sparkle-spin",
  "star-sparkle-breathe",
];

function createRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function range(rng, min, max) {
  return min + rng() * (max - min);
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function generateStars() {
  const rng = createRng(20261130);

  const dots = Array.from({ length: DOT_COUNT }, (_, i) => {
    const size = range(rng, 1.6, 3.8);
    const warm = rng() < 0.42;
    const duration = range(rng, 14, 30);
    const twinkleDur = range(rng, 2.2, 5.2);
    const color = warm
      ? `hsl(${Math.floor(range(rng, 34, 46))}, 95%, ${Math.floor(range(rng, 68, 80))}%)`
      : `hsl(${Math.floor(range(rng, 205, 248))}, 85%, ${Math.floor(range(rng, 80, 94))}%)`;

    return {
      id: `dot-${i}`,
      left: `${range(rng, 2, 98).toFixed(2)}%`,
      top: `${range(rng, 3, 96).toFixed(2)}%`,
      size: `${size.toFixed(1)}px`,
      color,
      glow: size > 2.7,
      opacity: range(rng, 0.35, 0.85).toFixed(2),
      trackAnim: pick(rng, FLIGHT_PATHS),
      trackDur: `${duration.toFixed(2)}s`,
      trackDelay: `${(-range(rng, 0, duration)).toFixed(2)}s`,
      bodyAnim: pick(rng, DOT_TWINKLES),
      bodyDur: `${twinkleDur.toFixed(2)}s`,
      bodyDelay: `${(-range(rng, 0, twinkleDur)).toFixed(2)}s`,
    };
  });

  const sparkles = Array.from({ length: SPARKLE_COUNT }, (_, i) => {
    const warm = i % 2 === 0;
    const duration = range(rng, 18, 32);
    const spinDur = range(rng, 4.5, 9);
    const color = warm ? "#ffd27d" : "#dcebff";

    return {
      id: `sparkle-${i}`,
      left: `${range(rng, 4, 95).toFixed(2)}%`,
      top: `${range(rng, 6, 92).toFixed(2)}%`,
      size: `${range(rng, 9, 15).toFixed(1)}px`,
      color,
      opacity: range(rng, 0.45, 0.82).toFixed(2),
      trackAnim: pick(rng, FLIGHT_PATHS),
      trackDur: `${duration.toFixed(2)}s`,
      trackDelay: `${(-range(rng, 0, duration)).toFixed(2)}s`,
      bodyAnim: pick(rng, SPARKLE_ANIMS),
      bodyDur: `${spinDur.toFixed(2)}s`,
      bodyDelay: `${(-range(rng, 0, spinDur)).toFixed(2)}s`,
    };
  });

  const meteorConfigs = [
    { left: "14%", top: "12%", angle: "28deg", dist: "460px", dur: "11s", delay: "-2s", warm: true },
    { left: "84%", top: "18%", angle: "148deg", dist: "520px", dur: "14s", delay: "-6.5s", warm: false },
    { left: "26%", top: "68%", angle: "-22deg", dist: "440px", dur: "16s", delay: "-10s", warm: true },
    { left: "78%", top: "54%", angle: "162deg", dist: "480px", dur: "13s", delay: "-4s", warm: false },
    { left: "52%", top: "8%", angle: "36deg", dist: "420px", dur: "18s", delay: "-13s", warm: true },
  ];

  const meteors = meteorConfigs.slice(0, METEOR_COUNT).map((m, i) => ({
    id: `meteor-${i}`,
    ...m,
    tail: `${Math.floor(range(rng, 75, 125))}px`,
  }));

  return { dots, sparkles, meteors };
}

export default function FlyingStars() {
  const { dots, sparkles, meteors } = useMemo(() => generateStars(), []);

  return (
    <div className="flying-stars-layer" aria-hidden="true">
      {dots.map((s) => (
        <span
          key={s.id}
          className="star-track"
          style={{
            left: s.left,
            top: s.top,
            animationName: s.trackAnim,
            animationDuration: s.trackDur,
            animationDelay: s.trackDelay,
          }}
        >
          <span
            className={`star-dot ${s.glow ? "is-glow" : ""}`}
            style={{
              "--s-size": s.size,
              "--s-color": s.color,
              "--s-opacity": s.opacity,
              animationName: s.bodyAnim,
              animationDuration: s.bodyDur,
              animationDelay: s.bodyDelay,
            }}
          />
        </span>
      ))}

      {sparkles.map((s) => (
        <span
          key={s.id}
          className="star-track"
          style={{
            left: s.left,
            top: s.top,
            animationName: s.trackAnim,
            animationDuration: s.trackDur,
            animationDelay: s.trackDelay,
          }}
        >
          <span
            className="star-sparkle"
            style={{
              "--s-size": s.size,
              "--s-color": s.color,
              "--s-opacity": s.opacity,
              animationName: s.bodyAnim,
              animationDuration: s.bodyDur,
              animationDelay: s.bodyDelay,
            }}
          />
        </span>
      ))}

      {meteors.map((m) => (
        <span
          key={m.id}
          className="star-meteor-anchor"
          style={{
            left: m.left,
            top: m.top,
            transform: `rotate(${m.angle})`,
          }}
        >
          <span
            className={`star-meteor ${m.warm ? "is-warm" : ""}`}
            style={{
              "--m-dist": m.dist,
              "--m-tail": m.tail,
              animationDuration: m.dur,
              animationDelay: m.delay,
            }}
          />
        </span>
      ))}
    </div>
  );
}
