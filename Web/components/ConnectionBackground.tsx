"use client";

import { useEffect, useRef } from "react";
import { captureMotionEnabled } from "@/lib/display-idle";

const spacing = 32;
const frameInterval = 1000 / 30;

/** Decorative local motion only; never participates in canvas/provider updates. */
export function ConnectionBackground({ keepAlive = false }: { keepAlive?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;

    const grid = document.createElement("canvas");
    const gridContext = grid.getContext("2d");
    if (!gridContext) return;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let width = 0;
    let height = 0;
    let ratio = 1;
    let frame = 0;
    let previous = 0;
    let elapsed = 0;

    // Keep the instruction, QR and copy link on a quieter part of the field.
    const strength = (x: number, y: number) => {
      const distance = Math.hypot(
        (x - width / 2) / Math.min(width * 0.45, 420),
        (y - height * 0.46) / (height * 0.5),
      );
      const center = width < 520 ? 0.55 : 0.45;
      return center + (1 - center) * Math.min(1, distance * distance);
    };
    const draw = () => {
      context.clearRect(0, 0, width, height);
      context.drawImage(grid, 0, 0, width, height);
      if (
        !captureMotionEnabled({
          reducedMotion: motion.matches,
          documentHidden: false,
          keepAlive,
        })
      )
        return;

      const columns = Math.floor(width / spacing);
      const rows = Math.floor(height / spacing);
      const count = width < 520 ? 2 : 3;
      for (let i = 0; i < count; i++) {
        // Staggered, short right-angle journeys on the same dot lattice.
        const phase = (elapsed / (11000 + i * 1900) + i * 0.37) % 1;
        const fade = Math.sin(Math.PI * phase) ** 2;
        const startX = Math.round(columns * [0.12, 0.86, 0.72][i]);
        const startY = Math.round(rows * [0.76, 0.2, 0.84][i]);
        const direction = i === 1 ? -1 : 1;
        const point = (progress: number) => {
          const steps = progress * 4;
          return {
            x:
              spacing / 2 + (startX + direction * Math.min(steps, 2)) * spacing,
            y: spacing / 2 + (startY - Math.max(0, steps - 2)) * spacing,
          };
        };
        // A soft taper instead of a glowing beam; never more than three trails.
        for (let segment = 0; segment < 18; segment++) {
          const p = phase - segment * 0.009;
          if (p <= 0) break;
          const a = point(p);
          const b = point(Math.max(0, p - 0.009));
          const opacity =
            (width < 520 ? 0.34 : 0.28) *
            fade *
            (1 - segment / 18) ** 2 *
            strength(a.x, a.y);
          context.strokeStyle = `rgba(255,255,255,${opacity})`;
          context.lineWidth = 1;
          context.beginPath();
          context.moveTo(a.x, a.y);
          context.lineTo(b.x, b.y);
          context.stroke();
        }
        const head = point(phase);
        context.fillStyle = `rgba(255,255,255,${(width < 520 ? 0.5 : 0.42) * fade * strength(head.x, head.y)})`;
        context.beginPath();
        context.arc(head.x, head.y, 1.25, 0, Math.PI * 2);
        context.fill();
      }
    };
    const tick = (now: number) => {
      if (now - previous >= frameInterval) {
        if (previous) elapsed += Math.min(now - previous, 100);
        previous = now;
        draw();
      }
      frame = requestAnimationFrame(tick);
    };
    const syncMotion = () => {
      cancelAnimationFrame(frame);
      previous = 0;
      draw();
      if (
        captureMotionEnabled({
          reducedMotion: motion.matches,
          documentHidden: document.hidden,
          keepAlive,
        })
      )
        frame = requestAnimationFrame(tick);
    };
    const resize = () => {
      const bounds = canvas.getBoundingClientRect();
      width = bounds.width;
      height = bounds.height;
      ratio = Math.min(devicePixelRatio || 1, 2);
      canvas.width = grid.width = Math.round(width * ratio);
      canvas.height = grid.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      gridContext.setTransform(ratio, 0, 0, ratio, 0, 0);
      for (let y = spacing / 2; y < height; y += spacing) {
        for (let x = spacing / 2; x < width; x += spacing) {
          // Tiny low-alpha dots disappear easily on phone displays.
          gridContext.fillStyle = `rgba(255,255,255,${(width < 520 ? 0.24 : 0.18) * strength(x, y)})`;
          gridContext.beginPath();
          gridContext.arc(x, y, width < 520 ? 1.05 : 0.95, 0, Math.PI * 2);
          gridContext.fill();
        }
      }
      syncMotion();
    };

    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    motion.addEventListener("change", syncMotion);
    document.addEventListener("visibilitychange", syncMotion);
    resize();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      motion.removeEventListener("change", syncMotion);
      document.removeEventListener("visibilitychange", syncMotion);
    };
  }, [keepAlive]);

  return (
    <canvas ref={ref} className="connection-background" aria-hidden="true" />
  );
}
