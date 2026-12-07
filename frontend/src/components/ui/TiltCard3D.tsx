import { useEffect, useState, type PointerEvent, type ReactNode } from 'react';
import { motion, useMotionTemplate, useMotionValue, useSpring } from 'framer-motion';

interface TiltCard3DProps {
  children: ReactNode;
  className?: string;
  maxTiltDeg?: number;
}

export const TiltCard3D = ({
  children,
  className = '',
  maxTiltDeg = 4,
}: TiltCard3DProps) => {
  const [tiltEnabled, setTiltEnabled] = useState<boolean>(false);

  const rawRotateX = useMotionValue(0);
  const rawRotateY = useMotionValue(0);
  const glowX = useMotionValue(50);
  const glowY = useMotionValue(50);
  const glowOpacity = useMotionValue(0);

  const rotateX = useSpring(rawRotateX, { stiffness: 220, damping: 24, mass: 0.5 });
  const rotateY = useSpring(rawRotateY, { stiffness: 220, damping: 24, mass: 0.5 });
  const smoothGlowOpacity = useSpring(glowOpacity, { stiffness: 180, damping: 26 });

  const radialGlow = useMotionTemplate`radial-gradient(480px circle at ${glowX}% ${glowY}%, rgba(0, 255, 157, 0.08), transparent 70%)`;

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;

    const pointerQuery = window.matchMedia('(hover: hover) and (pointer: fine)');
    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

    const evaluate = () => {
      setTiltEnabled(pointerQuery.matches && !motionQuery.matches);
    };

    evaluate();
    pointerQuery.addEventListener('change', evaluate);
    motionQuery.addEventListener('change', evaluate);

    return () => {
      pointerQuery.removeEventListener('change', evaluate);
      motionQuery.removeEventListener('change', evaluate);
    };
  }, []);

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!tiltEnabled) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const relX = (e.clientX - rect.left) / rect.width;
    const relY = (e.clientY - rect.top) / rect.height;

    const clampedX = Math.max(0, Math.min(1, relX));
    const clampedY = Math.max(0, Math.min(1, relY));

    rawRotateY.set((clampedX - 0.5) * 2 * maxTiltDeg);
    rawRotateX.set((0.5 - clampedY) * 2 * maxTiltDeg);
    glowX.set(clampedX * 100);
    glowY.set(clampedY * 100);
    glowOpacity.set(1);
  };

  const handlePointerLeave = () => {
    rawRotateX.set(0);
    rawRotateY.set(0);
    glowOpacity.set(0);
  };

  return (
    <div style={{ perspective: '1100px' }} className="w-full">
      <motion.div
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        style={
          tiltEnabled
            ? {
                rotateX,
                rotateY,
                transformStyle: 'preserve-3d',
              }
            : undefined
        }
        className={`relative glass-panel ${className}`}
      >
        {tiltEnabled && (
          <motion.div
            aria-hidden="true"
            style={{
              backgroundImage: radialGlow,
              opacity: smoothGlowOpacity,
            }}
            className="pointer-events-none absolute inset-0 rounded-[inherit] z-0"
          />
        )}
        <div className="relative z-10">{children}</div>
      </motion.div>
    </div>
  );
};
