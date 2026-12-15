"use client";
import { awaitRecovery, type RecoveryHost } from "../lib/recovery-startup";
import { createWorkspaceCommitter } from "../lib/workspace-commit";
import { recoverWorkspace, recoveryMetadata } from "../lib/recovery";
import {
  componentActions,
  componentActionScript,
} from "../control/component-actions.ts";
import {
  useCallback,
  useMemo,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Diagnostics } from "@/lib/diagnostics";
import {
  pairingFromOwnerSession,
  publishedOwnerPairing,
  watchCastAuthorize,
} from "@/lib/cast";
import QRCode from "qrcode";
import { browserProof } from "@/lib/browser-proof";
import { DRAFT_TTL, draftSummary, sameTarget, type Draft } from "@/lib/drafts";
import { readDisplay } from "@/lib/display";
import { isDisplayCanvas, SCREEN_CORNER_IDLE_MS } from "@/lib/display-idle";
import { isFullscreenShortcut } from "@/lib/fullscreen-shortcut";
import { useDisplayIdle } from "@/lib/use-display-idle";
import { useFullscreen } from "@/lib/use-fullscreen";
import { usePWA } from "@/lib/use-pwa";
import { ComponentFrame, type FrameHandle } from "./ComponentFrame";
import { useRendering } from "./useRendering";
import { Cube } from "./Cube";
import { CanvasControls } from "./CanvasControls";
import { ConnectionBackground } from "./ConnectionBackground";
import { CanvasParticles } from "./CanvasParticles";
import {
  emptyWorkspace,
  parseWorkspace,
  replaceComponent,
  applyComponentData,
  validateComponent,
  type Workspace,
  type Component,
  type JSONObject,
} from "@/lib/canvas";
import {
  componentAsSlot,
  getSlot,
  putSlot,
  setSlotData,
  slotAsComponent,
  slotSummaries,
} from "@/lib/slots";
import { parseCommand } from "@/control/commands.mjs";
const instructions = [
  "open fullscreen (f).",
  "photograph this qr. send it to your agent.",
];

const error = (code: string, message: string) =>
  Object.assign(Error(message), { code });
const nextPaint = () =>
  new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    if (typeof requestAnimationFrame === "function")
      requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, 50);
  });
