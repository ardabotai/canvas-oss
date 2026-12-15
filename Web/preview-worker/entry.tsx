import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { ComponentFrame } from "../components/ComponentFrame";
import { componentSchema } from "../lib/canvas";
const job = (window as any).__novaPreview;
const initial = componentSchema.parse(job.component);
function Preview() {
  const [component, setComponent] = useState(initial);
  return (
    <ComponentFrame
      candidate={true}
      component={component}
      revision={0}
      onPaint={() => {
        (window as any).__previewReady = true;
      }}
      onError={(message) => {
        (window as any).__previewError = message;
      }}
      onDiagnostic={(level, message) => {
        const list = (window as any).__previewDiagnostics;
        if (list.length < 30) list.push({ level, message });
      }}
      onSave={(value, expected) => {
        if (expected !== component.stateRevision) throw Error("State conflict");
        setComponent({
          ...component,
          state: value,
          stateRevision: expected + 1,
        });
        return expected + 1;
      }}
      onNavigate={() => {}}
      onFullscreen={() => {}}
    />
  );
}
(window as any).__previewDiagnostics = [];
createRoot(document.getElementById("root")!).render(<Preview />);
