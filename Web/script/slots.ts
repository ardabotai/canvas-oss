export function installSlotLayout(
  report: (slots: unknown[]) => void,
  active: () => string[],
) {
  const measure = () => {
    const slots: unknown[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      "[data-nova-slot]",
    )) {
      if (slots.length === 8) break;
      const composed = active().includes(el.dataset.novaSlot || "");
      if (composed) {
        el.setAttribute("inert", "");
        el.setAttribute("aria-hidden", "true");
        el.dataset.novaComposed = "true";
      } else if (el.dataset.novaComposed) {
        el.removeAttribute("inert");
        el.removeAttribute("aria-hidden");
        delete el.dataset.novaComposed;
      }
      const r = el.getBoundingClientRect();
      let visible = true;
      for (let p: HTMLElement | null = el; p; p = p.parentElement) {
        const s = getComputedStyle(p);
        if (
          s.display === "none" ||
          s.visibility !== "visible" ||
          Number(s.opacity) === 0
        )
          visible = false;
      }
      if (visible && r.width > 0 && r.height > 0)
        slots.push({
          name: el.dataset.novaSlot,
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
        });
    }
    report(slots);
  };
  setInterval(measure, 200);
  window.addEventListener("resize", measure);
}
