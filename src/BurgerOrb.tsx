import type { CSSProperties } from 'react';

const bars = [4, 6, 8, 5, 12, 8, 17, 10, 22, 14, 26, 14, 22, 10, 17, 8, 12, 5, 8, 6, 4];

export function BurgerFace({ className = '' }: { className?: string }) {
  return (
    <span className={`burger-face ${className}`} aria-hidden="true">
      <span className="burger-face__eye burger-face__eye--left" />
      <span className="burger-face__eye burger-face__eye--right" />
      <span className="burger-face__cheek burger-face__cheek--left" />
      <span className="burger-face__cheek burger-face__cheek--right" />
      <span className="burger-face__smile" />
    </span>
  );
}

interface OrbProps {
  label: string;
  onClick: () => void;
  busy: boolean;
  listening: boolean;
}

export function BurgerOrb({ label, onClick, busy, listening }: OrbProps) {
  return (
    <div className="orb-stage">
      <div className="orbit orbit--ticks" aria-hidden="true" />
      <div className="orbit orbit--outer" aria-hidden="true" />
      <div className="orbit orbit--middle" aria-hidden="true" />
      <div className="orbit orbit--inner" aria-hidden="true" />
      <div className="orbit orbit--satellite" aria-hidden="true" />
      <span className="orb-stage__marker orb-stage__marker--left" aria-hidden="true" />
      <span className="orb-stage__marker orb-stage__marker--right" aria-hidden="true" />
      <button
        type="button"
        className="orb-button"
        aria-label={label}
        aria-pressed={listening}
        title={label}
        onClick={onClick}
        disabled={busy}
      >
        <BurgerFace className="burger-face--orb" />
      </button>
    </div>
  );
}

export function Waveform() {
  return (
    <div className="waveform" aria-hidden="true">
      {bars.map((height, index) => (
        <span
          key={index}
          style={{ '--height': `${height}px`, '--phase': `${index * -52}ms` } as CSSProperties}
        />
      ))}
    </div>
  );
}
