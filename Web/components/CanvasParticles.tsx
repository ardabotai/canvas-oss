"use client";

import { useEffect, useRef } from "react";

// A little movement in a lot of space. Pointer input stays local; no network or authored-content access.
export function CanvasParticles() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const points = Array.from({ length: 7 }, (_, i) => ({
      x: ((i * 0.61803398875 + 0.13) % 1),
      y: ((i * 0.41421356237 + 0.17) % 1),
      phase: i * 1.9,
      size: i % 3 === 0 ? 5 : 3,
      dx: 0, dy: 0,
    }));
    let width = 0, height = 0, frame = 0, last = 0, elapsed = 0;
    let dragging = false, pointerX = 0, pointerY = 0;
    function move(event: PointerEvent) {
      if (!dragging || reduced.matches) return;
      const bounds = canvas!.getBoundingClientRect();
      pointerX = event.clientX - bounds.left;
      pointerY = event.clientY - bounds.top;
    }
    function start(event: PointerEvent) {
      if (!event.isPrimary || event.button !== 0 || reduced.matches) return;
      if ((event.target as Element | null)?.closest("a, button, summary, input, textarea, select")) return;
      dragging = true; move(event);
    }
    function release() { dragging = false; }
    function draw(delta = 0) {
      context!.clearRect(0, 0, width, height);
      for (const point of points) {
        const t = elapsed / 1000;
        const marginX = Math.min(64, width * 0.1);
        const marginY = Math.min(48, height * 0.1);
        const x = marginX + point.x * (width - marginX * 2) + Math.sin(t / 12 + point.phase) * marginX;
        const y = marginY + point.y * (height - marginY * 2) + Math.cos(t / 15 + point.phase) * marginY;
        const distance = Math.hypot(pointerX - x, pointerY - y);
        const pull = dragging ? Math.exp(-distance / 360) * 0.55 : 0;
        const ease = 1 - Math.exp(-delta / (dragging ? 1100 : 2600));
        const targetX = (pointerX - x) * pull;
        const targetY = (pointerY - y) * pull;
        point.dx += (targetX - point.dx) * ease;
        point.dy += (targetY - point.dy) * ease;
        context!.fillStyle = point.size === 5 ? "#20202099" : "#20202080";
        context!.fillRect(Math.round(x + point.dx), Math.round(y + point.dy), point.size, point.size);
      }
    }
    function tick(now: number) {
      if (last && now - last < 1000 / 30 - 0.5) { frame = requestAnimationFrame(tick); return; }
      const delta = last ? Math.min(now - last, 100) : 0;
      elapsed += delta;
      last = now;
      draw(delta);
      frame = requestAnimationFrame(tick);
    }
    function sync() {
      cancelAnimationFrame(frame);
      last = 0;
      dragging = false;
      if (reduced.matches) for (const point of points) { point.dx = 0; point.dy = 0; }
      draw();
      if (!reduced.matches && !document.hidden) frame = requestAnimationFrame(tick);
    }
    function resize() {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      width = canvas!.clientWidth;
      height = canvas!.clientHeight;
      canvas!.width = Math.round(width * ratio);
      canvas!.height = Math.round(height * ratio);
      context!.setTransform(ratio, 0, 0, ratio, 0, 0);
      draw();
    }
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    window.addEventListener("pointerdown", start, { passive: true });
    window.addEventListener("pointermove", move, { passive: true });
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", sync);
    reduced.addEventListener("change", sync);
    resize(); sync();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("pointerdown", start);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
      document.removeEventListener("visibilitychange", sync);
      reduced.removeEventListener("change", sync);
    };
  }, []);
  return <canvas ref={ref} className="canvas-particles" aria-hidden="true" />;
}