// Human-readable pairing code with a live rotation countdown. Chunked in
// groups of four so a photo transcription is easy to verify against
// /control/pairing_status before spending the one-time claim.
function PairCode({ link, expiresAt }: { link: string; expiresAt: number }) {
  const code = link.split("#")[1] ?? "";
  const chunked = code.replace(/(.{4})/g, "$1 ").trim();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const remaining = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const mm = Math.floor(remaining / 60);
  const ss = String(remaining % 60).padStart(2, "0");
  return (
    <>
      <p className="pair-code" aria-label="Pairing code">
        {chunked}
      </p>
      <p className="pair-countdown" role="timer">
        {remaining > 0 ? `new code in ${mm}:${ss}` : "new code…"}
      </p>
    </>
  );
}
export function Nova({
  firstInstruction,
  authorizeOwner,
  onPairingChange,
  receiver = false,
  persistentDevice = false,
}: {
  firstInstruction?: ReactNode;
  authorizeOwner?: (signal: AbortSignal) => Promise<string>;
  onPairingChange?: (
    pair: { link: string; expiresAt: number } | null,
    status: string,
  ) => void;
  receiver?: boolean;
  persistentDevice?: boolean;
}) {
  // Explicit appliance route only. Normal tabs retain independent session storage.
  const session = useMemo(
    () => ({
      getItem: (key: string) =>
        persistentDevice
          ? localStorage.getItem(`nova.appliance.${key}`)
          : sessionStorage.getItem(key),
      setItem: (key: string, value: string) =>
        persistentDevice
          ? localStorage.setItem(`nova.appliance.${key}`, value)
          : sessionStorage.setItem(key, value),
      removeItem: (key: string) =>
        persistentDevice
          ? localStorage.removeItem(`nova.appliance.${key}`)
          : sessionStorage.removeItem(key),
    }),
    [persistentDevice],
  );
  const canvasIdentity = useRef<string>(crypto.randomUUID());
  const hostLease = useRef<string | null>(null);
  const diagnostics = useRef(new Diagnostics());
  const [workspace, setWorkspace] = useState<Workspace>(emptyWorkspace),
    work = useRef(workspace);
  const recoveredVersions = useRef(new Map<string, number>());
  const recoveredSavedAt = useRef<number | undefined>(undefined);
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const storeDraft = useCallback((value: Draft | null) => {
    draftRef.current = value;
    setDraft(value);
  }, []);
  useEffect(() => {
    if (!draft) return;
    const timer = setTimeout(
      () => {
        storeDraft(null);
        setAgentActivity(false);
        setNotice(
          "Your agent’s preview expired. Ask it to prepare a new draft.",
        );
      },
      Math.max(0, draft.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [draft]);
  const [candidate, setCandidate] = useState<Component | null>(null),
    [busy, setBusy] = useState(false),
    busyRef = useRef(false);
  const [status, setStatus] = useState<
    "Connecting" | "Connected" | "Disconnected"
  >("Connecting");
  const [pair, setPair] = useState<{
      link: string;
      qr: string;
      minQrSize: number;
      expiresAt: number;
    } | null>(null),
    [pairingMode, setPairing] = useState(true),
    [expandedPair, setExpandedPair] = useState(false),
    [agentName, setAgentName] = useState("");
  const showPair = pairingMode && (!workspace.components.length || expandedPair);
  useEffect(() => {
    onPairingChange?.(
      pair ? { link: pair.link, expiresAt: pair.expiresAt } : null,
      status,
    );
  }, [pair, status, onPairingChange]);
  const [menu, setMenu] = useState(false),
    [overview, setOverview] = useState(false),
    [notice, setNotice] = useState(""),
    [copied, setCopied] = useState(false),
    [frameEpoch, setFrameEpoch] = useState(0);
  const fullscreen = useFullscreen(setNotice);
  const pwa = usePWA(setNotice);
  const [loaded, setLoaded] = useState(false);
  const initialized = useRef(false);
  const [agentWorking, setAgentWorking] = useState(false);
  const { idle: cornerIdle, reset: resetCorner } = useDisplayIdle(
    true,
    SCREEN_CORNER_IDLE_MS,
    ".corner-pair",
  );
  const [activityFading, setActivityFading] = useState(false);
  const activityExpiry = useRef<number | null>(null);
  const activityTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setAgentActivity = useCallback((building: boolean, fade = false) => {
    if (activityTimer.current) clearTimeout(activityTimer.current);
    activityTimer.current = null;
    activityExpiry.current = building ? Date.now() + 120000 : null;
    setAgentWorking(building);
    setActivityFading(!building && fade);
    if (!building && fade)
      activityTimer.current = setTimeout(() => {
        activityTimer.current = null;
        setActivityFading(false);
      }, 220);
    if (building)
      activityTimer.current = setTimeout(() => {
        activityTimer.current = null;
        activityExpiry.current = null;
        setAgentWorking(false);
        setNotice("Your agent has not finished yet. Ask it to continue.");
      }, 120000);
  }, []);
  const owner = useRef(""),
    connectionAbort = useRef<AbortController | null>(null),
    socket = useRef<WebSocket | null>(null),
    storageKey = useRef(""),
    frame = useRef<FrameHandle>(null),
    canvasContainer = useRef<HTMLDivElement>(null),
    file = useRef<HTMLInputElement>(null),
    generation = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryDelay = useRef(500);
  const rendered = useRef<{
    componentID: string | null;
    revision: number;
    status: string;
    error?: string;
  }>({ componentID: null, revision: 0, status: "empty" });
  const paintWait = useRef<{
    revision: number;
    resolve: () => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const uncertainScript = useRef(false);
  const committer = useRef<ReturnType<typeof createWorkspaceCommitter> | null>(
    null,
  );
  if (!committer.current)
    committer.current = createWorkspaceCommitter({
      current: () => work.current,
      persistBrowser: (w) =>
        localStorage.setItem(storageKey.current, JSON.stringify(w)),
      persistHost: () =>
        (
          window as typeof window & {
            __novaRecoveryCommit?: (workspace: Workspace) => Promise<void>;
          }
        ).__novaRecoveryCommit,
      publish: (w) => {
        work.current = w;
        setWorkspace(w);
      },
    });
  const commit = useCallback((w: Workspace) => {
    if (!initialized.current)
      return Promise.reject(
        error(
          "recovery_unavailable",
          "Wait for recovery or reload before continuing.",
        ),
      );
    return committer.current!(w);
  }, []);
  const waitPaint = (revision: number) => {
    const pending = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        paintWait.current = null;
        reject(error("render_timeout", "Component did not confirm rendering."));
      }, 21000);
      paintWait.current = { revision, resolve, reject, timer };
    });
    // Saving may fail before callers reach their paint await. Keep that rejection
    // handled while preserving it for callers that do await the receipt.
    void pending.catch(() => {});
    return pending;
  };
  const rejectPaint = (e: Error) => {
    const p = paintWait.current;
    if (p) {
      clearTimeout(p.timer);
      paintWait.current = null;
      p.reject(e);
    }
  };
  const onPaint = (revision: number) => {
    const c =
      candidate ??
      work.current.components.find((c) => c.id === work.current.focusedID);
    rendered.current = {
      componentID: c?.id ?? null,
      revision,
      status: "paint",
    };
    const p = paintWait.current;
    if (p && revision >= p.revision) {
      clearTimeout(p.timer);
      paintWait.current = null;
      p.resolve();
    }
  };
  const onError = (message: string) => {
    rendered.current = { ...rendered.current, status: "error", error: message };
    setNotice(message);
    rejectPaint(error("render_error", message));
  };
  const saveState = async (value: JSONObject, expected: number) => {
    const w = work.current,
      c = w.components.find((c) => c.id === w.focusedID);
    if (!c || candidate || expected !== c.stateRevision)
      throw error("conflict", "State changed. Read it again.");
    const revision = c.stateRevision + 1;
    await commit({
      ...w,
      revision: w.revision + 1,
      components: w.components.map((item) =>
        item.id === c.id
          ? { ...item, state: value, stateRevision: revision }
          : item,
      ),
    });
    return revision;
  };
  const rendering = useRendering({
    enabled:
      !persistentDevice && !receiver && !showPair && status === "Connected",
    owner: owner.current,
    component:
      candidate ??
      workspace.components.find((c) => c.id === workspace.focusedID),
    revision: candidate ? workspace.revision + 1 : workspace.revision,
    epoch: frameEpoch,
    candidate: !!candidate,
    save: saveState,
    diagnostic: (component, level, message) =>
      diagnostics.current.add(component.id, component.version, level, message),
    paint: onPaint,
    notice: setNotice,
    error: onError,
  });
  // Only the dedicated appliance has a host bridge. No credentials or arbitrary
  // evaluation cross this boundary. The Puppeteer owner uses its private pipe.
  useEffect(() => {
    if (!persistentDevice) return;
    const target = window as unknown as { __novaStreaming?: unknown };
    const snapshot = () => ({
      canvasID: canvasIdentity.current,
      revision: work.current.revision,
      componentID: work.current.focusedID,
      recovery: recoveryMetadata(
        work.current,
        recoveredVersions.current,
        recoveredSavedAt.current,
      ),
      render: { ...rendered.current, sampledAtUnixMs: Date.now() },
      componentVersion: work.current.components.find(
        (c) => c.id === work.current.focusedID,
      )?.version,
      private:
        status !== "Connected" ||
        menu ||
        overview ||
        !!candidate ||
        document.visibilityState !== "visible" ||
        rendered.current.status !== "paint",
      busy: busyRef.current,
    });
    target.__novaStreaming = {
      snapshot,
      pairing: () => ({
        canvasID: canvasIdentity.current,
        link: pair?.link ?? null,
      }),
      acquire: (
        expected: {
          canvasID: string;
          revision: number;
          componentID: string;
          componentVersion: number;
        },
        lease: string,
      ) => {
        const now = snapshot();
        if (
          now.private ||
          now.busy ||
          !lease ||
          Object.entries(expected).some(
            ([k, v]) => now[k as keyof typeof now] !== v,
          )
        )
          return false;
        hostLease.current = lease;
        busyRef.current = true;
        return true;
      },
      release: (lease: string) => {
        if (hostLease.current !== lease) return false;
        hostLease.current = null;
        busyRef.current = false;
        return true;
      },
    };
    return () => {
      delete target.__novaStreaming;
    };
  }, [persistentDevice, status, menu, overview, candidate, pair]);

  const run =
    useRef<(name: string, args: any, deadline?: number) => Promise<unknown>>(
      null,
    );
  run.current = async (name, args, deadline) => {
    if (!initialized.current)
      throw error(
        "recovery_unavailable",
        "Wait for recovery or reload before continuing.",
      );
    args = parseCommand(name, args);
    const w = work.current;
    if (name === "get_rendering_status") return rendering.status;
    if (name === "list_rendering_hosts")
      return {
        hosts: rendering.playing ? [{ id: "session", status: "live" }] : [],
      };
    if (name === "get_console")
      return diagnostics.current.read(args.after, args.componentID);
    if (name === "get_canvas")
      return {
        canvasID: canvasIdentity.current,
        revision: w.revision,
        focusedID: w.focusedID,
        components: w.components.map((item) => {
          const { id, title, format, version, template } = item;
          const slots = slotSummaries(item);
          return {
            id,
            title,
            format,
            version,
            ...(template
              ? {
                  template: {
                    slug: template.slug,
                    version: template.version,
                  },
                }
              : {}),
            ...(slots ? { slots } : {}),
          };
        }),
        rendering: rendering.status,
        media: {
          inlineProviders: ["YouTube", "Vimeo"],
          externalPlayback: false,
          slots: rendering.playing
            ? rendering.media.current.map((slot) => ({
                ...slot,
                componentID: w.focusedID,
                componentVersion: w.components.find((c) => c.id === w.focusedID)
                  ?.version,
              }))
            : Array.from(
                canvasContainer.current?.querySelectorAll<HTMLIFrameElement>(
                  '.component-surface[data-candidate="false"] iframe.media-player',
                ) || [],
              ).map((el) => ({
                componentID:
                  el.closest<HTMLElement>(".component-surface")?.dataset
                    .componentId,
                componentVersion: Number(
                  el.closest<HTMLElement>(".component-surface")?.dataset
                    .componentVersion,
                ),
                mediaSlot: el.dataset.mediaSlot,
                playback: el.dataset.playback || "unknown",
              })),
        },
        draft: draftSummary(draftRef.current),
        render: rendered.current,
        recovery: recoveryMetadata(
          w,
          recoveredVersions.current,
          recoveredSavedAt.current,
        ),
        display: readDisplay(canvasContainer.current),
        agentStatus: activityExpiry.current
          ? { status: "working", expiresAt: activityExpiry.current }
          : { status: "idle" },
      };
    const pendingDraft = draftRef.current;
    const requireDraft = () => {
      if (
        !pendingDraft ||
        pendingDraft.draftID !== args.draftID ||
        pendingDraft.expiresAt <= Date.now()
      )
        throw error(
          "draft_unavailable",
          "Draft expired, was discarded, published, or lost on reload. Read get_canvas.",
        );
      return pendingDraft;
    };
    if (name === "read_draft") return structuredClone(requireDraft());
    const base = args.componentID
      ? w.components.find((c) => c.id === args.componentID)
      : undefined;
    if (name === "read_component") {
      if (!base) throw error("not_found", "Component not found.");
      return base;
    }
    const checkActive = () => {
      if (document.visibilityState !== "visible")
        throw error(
          "background",
          "Canvas is in the background. Return the live screen to the foreground for draft review and publication. Immediate source updates may be queued separately; live actions require visibility.",
        );
      if (deadline !== undefined && Date.now() >= deadline)
        throw error(
          "expired",
          "This queued update missed its execution deadline.",
        );
    };
    checkActive();
    if (busyRef.current) throw error("busy", "A canvas update is in progress.");
    if (args.expectedRevision !== w.revision)
      throw error(
        "conflict",
        "Canvas revision changed. Read get_canvas before continuing.",
      );
    // A background data refresh, queued job or inspection is not interaction.
    if (
      deadline === undefined &&
      name !== "set_component_data" &&
      name !== "inspect"
    )
      resetCorner();
    if (name === "set_rendering_mode") {
      if (args.hostID && !rendering.playing)
        throw error("not_found", "No authorized computer in this session.");
      return {
        receipt: "status",
        revision: w.revision,
        request: rendering.request(args.mode),
      };
    }
    if (["prepare_draft", "update_draft", "discard_draft"].includes(name)) {
      if (name === "discard_draft") {
        const current = requireDraft();
        if (args.version !== current.version)
          throw error("conflict", "Draft version changed.");
        storeDraft(null);
        setAgentActivity(false);
        return { revision: w.revision, receipt: "draft" };
      }
      if (
        name === "prepare_draft" &&
        pendingDraft &&
        pendingDraft.expiresAt > Date.now()
      )
        throw error(
          "draft_pending",
          "Review, edit, publish or discard the existing draft first.",
        );
      const previous = name === "update_draft" ? requireDraft() : undefined;
      if (previous && args.expectedVersion !== previous.version)
        throw error("conflict", "Draft version changed.");
      const action = previous?.action ?? args.action;
      const componentID = previous?.componentID ?? args.componentID;
      const slotName: string | undefined = previous?.slot ?? args.slot;
      const original = componentID
        ? w.components.find((c) => c.id === componentID)
        : undefined;
      if (action === "update" && !original)
        throw error("not_found", "Component not found.");
      if (slotName && (action !== "update" || !original))
        throw error(
          "invalid_request",
          "slot requires action:update and the parent componentID.",
        );
      if (previous?.slot && args.slot && previous.slot !== args.slot)
        throw error(
          "conflict",
          "Draft slot cannot change; discard and prepare again.",
        );
      // Draft edits preserve the isolated draft state. Live changes require an
      // explicit rebase with supplied state/data, rather than silent overwrite.
      if (
        previous &&
        previous.baseRevision !== w.revision &&
        original &&
        (args.state === undefined || args.data === undefined)
      )
        throw error(
          "conflict",
          "Live workspace changed. Read the component and supply current state and data when updating this draft.",
        );
      let c: Component;
      if (slotName && original) {
        const existing = original.slots?.[slotName];
        const slotBase = existing
          ? slotAsComponent(existing)
          : {
              id: crypto.randomUUID(),
              title: args.title,
              format: args.format as Component["format"],
              source: args.source,
              state: {} as JSONObject,
              stateRevision: 0,
              data: {} as JSONObject,
              version: 0,
            };
        c = {
          id: previous?.component.id ?? slotBase.id,
          title: args.title,
          format: args.format,
          source: args.source,
          state: structuredClone(
            args.state ?? previous?.component.state ?? slotBase.state ?? {},
          ),
          stateRevision: 0,
          data: structuredClone(
            args.data ?? previous?.component.data ?? slotBase.data ?? {},
          ),
          version: Math.max(
            2,
            (existing?.version ?? slotBase.version ?? 0) + 1,
          ),
        };
        if (c.source.length > 64000)
          throw error("invalid_request", "slot source is at most 64KB");
        validateComponent(c);
        // Ensure the slot name is valid / within parent capacity before staging.
        putSlot(original, slotName, componentAsSlot(c));
      } else {
        c = {
          id: previous?.component.id ?? original?.id ?? crypto.randomUUID(),
          title: args.title,
          format: args.format,
          source: args.source,
          state: structuredClone(
            args.state ?? previous?.component.state ?? original?.state ?? {},
          ),
          stateRevision: original?.stateRevision ?? 0,
          data: structuredClone(
            args.data ?? previous?.component.data ?? original?.data ?? {},
          ),
          version: (original?.version ?? 0) + 1,
          ...(original?.slots
            ? { slots: structuredClone(original.slots) }
            : {}),
        };
        validateComponent(c);
      }
      const next: Draft = {
        draftID: previous?.draftID ?? crypto.randomUUID(),
        version: (previous?.version ?? 0) + 1,
        expiresAt: previous?.expiresAt ?? Date.now() + DRAFT_TTL,
        action,
        ...(componentID ? { componentID } : {}),
        ...(slotName ? { slot: slotName } : {}),
        baseRevision: w.revision,
        component: c,
        display: readDisplay(canvasContainer.current),
      };
      storeDraft(next);
      setAgentActivity(false);
      setNotice("");
      // Source is read separately; receipts stay small and safe to deduplicate.
      return { ...draftSummary(next), revision: w.revision, receipt: "draft" };
    }
    if (name === "set_agent_status") {
      const interaction = generation.current;
      setAgentActivity(
        args.status === "working",
        args.status === "finished" && activityExpiry.current !== null,
      );
      setNotice("");
      await nextPaint();
      if (interaction !== generation.current)
        throw error(
          "disconnected",
          "Disconnected before status acknowledgement.",
        );
      return { revision: w.revision, receipt: "status" };
    }
    busyRef.current = true;
    setBusy(true);
    setNotice("");
    const interaction = generation.current;
    try {
      let receipt = "saved",
        value: unknown;
      if (
        name === "render" ||
        name === "create_component" ||
        name === "update_component" ||
        name === "publish_draft"
      ) {
        const publishing =
          name === "publish_draft" ? requireDraft() : undefined;
        if (!publishing && pendingDraft && pendingDraft.expiresAt > Date.now())
          throw error(
            "draft_pending",
            "Use publish_draft for the reviewed version or discard_draft first.",
          );
        if (
          publishing &&
          (publishing.version !== args.version ||
            publishing.baseRevision !== w.revision ||
            !sameTarget(
              publishing.display,
              readDisplay(canvasContainer.current),
            ))
        )
          throw error(
            "conflict",
            "Draft version, live workspace or display changed. Update and review the draft again.",
          );

        if (
          (name === "update_component" ||
            (name === "render" && args.componentID)) &&
          !base
        )
          throw error("not_found", "Component not found.");
        if (publishing?.slot) {
          const parent =
            w.components.find((c) => c.id === publishing.componentID) ?? base;
          if (!parent)
            throw error(
              "not_found",
              "Parent board not found for slot publish.",
            );
          const slotted = putSlot(
            parent,
            publishing.slot,
            componentAsSlot(publishing.component),
          );
          // Parent board source unchanged; only nested slot source/data update.
          const nextParent: Component = {
            ...slotted,
            version: parent.version,
          };
          validateComponent(nextParent);
          const next = replaceComponent(w, nextParent, parent.id);
          const painted = waitPaint(next.revision);
          // Candidate must be the patched parent so the frame paints next.revision
          // before commit (same pattern as whole-board publish_draft).
          setCandidate(nextParent);
          await painted;
          checkActive();
          if (
            interaction !== generation.current ||
            work.current.revision !== w.revision
          )
            throw error("conflict", "Canvas changed during validation.");
          if (
            draftRef.current !== publishing ||
            publishing.expiresAt <= Date.now() ||
            !sameTarget(
              publishing.display,
              readDisplay(canvasContainer.current),
            )
          )
            throw error(
              "conflict",
              "Draft expired or display changed during validation.",
            );
          await commit(next);
          storeDraft(null);
          setAgentActivity(false, true);
          setCandidate(null);
          receipt = "paint";
        } else {
          const c: Component = publishing?.component ?? {
            id: base?.id ?? crypto.randomUUID(),
            title: args.title,
            format: args.format,
            source: args.source,
            state: args.state ?? base?.state ?? {},
            stateRevision: base?.stateRevision ?? 0,
            data: args.data ?? base?.data ?? {},
            version: (base?.version ?? 0) + 1,
          };
          validateComponent(c);
          const next = replaceComponent(
            w,
            c,
            publishing?.componentID ?? base?.id,
          );
          const painted = waitPaint(next.revision);
          setCandidate(c);
          await painted;
          checkActive();
          if (
            interaction !== generation.current ||
            work.current.revision !== w.revision
          )
            throw error("conflict", "Canvas changed during validation.");
          if (
            publishing &&
            (draftRef.current !== publishing ||
              publishing.expiresAt <= Date.now() ||
              !sameTarget(
                publishing.display,
                readDisplay(canvasContainer.current),
              ))
          )
            throw error(
              "conflict",
              "Draft expired or display changed during validation.",
            );
          await commit(next);
          if (publishing) {
            storeDraft(null);
            setAgentActivity(false, true);
          }
          setCandidate(null);
          receipt = "paint";
        }
      } else if (name === "execute_script" || componentActions.includes(name)) {
        if (
          !base ||
          base.id !== w.focusedID ||
          (!rendering.playing && !frame.current) ||
          rendered.current.status !== "paint"
        )
          throw error(
            "inactive_component",
            "Select and render this component before executing scripts.",
          );
        if (uncertainScript.current)
          throw error(
            "unknown_outcome",
            "Reload this frame before executing another script.",
          );
        if (
          componentActions.includes(name) &&
          base.version !== args.expectedComponentVersion
        )
          throw error(
            "conflict",
            "Component version changed. Inspect it again.",
          );
        // Reserve a revision before invocation: even failed scripts may have effects.
        await commit({ ...w, revision: w.revision + 1 });
        await nextPaint();
        try {
          value = await (
            rendering.playing ? rendering.execute : frame.current!.execute
          )(
            componentActions.includes(name)
              ? componentActionScript(name, args)
              : args.script,
          );
        } catch (e) {
          if ((e as { code?: string }).code === "script_timeout")
            uncertainScript.current = true;
          throw e;
        }
        receipt = "executed";
      } else {
        let next: Workspace;
        if (name === "navigate") {
          const index = w.components.findIndex((c) => c.id === w.focusedID);
          const target =
            base ??
            (args.direction
              ? w.components[
                  Math.max(
                    0,
                    Math.min(
                      w.components.length - 1,
                      index + (args.direction === "next" ? 1 : -1),
                    ),
                  )
                ]
              : undefined);
          if (!target) throw error("not_found", "Component not found.");
          next = { ...w, revision: w.revision + 1, focusedID: target.id };
        } else if (name === "delete_component") {
          if (!base) throw error("not_found", "Component not found.");
          const components = w.components.filter((c) => c.id !== base.id),
            index = w.components.indexOf(base);
          next = {
            ...w,
            revision: w.revision + 1,
            components,
            focusedID:
              base.id === w.focusedID
                ? (components[Math.min(index, components.length - 1)]?.id ??
                  null)
                : w.focusedID,
          };
        } else if (name === "set_component_data") {
          if (!base) throw error("not_found", "Component not found.");
          if (args.slot) {
            let updated: Component;
            try {
              updated = setSlotData(
                base,
                args.slot,
                args.data,
                args.merge === true,
              );
            } catch (reason) {
              const code = (reason as { code?: string }).code;
              throw error(
                code === "not_found" ? "not_found" : "invalid",
                reason instanceof Error
                  ? reason.message
                  : "Expected a bounded JSON object",
              );
            }
            next = {
              ...w,
              revision: w.revision + 1,
              components: w.components.map((c) =>
                c.id === base.id ? updated : c,
              ),
            };
          } else {
            let data: JSONObject;
            try {
              data = applyComponentData(
                base.data,
                args.data,
                args.merge === true,
              );
            } catch {
              throw error("invalid", "Expected a bounded JSON object");
            }
            next = {
              ...w,
              revision: w.revision + 1,
              components: w.components.map((c) =>
                c.id === base.id ? { ...c, data } : c,
              ),
            };
          }
        } else throw error("not_found", "Unknown command.");
        const needsPaint =
          !!next.focusedID &&
          (name !== "set_component_data" || base?.id === next.focusedID);
        const painted = needsPaint ? waitPaint(next.revision) : nextPaint();
        // Rendering may fail on navigation, but saved source and supplied data remain available for repair.
        await commit(next);
        await painted;
        receipt = needsPaint ? "paint" : "saved";
      }
      return {
        revision: work.current.revision,
        focusedID: work.current.focusedID,
        receipt,
        ...(name === "execute_script" || componentActions.includes(name)
          ? { value }
          : {}),
      };
    } catch (e) {
      rejectPaint(e instanceof Error ? e : Error("Canvas update failed."));
      if (
        interaction === generation.current &&
        (name === "create_component" ||
          name === "update_component" ||
          name === "publish_draft" ||
          name === "render")
      )
        setAgentActivity(false);
      throw e;
    } finally {
      setCandidate(null);
      busyRef.current = false;
      setBusy(false);
    }
  };
  const disconnect = useCallback(async () => {
    storeDraft(null);
    if (retryTimer.current) clearTimeout(retryTimer.current);
    setAgentActivity(false);
    const attempt = ++generation.current;
    connectionAbort.current?.abort();
    rejectPaint(error("disconnected", "Disconnected during validation."));
    const token = owner.current;
    owner.current = "";
    if (token) session.setItem("nova.disconnectPending", token);
    socket.current?.close();
    socket.current = null;
    setStatus("Disconnected");
    setPair(null);
    if (token)
      await fetch("/control/owner", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      })
        .then((response) => {
          if (!response.ok)
            throw Error(
              "Disconnect could not be confirmed. Reconnect and try again.",
            );
          if (session.getItem("nova.owner") === token)
            session.removeItem("nova.owner");
          if (session.getItem("nova.disconnectPending") === token)
            session.removeItem("nova.disconnectPending");
        })
        .catch((e) => {
          if (attempt === generation.current) setNotice(e.message);
        });
  }, [session]);
  const connect = useCallback(async (rotateUnclaimed = false) => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    setAgentActivity(false);
    // Expiring an unclaimed QR cannot leave an agent command in flight.
    // Keep the existing component running while the next code is issued.
    if (!rotateUnclaimed) setFrameEpoch((value) => value + 1);
    uncertainScript.current = false;
    const attempt = ++generation.current;
    connectionAbort.current?.abort();
    const controller = new AbortController();
    connectionAbort.current = controller;
    rejectPaint(error("disconnected", "Reconnecting the canvas."));
    let previous = owner.current || session.getItem("nova.owner") || "";
    owner.current = "";
    socket.current?.close();
    setPair(null);
    setCopied(false);
    setPairing(true);
    setAgentName("");
    setNotice("");
    setStatus("Connecting");
    try {
      const pendingRevoke = session.getItem("nova.disconnectPending");
      const ticketPromise =
        authorizeOwner && !previous && !pendingRevoke
          ? watchCastAuthorize(authorizeOwner(controller.signal))
          : null;
      if (pendingRevoke) {
        const revoked = await fetch("/control/owner", {
          method: "DELETE",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(10000),
          ]),
          headers: { Authorization: `Bearer ${pendingRevoke}` },
        });
        if (attempt !== generation.current) return;
        if (!revoked.ok) throw Error("Disconnect is still pending. Retrying…");
        session.removeItem("nova.disconnectPending");
        session.removeItem("nova.owner");
        previous = "";
      }
      // Remove the old execution frame before resuming; never replay commands.
      await nextPaint();
      let connection;
      if (previous) {
        const resumed = await fetch("/control/owner", {
          method: "PATCH",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(10000),
          ]),
          headers: { Authorization: `Bearer ${previous}` },
        });
        if (resumed.ok) connection = await resumed.json();
        else if (![400, 401, 409].includes(resumed.status))
          throw Error("Connection interrupted. Retrying…");
      }
      if (!connection) {
        storeDraft(null);
        const proof = ticketPromise
          ? await ticketPromise
          : authorizeOwner
            ? await authorizeOwner(controller.signal)
            : await browserProof(controller.signal);
        if (attempt !== generation.current) return;
        const response = await fetch("/control/owner", {
          method: "POST",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(10000),
          ]),
          headers: {
            ...(previous && !authorizeOwner
              ? { Authorization: `Bearer ${previous}` }
              : {}),
            ...(proof
              ? {
                  [authorizeOwner
                    ? "X-Nova-Cast-Ticket"
                    : "X-Nova-Browser-Token"]: proof,
                }
              : {}),
          },
        });
        if (!response.ok) throw Error("Could not connect. Retrying…");
        connection = await response.json();
      }
      if (attempt !== generation.current) return;
      owner.current = connection.ownerToken;
      session.setItem("nova.owner", connection.ownerToken);
      const pairing = pairingFromOwnerSession(connection);
      const link = pairing?.link || "";
      // Include the four-module quiet zone in the size calculation. Denser
      // links need a larger floor to keep at least two CSS pixels per module.
      const qrScale = 8;
      const qr = pairing
        ? await QRCode.toCanvas(link, {
            scale: qrScale,
            margin: 4,
            color: { dark: "#000000", light: "#ffffff" },
            errorCorrectionLevel: "M",
          })
        : null;
      if (attempt !== generation.current) return;
      const ws = new WebSocket(connection.socketURL);
      let claimed = !!connection.claimed;
      socket.current = ws;
      const connectDeadline = setTimeout(() => {
        ws.close();
        if (attempt === generation.current) {
          setStatus("Disconnected");
          setNotice("Connection timed out. Reconnect to try again.");
        }
      }, 10000);
      ws.onopen = () =>
        ws.send(
          JSON.stringify({ type: "owner", ownerToken: connection.ownerToken }),
        );
      ws.onmessage = async (event) => {
        if (attempt !== generation.current) return;
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message.type === "ready") {
          clearTimeout(connectDeadline);
          retryDelay.current = 500;
          ws.send(
            JSON.stringify({
              type: "visibility",
              visible:
                document.visibilityState === "visible" && !busyRef.current,
            }),
          );
          if (claimed) {
            setStatus("Connected");
            setPairing(false);
            setExpandedPair(false);
            setPair(null);
          } else {
            const published = publishedOwnerPairing(pairing, true);
            if (published && qr) {
              setPairing(true);
              setPair({
                link,
                qr: qr.toDataURL(),
                minQrSize: (qr.width / qrScale) * 2,
                expiresAt: published.expiresAt,
              });
            } else {
              setPairing(false);
              setPair(null);
            }
            setStatus("Connecting");
          }
        }
        if (message.type === "claimed") {
          if (!claimed) resetCorner();
          claimed = true;
          setStatus("Connected");
          setPair(null);
          setAgentName(message.agentName || "");
          setPairing(false);
          setExpandedPair(false);
        }
        if (message.type === "command") {
          if (
            message.queued &&
            (document.visibilityState !== "visible" || busyRef.current)
          ) {
            ws.send(
              JSON.stringify({ type: "ack", id: message.id, deferred: true }),
            );
            return;
          }
          let response;
          try {
            response = {
              type: "ack",
              id: message.id,
              result: await run.current!(
                message.name,
                message.args,
                message.queued ? message.deadline : undefined,
              ),
            };
          } catch (e) {
            const err = e as Error & { code?: string };
            response = {
              type: "ack",
              id: message.id,
              error: {
                code: err.code ?? "validation_error",
                message: err.message.slice(0, 1000),
              },
            };
          }
          if (ws.readyState === WebSocket.OPEN)
            ws.send(JSON.stringify(response));
        }
      };
      ws.onclose = (event) => {
        clearTimeout(connectDeadline);
        if (attempt === generation.current) {
          if ([4003, 4004].includes(event.code)) {
            storeDraft(null);
            setAgentActivity(false);
            setStatus("Disconnected");
            setPair(null);
            owner.current = "";
            session.removeItem("nova.owner");
            generation.current++;
            rejectPaint(error("disconnected", "The pairing was disconnected."));
            if (event.code === 4003) {
              resetCorner();
              setPairing(true);
              retryTimer.current = setTimeout(() => void connect(), 500);
            }
            return;
          }
          setStatus("Disconnected");
          setPair(null);
          setAgentActivity(false);
          rejectPaint(error("disconnected", "Connection was interrupted."));
          generation.current++;
          retryTimer.current = setTimeout(
            () => void connect(event.code === 4001 && !claimed),
            retryDelay.current,
          );
          retryDelay.current = Math.min(retryDelay.current * 2, 10000);
        }
      };
      ws.onerror = () => {
        if (attempt === generation.current) {
          setStatus("Disconnected");
          setAgentActivity(false);
        }
      };
    } catch (e) {
      if (attempt === generation.current) {
        setStatus("Disconnected");
        setNotice((e as Error).message);
        retryTimer.current = setTimeout(
          () => void connect(),
          retryDelay.current,
        );
        retryDelay.current = Math.min(retryDelay.current * 2, 10000);
      }
    }
  }, [authorizeOwner, session, resetCorner]);
  useEffect(() => {
    const report = () => {
      const visible = document.visibilityState === "visible";
      if (!visible && busyRef.current)
        rejectPaint(
          error(
            "background",
            "Canvas was hidden during validation. The update was not saved.",
          ),
        );
      const ws = socket.current;
      if (ws?.readyState === WebSocket.OPEN)
        ws.send(
          JSON.stringify({
            type: "visibility",
            visible: visible && !busyRef.current,
          }),
        );
    };
    report();
    document.addEventListener("visibilitychange", report);
    window.addEventListener("pageshow", report);
    return () => {
      document.removeEventListener("visibilitychange", report);
      window.removeEventListener("pageshow", report);
    };
  }, [busy]);
  useEffect(() => {
    // Web Locks distinguish a restored tab from a duplicated tab, whose
    // sessionStorage initially contains a copy of the original credentials.
    let cancelled = false;
    const recoveryAbort = new AbortController();
    initialized.current = false;
    let nativeWorkspace: Workspace | undefined;
    let releaseTab: (() => void) | undefined;
    const initialize = (id: string) => {
      storageKey.current = `nova.canvas.v2.${id}`;
      try {
        const stored =
          nativeWorkspace === undefined
            ? localStorage.getItem(storageKey.current)
            : JSON.stringify(nativeWorkspace);
        const recovery = recoverWorkspace(stored);
        if (recovery.status === "unavailable") {
          setNotice(
            "Saved canvas could not load. Import a backup to recover it.",
          );
        } else {
          const w = recovery.workspace;
          recoveredVersions.current = new Map(
            w.components.map((c) => [c.id, c.version]),
          );
          recoveredSavedAt.current = w.savedAt;
          work.current = w;
          setWorkspace(w);
          if (
            (
              window as typeof window & {
                __novaRecoveryCheckpointStatus?: string;
              }
            ).__novaRecoveryCheckpointStatus === "unavailable"
          ) {
            setNotice(
              "Durable recovery checkpoint could not load. Browser-saved content may be older; inspect it before continuing.",
            );
          }
        }
      } catch {
        setNotice(
          "Saved canvas could not load. Import a backup to recover it.",
        );
      }
      initialized.current = true;
      setLoaded(true);
      void connect();
    };
    const freshTab = () => {
      const id = crypto.randomUUID();
      session.setItem("nova.tab", id);
      session.removeItem("nova.owner");
      session.removeItem("nova.disconnectPending");
      return id;
    };
    const acquire = async (id: string): Promise<void> => {
      if (cancelled) return;
      await navigator.locks.request(
        `nova.tab.${id}`,
        { ifAvailable: true },
        async (lock) => {
          if (cancelled) return;
          if (!lock) {
            if (persistentDevice) {
              setNotice(
                "This appliance canvas is already open in another window.",
              );
              setStatus("Disconnected");
              return;
            }
            return acquire(freshTab());
          }
          initialize(id);
          await new Promise<void>((resolve) => {
            releaseTab = resolve;
          });
        },
      );
    };
    void (async () => {
      try {
        const recovered = await awaitRecovery(
          window as typeof window & RecoveryHost,
          recoveryAbort.signal,
        );
        if (cancelled) return;
        nativeWorkspace = recovered.workspace;
        const tabID =
          recovered.tabID || session.getItem("nova.tab") || freshTab();
        // Cast receivers bypass Web Locks; appliance/native startup still waits
        // for the latest durable checkpoint before reading the browser cache.
        if (receiver) initialize(tabID);
        else
          void acquire(tabID).catch(() => {
            if (!cancelled) {
              initialized.current = false;
              setNotice(
                "Canvas recovery could not initialize. Reload before continuing.",
              );
            }
          });
      } catch {
        if (!cancelled) {
          initialized.current = false;
          setStatus("Disconnected");
          setNotice(
            "Durable recovery could not load. Reload before continuing; no updates were accepted.",
          );
        }
      }
    })();
    const unload = () => socket.current?.close();
    window.addEventListener("pagehide", unload);
    return () => {
      cancelled = true;
      initialized.current = false;
      recoveryAbort.abort();
      releaseTab?.();
      if (activityTimer.current) clearTimeout(activityTimer.current);
      if (retryTimer.current) clearTimeout(retryTimer.current);
      generation.current++;
      connectionAbort.current?.abort();
      socket.current?.close();
      window.removeEventListener("pagehide", unload);
      rejectPaint(error("disconnected", "Canvas closed."));
    };
  }, [connect, receiver, session, persistentDevice]);
  const navigate = (direction: string) => {
    if (busyRef.current) return;
    if (direction === "overview" || direction === "conversation") {
      setOverview(true);
      return;
    }
    if (direction !== "next" && direction !== "previous") return;
    void run.current!("navigate", {
      operationID: crypto.randomUUID(),
      expectedRevision: work.current.revision,
      direction,
    }).catch((e) => setNotice(e.message));
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        !persistentDevice &&
        fullscreen.supported &&
        isFullscreenShortcut(e)
      ) {
        e.preventDefault();
        void fullscreen.toggle();
        return;
      }
      if (
        e.target instanceof HTMLElement &&
        e.target.closest("input,textarea,[contenteditable]")
      )
        return;
      if (e.key === "ArrowRight") navigate("next");
      if (e.key === "ArrowLeft") navigate("previous");
      if (e.key === "Escape") {
        setMenu(false);
        setOverview(false);
        setExpandedPair(false);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const selected =
    candidate ?? workspace.components.find((c) => c.id === workspace.focusedID);
  const displayCanvas = isDisplayCanvas({
    receiver,
    fullscreen: fullscreen.active,
    persistentDevice,
    installed: pwa.installed,
    showingComponent: !!(loaded && selected && (!showPair || candidate)),
  });
  const { idle: chromeIdle, reset: resetCursor } = useDisplayIdle(
    displayCanvas && !menu && !overview && !rendering.open,
  );
  const hideCursor = displayCanvas && chromeIdle && !menu && !overview;
  const hideChromeTips = displayCanvas;
  const recovery = recoveryMetadata(
    workspace,
    recoveredVersions.current,
    recoveredSavedAt.current,
  );
  const exportTools = () => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(work.current, null, 2)], {
        type: "application/json",
      }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = "nova-canvas.json";
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <main
      className={`nova${hideCursor ? " display-idle" : ""}${showPair && !candidate ? " canvas-home canvas-browser-pair" : ""}`}
      data-display-idle={hideCursor ? "true" : undefined}
      data-corner-idle={cornerIdle && !agentWorking && !candidate ? "true" : undefined}
    >
      {loaded &&
        selected &&
        ((!pair && status !== "Connected") || recovery.status === "restored") &&
        !showPair && (
          <div
            className="offline-status"
            role="status"
            data-recovery={recovery.status}
          >
            {!pair && status !== "Connected" ? "Reconnecting" : "Restored saved canvas"}{" "}
            · Last saved{" "}
            {(recovery.savedAt ?? workspace.savedAt)
              ? new Date(
                  (recovery.savedAt ?? workspace.savedAt)!,
                ).toLocaleString()
              : "time unknown"}
            . Content may be stale. Data freshness is unknown.
          </div>
        )}
      {showPair &&
        !candidate &&
        (persistentDevice || receiver ? (
          <ConnectionBackground keepAlive />
        ) : (
          <CanvasParticles />
        ))}
      {loaded &&
        status === "Connected" &&
        !showPair &&
        !selected &&
        !busy &&
        !agentWorking && (
          <section className="connected-empty" role="status">
            <h1>agent connected.</h1>
            <p>tell your agent what you’d like to make.</p>
            {!receiver && !persistentDevice && (
              <div className="ideas">
                try “show my week” · “start a timer” · “draw a night sky”
              </div>
            )}
          </section>
        )}
      <div
        ref={canvasContainer}
        className={`canvas ${showPair && !candidate ? "concealed" : ""}`}
      >
        {rendering.panel}
        {loaded &&
          selected &&
          !rendering.playing &&
          (!showPair || expandedPair || candidate) && (
            <ComponentFrame
              key={`${selected.id}:${selected.version}:${frameEpoch}`}
              ref={frame}
              component={selected}
              revision={candidate ? workspace.revision + 1 : workspace.revision}
              candidate={!!candidate}
              chromeTips={!hideChromeTips}
              onPaint={onPaint}
              onError={(message) => {
                diagnostics.current.add(
                  selected.id,
                  selected.version,
                  "error",
                  message,
                );
                onError(message);
              }}
              onDiagnostic={(level, message) =>
                diagnostics.current.add(
                  selected.id,
                  selected.version,
                  level,
                  message,
                )
              }
              onSave={saveState}
              onActivity={() => {
                resetCursor();
                resetCorner();
              }}
              onNavigate={navigate}
              onFullscreen={() => {
                if (!persistentDevice) void fullscreen.toggle();
              }}
            />
          )}
      </div>
      {showPair && (
        <section
          className={`pairing ${pair ? "pairing-ready" : ""} ${persistentDevice || receiver ? "pairing-capture-alive" : ""}`}
          aria-label="Connect your agent"
        >
          <h1 className="pair-brand">
            <img
              src="/brand/canvas/logo-light.svg"
              alt="canvas"
              width="170"
              height="44"
              draggable={false}
            />
          </h1>
          <p className="pair-invitation">
            {receiver || persistentDevice
              ? "what shall we make?"
              : "give your ai agent a screen."}
          </p>
          {pair ? (
            <>
              <div className="pair-details">
                <img
                  className="qr"
                  src={pair.qr}
                  width="288"
                  height="288"
                  alt="Scan this QR code to connect your agent"
                />
                <p className="pair-instruction">
                  {receiver || persistentDevice
                    ? instructions[1]
                    : "send your agent a photo of this qr or copy the instructions."}
                </p>
                <button
                  className="copy"
                  aria-live="polite"
                  onClick={async () => {
                    try {
                      const link = new URL(pair.link);
                      await navigator.clipboard.writeText(
                        `Connect to my Canvas screen. Use the open browser directly. No installation needed.

Connection link: ${pair.link}
Pairing code: ${link.hash.slice(1)}

Read ${link.origin}/agent to get started. Keep the code private. Check pairing_status and save a private claimKey before claim_canvas. Read get_canvas and preserve existing work. Follow my request first. Preview privately and verify the result before reporting success. Full reference at ${link.origin}/SKILL.md.`,
                      );
                      setCopied(true);
                      setTimeout(() => setCopied(false), 2000);
                    } catch {
                      setNotice(
                        "copy unavailable. open pairing code & setup to select the link.",
                      );
                    }
                  }}
                >
                  {copied ? "copied" : "copy instructions"}
                </button>
                <details className="pair-more">
                  <summary>pairing code &amp; setup</summary>
                  <PairCode link={pair.link} expiresAt={pair.expiresAt} />
                  <a
                    className="pair-link"
                    href={pair.link}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {pair.link}
                  </a>
                  <div className="pair-extra">
                    {firstInstruction || instructions[0]}
                  </div>
                  <a href="/setup">install canvas ↗</a>
                </details>
              </div>
            </>
          ) : (
            <div className="pair-placeholder">
              {status === "Connecting" ? (
                <div role="status" aria-label="Loading pairing code">
                  <Cube />
                </div>
              ) : (
                <button onClick={() => void connect()}>reconnect</button>
              )}
            </div>
          )}
        </section>
      )}
      {(busy ||
        agentWorking ||
        activityFading ||
        (draft && !workspace.components.length)) &&
        !showPair && (
          <div
            className={`loading ${activityFading && !busy && !agentWorking && !(draft && !workspace.components.length) ? "fading" : ""}`}
            role="status"
            aria-label="Updating canvas"
          >
            <pre aria-hidden="true">{candidate?.source}</pre>
            <div className="loading-message">
              <Cube />
              <p>
                {draft && !candidate
                  ? "Your agent is reviewing the UI"
                  : agentWorking || activityFading || candidate
                    ? "Your agent is building the UI now"
                    : "Updating your canvas"}
              </p>
            </div>
          </div>
        )}
      <CanvasControls
        collapsed={!!(loaded && selected && (!showPair || candidate))}
        keepOpen={menu || overview || rendering.open}
      >
        <footer className="controls">
          <span className="status" role="status">
            {pair
              ? "ready"
              : rendering.playing
                ? "streaming"
                : rendering.phase !== "direct"
                  ? "connecting computer…"
                  : status.toLowerCase()}
          </span>
          <div className="control-actions">
            {expandedPair && showPair ? (
              <button
                className="collapse-pair"
                onClick={() => setExpandedPair(false)}
              >
                back to screen
              </button>
            ) : !persistentDevice && fullscreen.supported && (
              <button
                className="fullscreen-toggle"
                aria-label={
                  fullscreen.active ? "Exit fullscreen" : "Enter fullscreen"
                }
                aria-pressed={fullscreen.active}
                aria-keyshortcuts="F"
                title={
                  hideChromeTips
                    ? undefined
                    : fullscreen.active
                      ? "Exit fullscreen (F or Esc)"
                      : "Fullscreen (F)"
                }
                onClick={() => void fullscreen.toggle()}
              >
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  aria-hidden="true"
                >
                  <path
                    d={
                      fullscreen.active
                        ? "M3 9h6V3m6 0v6h6M3 15h6v6m6 0v-6h6"
                        : "M9 3H3v6m12-6h6v6M3 15v6h6m6 0h6v-6"
                    }
                  />
                </svg>
                <span>
                  {fullscreen.active ? "Exit fullscreen" : "Fullscreen"}
                </span>
                <kbd>F</kbd>
              </button>
            )}
            <button aria-label="Canvas controls" onClick={() => setMenu(!menu)}>
              ···
            </button>
          </div>
        </footer>
      </CanvasControls>
      {!showPair && !menu && !overview && !rendering.open && (
        pair ? (
          <button
            className="screen-corner corner-pair"
            aria-label="Show pairing instructions. Anyone with this code can claim this screen."
            onClick={() => setExpandedPair(true)}
          >
            <img
              src={pair.qr}
              style={{ minWidth: pair.minQrSize }}
              alt=""
              draggable={false}
            />
            scan to pair
          </button>
        ) : status === "Connected" && (
          <div className="screen-corner corner-agent" role="status">
            <span>{agentName || "agent"}</span>{" "}
            <span>paired</span>
          </div>
        )
      )}
      {hideCursor && !rendering.playing && (
        <div className="display-idle-shield" aria-hidden="true" />
      )}
      {notice && (
        <aside className="notice" role="alert">
          <span>{notice}</span>
          <button aria-label="Dismiss error" onClick={() => setNotice("")}>
            ×
          </button>
        </aside>
      )}
      {menu && (
        <div
          className="compact-menu"
          role="dialog"
          aria-label="Canvas controls"
        >
          {!receiver &&
            !persistentDevice &&
            !showPair &&
            status === "Connected" && (
              <button
                onClick={() => {
                  setMenu(false);
                  rendering.setOpen(true);
                }}
              >
                rendering · {rendering.playing ? "stream" : "this screen"}
              </button>
            )}
          {pair && !showPair && (
            <button onClick={() => {
              setMenu(false);
              setExpandedPair(true);
            }}>
              pairing instructions
            </button>
          )}
          <button
            onClick={() => {
              setOverview(true);
              setMenu(false);
            }}
          >
            Components
          </button>
          <button
            onClick={() => {
              setMenu(false);
              rendering.stop();
              void disconnect().then(() => {
                if (!session.getItem("nova.disconnectPending")) {
                  setPairing(true);
                  void connect();
                }
              });
            }}
          >
            Disconnect
          </button>
          <button
            onClick={() => {
              setMenu(false);
              void connect();
            }}
          >
            Reconnect
          </button>
          <button
            disabled={busy}
            onClick={() => {
              uncertainScript.current = false;
              setFrameEpoch((v) => v + 1);
              setMenu(false);
            }}
          >
            Reload component
          </button>
          <button onClick={exportTools}>Export</button>
          <button disabled={busy} onClick={() => file.current?.click()}>
            Import
          </button>
          {!pwa.installed && (
            <button
              disabled={pwa.installing}
              onClick={() => {
                setMenu(false);
                void pwa.install();
              }}
            >
              install canvas
            </button>
          )}
          <button onClick={() => setMenu(false)}>Close</button>
        </div>
      )}
      {overview && (
        <div className="overview" role="dialog" aria-label="Components">
          <header>
            <span>Components</span>
            <button
              aria-label="Close components"
              onClick={() => setOverview(false)}
            >
              ×
            </button>
          </header>
          {workspace.components.map((c, index) => (
            <button
              className={c.id === workspace.focusedID ? "focused" : ""}
              key={c.id}
              disabled={busy}
              onClick={() => {
                setOverview(false);
                void run.current!("navigate", {
                  operationID: crypto.randomUUID(),
                  expectedRevision: work.current.revision,
                  componentID: c.id,
                }).catch((e) => setNotice(e.message));
              }}
            >
              <small>{String(index + 1).padStart(2, "0")}</small>
              {c.title}
            </button>
          ))}
        </div>
      )}
      <input
        hidden
        ref={file}
        type="file"
        accept="application/json,.json"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f || busyRef.current) return;
          busyRef.current = true;
          setBusy(true);
          setMenu(false);
          const baseRevision = work.current.revision;
          const interaction = generation.current;
          try {
            if (f.size > 9000000) throw Error("Export exceeds 9MB.");
            const w = parseWorkspace(JSON.parse(await f.text()));
            // Import is transactional too: validate every frame before replacing saved tools.
            for (const component of w.components) {
              const painted = waitPaint(baseRevision + 1);
              setCandidate(component);
              await painted;
              if (
                interaction !== generation.current ||
                work.current.revision !== baseRevision
              )
                throw Error(
                  "Canvas changed during import. Import was not saved.",
                );
            }
            await commit({ ...w, revision: baseRevision + 1 });
            uncertainScript.current = false;
            setFrameEpoch((v) => v + 1);
          } catch (err) {
            rejectPaint(err instanceof Error ? err : Error("Import failed."));
            setNotice((err as Error).message);
          } finally {
            setCandidate(null);
            busyRef.current = false;
            setBusy(false);
          }
        }}
      />
    </main>
  );
}
