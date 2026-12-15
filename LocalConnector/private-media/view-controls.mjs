// Runs only in the owner's private page. Transforming screenshots never changes the host.
export function installPrivateView({
  screen,
  viewport,
  status,
  input,
  generation,
  enabled,
}) {
  let scale = 1,
    x = 0,
    y = 0,
    gesture = null,
    blocked = false;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const size = () => viewport.getBoundingClientRect();
  let pendingFrame = 0,
    bounds,
    baseWidth = 1,
    baseHeight = 1,
    sourceWidth = 960,
    sourceHeight = 540;
  const measure = () => (bounds = size());
  function constrain() {
    const r = bounds || measure();
    const w = baseWidth * scale,
      h = baseHeight * scale;
    x = w <= r.width ? (r.width - w) / 2 : clamp(x, r.width - w, 0);
    y = h <= r.height ? (r.height - h) / 2 : clamp(y, r.height - h, 0);
  }
  function render() {
    pendingFrame = 0;
    screen.style.transform =
      "translate3d(" + x + "px," + y + "px,0) scale(" + scale + ")";
    viewport.dataset.zoom = String(scale);
  }
  function paint() {
    constrain();
    if (!pendingFrame) pendingFrame = requestAnimationFrame(render);
  }
  function flush() {
    if (pendingFrame) {
      cancelAnimationFrame(pendingFrame);
      render();
    }
  }
  function announce() {
    status.textContent = "View " + Math.round(scale * 100) + "%";
  }
  function cancel() {
    gesture = null;
    blocked = false;
    flush();
    announce();
  }
  function layout(preserve = true) {
    const u =
      preserve && bounds ? (bounds.width / 2 - x) / (baseWidth * scale) : 0.5;
    const v =
      preserve && bounds ? (bounds.height / 2 - y) / (baseHeight * scale) : 0.5;
    if (pendingFrame) cancelAnimationFrame(pendingFrame);
    pendingFrame = 0;
    gesture = null;
    blocked = false;
    const r = measure();
    sourceWidth = screen.naturalWidth || 960;
    sourceHeight = screen.naturalHeight || 540;
    baseWidth = Math.max(
      1,
      Math.min(r.width, (r.height * sourceWidth) / sourceHeight),
    );
    baseHeight = (baseWidth * sourceHeight) / sourceWidth;
    screen.style.width = baseWidth + "px";
    screen.style.height = baseHeight + "px";
    x = r.width / 2 - u * baseWidth * scale;
    y = r.height / 2 - v * baseHeight * scale;
    constrain();
    render();
    announce();
  }
  function reset() {
    scale = 1;
    layout(false);
  }
  function begin(t) {
    if (!enabled()) return;
    measure();
    gesture = {
      kind: "single",
      id: t.identifier,
      sx: t.clientX,
      sy: t.clientY,
      x,
      y,
      moved: false,
      generation: generation(),
    };
  }
  function move(t) {
    if (!gesture || gesture.kind !== "single" || gesture.id !== t.identifier)
      return;
    const dx = t.clientX - gesture.sx,
      dy = t.clientY - gesture.sy;
    if (Math.hypot(dx, dy) > (scale > 1 ? 3 : 12)) gesture.moved = true;
    if (scale > 1 && gesture.moved) {
      x = gesture.x + dx;
      y = gesture.y + dy;
      paint();
    }
  }
  function end(t) {
    const g = gesture;
    gesture = null;
    flush();
    announce();
    if (
      !g ||
      g.kind !== "single" ||
      g.id !== t.identifier ||
      g.generation !== generation() ||
      !enabled()
    )
      return;
    const dx = t.clientX - g.sx,
      dy = t.clientY - g.sy;
    if (g.moved || Math.hypot(dx, dy) > 12) {
      if (scale === 1 && Math.abs(dy) > 15)
        input({
          action: "scroll",
          delta: clamp((-dy * sourceHeight) / baseHeight, -1080, 1080),
        });
      return;
    }
    const r = screen.getBoundingClientRect();
    if (
      t.clientX < r.left ||
      t.clientX > r.right ||
      t.clientY < r.top ||
      t.clientY > r.bottom
    )
      return;
    input({
      action: "tap",
      x: clamp((t.clientX - r.left) / r.width, 0, 1),
      y: clamp((t.clientY - r.top) / r.height, 0, 1),
    });
  }
  const pair = (touches) => {
    const a = touches[0],
      b = touches[1];
    return {
      cx: (a.clientX + b.clientX) / 2,
      cy: (a.clientY + b.clientY) / 2,
      distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    };
  };
  viewport.addEventListener(
    "touchstart",
    (e) => {
      e.preventDefault();
      if (!enabled()) return;
      if (e.touches.length >= 2) {
        blocked = true;
        if (e.touches.length !== 2) {
          gesture = null;
          return;
        }
        const p = pair(e.touches);
        measure();
        gesture = {
          kind: "pinch",
          distance: Math.max(1, p.distance),
          cx: p.cx,
          cy: p.cy,
          generation: generation(),
        };
      } else if (!blocked) begin(e.touches[0]);
    },
    { passive: false },
  );
  viewport.addEventListener(
    "touchmove",
    (e) => {
      e.preventDefault();
      if (!gesture || gesture.generation !== generation()) {
        gesture = null;
        return;
      }
      if (gesture.kind === "pinch" && e.touches.length === 2) {
        const p = pair(e.touches),
          r = bounds;
        const ax = (gesture.cx - r.left - x) / scale;
        const ay = (gesture.cy - r.top - y) / scale;
        scale = clamp((scale * p.distance) / gesture.distance, 1, 4);
        x = p.cx - r.left - ax * scale;
        y = p.cy - r.top - ay * scale;
        gesture.cx = p.cx;
        gesture.cy = p.cy;
        gesture.distance = Math.max(1, p.distance);
        paint();
      } else if (e.touches.length === 1) move(e.touches[0]);
    },
    { passive: false },
  );
  viewport.addEventListener(
    "touchend",
    (e) => {
      e.preventDefault();
      if (blocked) {
        gesture = null;
        if (e.touches.length === 1 && scale > 1) begin(e.touches[0]);
        if (e.touches.length === 0) {
          blocked = false;
          flush();
          announce();
        }
        // A remaining finger can pan but can never turn into a host tap/scroll.
        return;
      }
      if (e.changedTouches[0]) end(e.changedTouches[0]);
    },
    { passive: false },
  );
  viewport.addEventListener("touchcancel", cancel);
  viewport.onpointerdown = (e) => {
    if (e.pointerType === "touch") return;
    e.preventDefault();
    begin({
      ...e,
      identifier: e.pointerId,
      clientX: e.clientX,
      clientY: e.clientY,
    });
    viewport.setPointerCapture(e.pointerId);
  };
  viewport.onpointermove = (e) => {
    if (e.pointerType !== "touch")
      move({ identifier: e.pointerId, clientX: e.clientX, clientY: e.clientY });
  };
  viewport.onpointerup = (e) => {
    if (e.pointerType !== "touch")
      end({ identifier: e.pointerId, clientX: e.clientX, clientY: e.clientY });
  };
  viewport.onpointercancel = viewport.onlostpointercapture = (e) => {
    if (e.pointerType !== "touch") cancel();
  };
  viewport.onkeydown = (e) => {
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key))
      return;
    e.preventDefault();
    if (scale > 1) {
      x += e.key === "ArrowLeft" ? 60 : e.key === "ArrowRight" ? -60 : 0;
      y += e.key === "ArrowUp" ? 60 : e.key === "ArrowDown" ? -60 : 0;
      measure();
      paint();
    } else if (enabled() && ["ArrowUp", "ArrowDown"].includes(e.key))
      input({ action: "scroll", delta: e.key === "ArrowUp" ? -300 : 300 });
  };
  screen.ondragstart = () => false;
  window.addEventListener("blur", cancel);
  new ResizeObserver(() => layout(true)).observe(viewport);
  screen.addEventListener("load", () => {
    if (
      screen.naturalWidth !== sourceWidth ||
      screen.naturalHeight !== sourceHeight
    )
      layout(true);
  });
  // The visible browser area shrinks for keyboard/browser chrome; no orientation lock.
  let visibleOrigin;
  function visibleArea() {
    const v = window.visualViewport;
    const origin = [v?.pageLeft ?? scrollX, v?.pageTop ?? scrollY];
    const moved =
      visibleOrigin &&
      (origin[0] !== visibleOrigin[0] || origin[1] !== visibleOrigin[1]);
    document.documentElement.dataset.compact = String(
      (v?.height || innerHeight) < 360,
    );
    document.documentElement.style.setProperty(
      "--app-height",
      (v?.height || innerHeight) + "px",
    );
    document.documentElement.style.setProperty(
      "--app-width",
      (v?.width || innerWidth) + "px",
    );
    document.documentElement.style.setProperty(
      "--app-left",
      (v?.pageLeft ?? scrollX) + "px",
    );
    document.documentElement.style.setProperty(
      "--app-top",
      (v?.pageTop ?? scrollY) + "px",
    );
    visibleOrigin = origin;
    // Origin-only keyboard/browser panning does not trigger ResizeObserver.
    if (moved) layout(true);
  }
  window.visualViewport?.addEventListener("resize", visibleArea);
  window.visualViewport?.addEventListener("scroll", visibleArea);
  window.addEventListener("resize", visibleArea);
  window.addEventListener("scroll", visibleArea, { passive: true });
  visibleArea();
  return { reset, busy: () => Boolean(gesture) || blocked };
}
