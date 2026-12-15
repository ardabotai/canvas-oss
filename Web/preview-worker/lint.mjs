// Deterministic TV-distance layout checks for a rendered draft. `lintFrame`
// is serialized into the isolated component frame by Playwright, so it must
// stay self-contained (no imports or closures). Findings are graded:
//   error   → blocks publish_draft unless the agent supplies overrideReason
//   warning → returned for the agent's own grading, never blocks
// Thresholds are fractions of the reference (screen) height so a 1080p TV and
// a 4K TV are graded alike.
export const LINT_VERSION = 1;
export const THRESHOLDS = Object.freeze({
  // 1080p → <12 px blocks (unreadable at any couch distance), <24 px warns
  // (body text at ~3 m needs ≥ ~24 px). The blocking floor is deliberately
  // below the shipped @nova/components eyebrow labels (12 px).
  minFontError: 0.011,
  minFontWarning: 0.022,
  contrastError: 3,
  contrastWarning: 4.5,
  // SMPTE action-safe margin; text inside it may be cut by TV overscan.
  titleSafe: 0.035,
  grid: { columns: 32, rows: 18 },
  // Largest empty rectangle as a fraction of the frame.
  deadSpaceWarning: 0.3,
  // Fraction of grid cells with any ink.
  sparseWarning: 0.18,
  maxPerCode: 5,
});

