// Optional quality evaluation of agent-authored source files.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderPreview } from "../preview-worker/render.mjs";

const enabled = process.env.NOVA_COMPONENT_EVAL === "1";
const out = process.env.NOVA_COMPONENT_EVAL_OUT;
const candidatesDir = process.env.NOVA_COMPONENT_CANDIDATES;
// A 4K TV browser runs at devicePixelRatio 2 (1920×1080 CSS px); Cast
// Streaming captures 1920×1080. CSS-px sizes are what viewers read.
export const displays = {
  "1080p": {
    container: { width: 1920, height: 1080 },
    viewport: { width: 1920, height: 1080 },
  },
  "4k": {
    container: { width: 1920, height: 1080 },
    viewport: { width: 1920, height: 1080 },
    devicePixelRatio: 2,
  },
  "720p": {
    container: { width: 1280, height: 720 },
    viewport: { width: 1280, height: 720 },
  },
  half: {
    container: { width: 960, height: 1080 },
    viewport: { width: 1920, height: 1080 },
  },
  quarter: {
    container: { width: 960, height: 540 },
    viewport: { width: 1920, height: 1080 },
  },
} as const;

type Row = {
  id: string;
  display: string;
  passed: boolean;
  errors: number;
  warnings: number;
  codes: Record<string, number>;
  findings?: unknown[];
};

async function score(
  id: string,
  component: any,
  displayName: keyof typeof displays,
): Promise<Row> {
  const display = { devicePixelRatio: 1, ...displays[displayName] };
  try {
    const result = await renderPreview({ component, display });
    if (out)
      await writeFile(
        path.join(out, `${id}@${displayName}.png`),
        Buffer.from(result.image, "base64"),
      );
    const lint = result.lint;
    return {
      id,
      display: displayName,
      passed: lint.passed,
      errors: lint.errors,
      warnings: lint.warnings,
      codes: lint.counts,
      findings: lint.passed
        ? undefined
        : lint.findings.filter((f: any) => f.severity === "error"),
    };
  } catch {
    return {
      id,
      display: displayName,
      passed: false,
      errors: 1,
      warnings: 0,
      codes: { isolated_render_failed: 1 },
    };
  }
}

function summarize(rows: Row[]) {
  const codes: Record<string, number> = {};
  for (const row of rows)
    for (const [code, n] of Object.entries(row.codes))
      codes[code] = (codes[code] || 0) + n;
  return {
    total: rows.length,
    passed: rows.filter((r) => r.passed).length,
    passRate: rows.length
      ? Math.round((rows.filter((r) => r.passed).length / rows.length) * 1000) /
        1000
      : 0,
    meanWarnings: rows.length
      ? Math.round(
          (rows.reduce((n, r) => n + r.warnings, 0) / rows.length) * 100,
        ) / 100
      : 0,
    codes,
  };
}

describe.skipIf(!enabled)("component eval", () => {
  it("scores agent-authored candidates across chosen display sizes", async () => {
    if (out) await mkdir(out, { recursive: true });
    let candidates;
    if (candidatesDir) {
      const crows: Row[] = [];
      for (const file of (await readdir(candidatesDir))
        .filter((f) => f.endsWith(".json"))
        .sort()) {
        const c = JSON.parse(
          await readFile(path.join(candidatesDir, file), "utf8"),
        );
        const layout = (
          c.layout in displays ? c.layout : "1080p"
        ) as keyof typeof displays;
        crows.push(
          await score(
            `candidate.${c.id || file}`,
            {
              id: randomUUID(),
              title: c.id || file,
              version: 1,
              format: c.format || "react",
              source: c.source,
              state: {},
              stateRevision: 0,
              data: c.data || {},
            },
            layout,
          ),
        );
      }
      candidates = { summary: summarize(crows), rows: crows };
    }
    const report = {
      generatedAt: new Date().toISOString(),
      candidates,
    };
    if (out)
      await writeFile(
        path.join(out, "report.json"),
        JSON.stringify(report, null, 2),
      );
    console.log(
      JSON.stringify(
        { candidates: candidates?.summary },
        null,
        2,
      ),
    );
    expect(candidates?.rows.filter((row) => !row.passed) ?? []).toEqual([]);
  }, 1_800_000);
});
