import type { CanvasState } from './contracts';
export const initialState: CanvasState = {scene:{id:'home',revision:0,instances:[],layout:'focus',preview:false},catalog:[],status:'Ready when you are',transcript:'',reply:'',mode:'Push to talk',nativeChrome:false};
export function applyUpdate(previous: CanvasState, update: Partial<CanvasState>): CanvasState {
  // Provider command revisions are independent of scene revisions. A late observation cannot revive
  // stale controls after stop, navigation, or a newer provider page has already been observed.
  if (update.media && previous.media && update.media.sessionID === previous.media.sessionID && update.media.provider === previous.media.provider &&
    (update.media.commandRevision < previous.media.commandRevision || (update.media.commandRevision === previous.media.commandRevision && update.media.pageRevision < previous.media.pageRevision))) {
    update = { ...update, media: previous.media };
  }
  // Status/transcript updates can arrive independently, but an old scene can never replace a new paint.
  if (update.scene && update.scene.revision < previous.scene.revision) { const {scene: _scene, ...rest}=update; return {...previous,...rest}; }
  return {...previous,...update};
}
