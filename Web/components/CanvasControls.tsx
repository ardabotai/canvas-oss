"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";

export function CanvasControls({
  collapsed,
  keepOpen,
  children,
}: {
  collapsed: boolean;
  keepOpen: boolean;
  children: ReactNode;
}) {
  const [revealed, setRevealed] = useState(false);
  const hovering = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const hideLater = (delay: number) => {
    clear();
    timer.current = setTimeout(() => setRevealed(false), delay);
  };
  useEffect(() => {
    clear();
    setRevealed(false);
    return clear;
  }, [collapsed]);
  return (
    <div
      className={`controls-dock ${collapsed ? "collapsible" : ""} ${revealed || keepOpen ? "revealed" : ""}`}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") {
          hovering.current = true;
          clear();
          setRevealed(true);
        }
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") {
          hovering.current = false;
          hideLater(300);
        }
      }}
      onPointerDown={(event) => {
        if (event.pointerType === "touch") {
          setRevealed(true);
          hideLater(3000);
        }
      }}
    >
      {collapsed && (
        <button
          className="controls-edge"
          aria-label="Show canvas controls"
          onClick={() => {
            setRevealed(true);
            if (hovering.current) clear();
            else hideLater(3000);
          }}
        >
          <span aria-hidden="true" />
        </button>
      )}
      {children}
    </div>
  );
}
