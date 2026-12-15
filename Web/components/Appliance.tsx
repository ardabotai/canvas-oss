"use client";

import { useCallback } from "react";
import { Nova } from "@/components/Nova";
import { admitApplianceOwner } from "@/lib/appliance-admit";

export function Appliance() {
  const authorizeOwner = useCallback(
    (signal: AbortSignal) => admitApplianceOwner(signal),
    [],
  );
  return (
    <Nova
      persistentDevice
      authorizeOwner={authorizeOwner}
      firstInstruction="photograph this screen. send it to your agent."
    />
  );
}
