// Synthetic local fixture for the actual ComponentFrame; no connection service.
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { ComponentFrame } from "../components/ComponentFrame";
import type { Component } from "../lib/canvas";
const source =
  '<h1>Daily board</h1><label>Keep my input <input aria-label="Keep my input"></label><div data-nova-slot="chart" style="position:absolute;left:5%;top:30%;width:90%;height:60%;border:1px solid #444"><h2>Original chart</h2></div>';
const parent: Component = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Daily board",
  format: "html",
  source,
  data: {},
  state: {},
  stateRevision: 0,
  version: 1,
};
function App() {
  const [c, setC] = useState(parent),
    [revision, setRevision] = useState(1),
    [status, setStatus] = useState("Loading board…");
  function publish() {
    setC({
      ...c,
      slots: {
        chart: {
          id: "22222222-2222-4222-8222-222222222222",
          title: "Rain chart",
          format: "html",
          source:
            '<h2>Rain in millimetres</h2><p id="amount"></p><script>function draw(){document.querySelector("#amount").textContent=nova.getData().amount+" mm"}draw();addEventListener("nova:data",draw)</script>',
          data: { amount: 7 },
          version: 2,
        },
      },
    });
    setRevision(revision + 1);
  }
  function update() {
    if (!c.slots) return;
    setC({
      ...c,
      slots: { chart: { ...c.slots.chart, data: { amount: 12 } } },
    });
    setRevision(revision + 1);
  }
  function save() {
    localStorage.setItem("nova.appliance.nova.tab", "fixture");
    localStorage.setItem(
      "nova.canvas.v2.fixture",
      JSON.stringify({
        version: 2,
        revision,
        focusedID: c.id,
        components: [c],
        savedAt: Date.now(),
      }),
    );
    location.href = "/appliance";
  }
  return (
    <>
      <nav>
        <button onClick={publish}>Publish chart</button>
        <button onClick={update}>Update data</button>
        <button onClick={save}>Open saved offline board</button>
        <span role="status">{status}</span>
      </nav>
      <div className="stage">
        <ComponentFrame
          component={c}
          revision={revision}
          onPaint={(r) => setStatus("Painted revision " + r)}
          onError={setStatus}
          onSave={() => {
            const hook = (
              window as typeof window & {
                __fixtureSave?: () => Promise<number>;
              }
            ).__fixtureSave;
            return hook ? hook() : 0;
          }}
          onNavigate={() => {}}
          onFullscreen={() => {}}
        />
      </div>
    </>
  );
}
createRoot(document.getElementById("app")!).render(<App />);