export function lintFrame(options) {
  const t = options.thresholds;
  const vw = innerWidth;
  const vh = innerHeight;
  const ref = options.referenceHeight || vh;
  const findings = [];
  /** @type {Record<string, number>} */
  const counts = {};
  const add = (code, severity, detail = {}) => {
    counts[code] = (counts[code] || 0) + 1;
    if (counts[code] <= t.maxPerCode)
      findings.push({ code, severity, ...detail });
  };
  const snippet = (text) => text.trim().replace(/\s+/g, " ").slice(0, 40);
  const box = (r) => ({
    x: Math.round(r.left),
    y: Math.round(r.top),
    width: Math.round(r.width),
    height: Math.round(r.height),
  });
  const visible = (el) => {
    for (
      let node = el;
      node && node.nodeType === 1;
      node = node.parentElement
    ) {
      const cs = getComputedStyle(node);
      if (
        cs.display === "none" ||
        cs.visibility === "hidden" ||
        Number(cs.opacity) === 0
      )
        return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const parseColor = (value) => {
    const m = /rgba?\(([^)]+)\)/.exec(value || "");
    if (!m) return null;
    const parts = m[1]
      .split(/[\s,/]+/)
      .filter(Boolean)
      .map(Number);
    return {
      r: parts[0],
      g: parts[1],
      b: parts[2],
      a: parts.length > 3 ? parts[3] : 1,
    };
  };
  const over = (top, bottom) => ({
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  });
  const luminance = ({ r, g, b }) => {
    const c = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const contrast = (a, b) => {
    const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  // Effective solid background behind an element, or null when an image or
  // gradient makes it unknowable from styles alone.
  const pageBackground = parseColor(options.pageBackground) || {
    r: 8,
    g: 8,
    b: 8,
    a: 1,
  };
  const backgroundOf = (el) => {
    const layers = [];
    for (
      let node = el;
      node && node.nodeType === 1;
      node = node.parentElement
    ) {
      const cs = getComputedStyle(node);
      if (cs.backgroundImage && cs.backgroundImage !== "none") return null;
      const color = parseColor(cs.backgroundColor);
      if (color && color.a > 0) {
        layers.push(color);
        if (color.a >= 1) break;
      }
    }
    let result = pageBackground;
    for (const layer of layers.reverse()) result = over(layer, result);
    return result;
  };

  // ---- Page overflow (the sandbox clips instead of scrolling).
  const root = document.scrollingElement || document.documentElement;
  if (root.scrollWidth > vw + 1 || root.scrollHeight > vh + 1)
    add("page_overflow", "error", {
      message: `Content is ${root.scrollWidth}×${root.scrollHeight}px in a ${vw}×${vh}px frame; overflow is clipped, not scrollable.`,
    });

  // ---- Text: clipping, size, contrast, safe area.
  const ink = [];
  const walker = document.createTreeWalker(
    document.body || document.documentElement,
    NodeFilter.SHOW_TEXT,
  );
  const seen = new Set();
  let minFont = Infinity;
  let textElements = 0;
  const fullscreen = options.fullscreen;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent || !node.textContent.trim()) continue;
    const el = node.parentElement;
    if (!el || ["SCRIPT", "STYLE", "NOSCRIPT", "TITLE"].includes(el.tagName))
      continue;
    if (!visible(el)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    ink.push(r);
    const text = snippet(node.textContent);
    // Nearest ancestor (or the element itself) that visibly cuts this text.
    let clip = null;
    for (
      let a = el;
      a && a.nodeType === 1 && a !== document.body;
      a = a.parentElement
    ) {
      const acs = getComputedStyle(a);
      if (acs.overflowX === "visible" && acs.overflowY === "visible") continue;
      const ar = a.getBoundingClientRect();
      // A text Range spans the font's full ascent+descent, which exceeds a
      // tight line-height box for large numerals without any visible clip.
      const slack = Math.max(2, r.height * 0.3);
      if (
        r.left < ar.left - 2 ||
        r.right > ar.right + 2 ||
        r.top < ar.top - slack ||
        r.bottom > ar.bottom + slack
      ) {
        clip = { a, ar, cs: acs };
        break;
      }
    }
    const outside = (b) =>
      b.right > vw + 1 || b.bottom > vh + 1 || b.left < -1 || b.top < -1;
    const lineClamp = clip && clip.cs.getPropertyValue("-webkit-line-clamp");
    if (
      clip &&
      (clip.cs.textOverflow === "ellipsis" ||
        (lineClamp && lineClamp !== "none"))
    ) {
      // Deliberate ellipsis/line-clamp is readable; only its box leaving the
      // frame is an error.
      if (outside(clip.ar))
        add("offscreen_text", "error", {
          text,
          rect: box(clip.ar),
          message: "A truncated text box extends outside the frame.",
        });
      else
        add("truncated_text", "warning", {
          text,
          message: "Text is truncated (ellipsis or line clamp).",
        });
    } else if (outside(r))
      add("offscreen_text", "error", {
        text,
        rect: box(r),
        message: "Text extends outside the frame.",
      });
    else if (clip)
      add("clipped_text", "error", {
        text,
        rect: box(r),
        container: { tag: clip.a.tagName.toLowerCase(), ...box(clip.ar) },
        message: "Text is cut off by a container with hidden overflow.",
      });
    if (seen.has(el)) continue;
    seen.add(el);
    textElements++;
    const cs = getComputedStyle(el);
    const font = parseFloat(cs.fontSize);
    minFont = Math.min(minFont, font);
    if (font < ref * t.minFontError)
      add("text_too_small", "error", {
        text,
        fontPx: font,
        minPx: Math.ceil(ref * t.minFontError),
        message: "Unreadable at TV distance.",
      });
    else if (font < ref * t.minFontWarning)
      add("text_small", "warning", {
        text,
        fontPx: font,
        recommendedPx: Math.ceil(ref * t.minFontWarning),
      });
    const fg = parseColor(cs.color);
    const bg = backgroundOf(el);
    if (fg && bg) {
      const ratio = contrast(over(fg, bg), bg);
      const large = font >= ref * 0.03;
      if (ratio < t.contrastError)
        add("low_contrast", "error", {
          text,
          ratio: Math.round(ratio * 100) / 100,
          message: "Text does not stand out from its background.",
        });
      else if (ratio < t.contrastWarning && !large)
        add("low_contrast", "warning", {
          text,
          ratio: Math.round(ratio * 100) / 100,
        });
    }
    if (fullscreen) {
      const mx = vw * t.titleSafe;
      const my = vh * t.titleSafe;
      if (r.left < mx || r.top < my || r.right > vw - mx || r.bottom > vh - my)
        add("outside_title_safe", "warning", {
          text,
          message: "Text sits in the TV overscan margin.",
        });
    }
  }

  // ---- Media.
  let media = 0;
  for (const el of document.querySelectorAll(
    "img, svg, canvas, video, picture",
  )) {
    if (el.closest("svg") && el.tagName.toLowerCase() !== "svg") continue;
    if (!visible(el)) continue;
    media++;
    const r = el.getBoundingClientRect();
    ink.push(r);
    if (el.tagName === "IMG" && el.complete && el.naturalWidth === 0) {
      const src = el.currentSrc || el.getAttribute("src") || "";
      // External assets are blocked in this isolated worker; only inline
      // images are known to be broken.
      if (/^(data|blob):/.test(src) || !src)
        add("broken_image", "error", {
          rect: box(r),
          message: "Image failed to decode.",
        });
      else add("external_image_unverified", "warning", { rect: box(r) });
    }
  }
  // Small decorated boxes are ink too (bars, chips, dots); big backgrounds are not.
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    if (r.width * r.height > vw * vh * 0.05 || r.width < 2 || r.height < 2)
      continue;
    const cs = getComputedStyle(el);
    const bg = parseColor(cs.backgroundColor);
    if (
      (bg && bg.a > 0.2) ||
      (cs.backgroundImage && cs.backgroundImage !== "none") ||
      parseFloat(cs.borderTopWidth) > 0
    ) {
      if (visible(el)) ink.push(r);
    }
  }
  if (!textElements && !media)
    add("blank_render", "error", { message: "Nothing visible was rendered." });

  // ---- Density: ink coverage and largest empty rectangle on a coarse grid.
  const { columns, rows } = t.grid;
  const cells = Array.from({ length: rows }, () =>
    new Array(columns).fill(false),
  );
  const cw = vw / columns;
  const ch = vh / rows;
  for (const r of ink) {
    const x0 = Math.max(0, Math.floor(r.left / cw));
    const x1 = Math.min(columns - 1, Math.floor((r.right - 0.01) / cw));
    const y0 = Math.max(0, Math.floor(r.top / ch));
    const y1 = Math.min(rows - 1, Math.floor((r.bottom - 0.01) / ch));
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) cells[y][x] = true;
  }
  let filled = 0;
  for (const row of cells) for (const c of row) filled += c ? 1 : 0;
  const coverage = filled / (columns * rows);
  // Maximal all-empty rectangle via histogram stacks.
  const heights = new Array(columns).fill(0);
  let largest = { area: 0 };
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++)
      heights[x] = cells[y][x] ? 0 : heights[x] + 1;
    const stack = [];
    for (let x = 0; x <= columns; x++) {
      const h = x === columns ? 0 : heights[x];
      let start = x;
      while (stack.length && stack[stack.length - 1].h >= h) {
        const top = stack.pop();
        const area = top.h * (x - top.start);
        if (area > largest.area)
          largest = {
            area,
            x: top.start,
            y: y - top.h + 1,
            w: x - top.start,
            h: top.h,
          };
        start = top.start;
      }
      stack.push({ h, start });
    }
  }
  const emptyFraction = largest.area / (columns * rows);
  if (textElements + media > 0) {
    if (emptyFraction > t.deadSpaceWarning)
      add("dead_space", "warning", {
        fraction: Math.round(emptyFraction * 100) / 100,
        rect: {
          x: Math.round(largest.x * cw),
          y: Math.round(largest.y * ch),
          width: Math.round(largest.w * cw),
          height: Math.round(largest.h * ch),
        },
        message:
          "A large region is empty at TV distance; enlarge or add content.",
      });
    if (coverage < t.sparseWarning)
      add("sparse_layout", "warning", {
        coverage: Math.round(coverage * 100) / 100,
      });
  }
  return {
    findings,
    counts,
    metrics: {
      width: vw,
      height: vh,
      referenceHeight: ref,
      textElements,
      media,
      minFontPx: Number.isFinite(minFont) ? minFont : null,
      coverage: Math.round(coverage * 100) / 100,
      largestEmpty: Math.round(emptyFraction * 100) / 100,
    },
  };
}

// Merge per-frame results plus renderer diagnostics into one report.
export function summarize(frames, diagnostics = []) {
  const findings = [];
  /** @type {Record<string, number>} */
  const counts = {};
  const metrics = frames[0]?.metrics ?? null;
  for (const frame of frames) {
    findings.push(...frame.findings);
    for (const [code, n] of Object.entries(frame.counts))
      counts[code] = (counts[code] || 0) + n;
  }
  for (const d of diagnostics) {
    if (d?.level !== "error") continue;
    counts.runtime_error = (counts.runtime_error || 0) + 1;
    if (counts.runtime_error <= THRESHOLDS.maxPerCode)
      findings.push({
        code: "runtime_error",
        severity: "error",
        message: String(d.message).slice(0, 200),
      });
  }
  if (!frames.length)
    findings.push({
      code: "blank_render",
      severity: "error",
      message: "No component frame rendered.",
    });
  const errors = findings.filter((f) => f.severity === "error").length;
  return {
    version: LINT_VERSION,
    passed: errors === 0,
    errors,
    warnings: findings.length - errors,
    findings,
    counts,
    metrics,
  };
}
