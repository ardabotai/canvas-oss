// Legacy export retained for loader consumers.
export function Cube({ animate = true }: { animate?: boolean }) {
  return <svg className={`cube canvas-mark ${animate ? "animated" : ""}`} viewBox="0 0 64 64" aria-hidden="true"><g fill="currentColor">{[[5,27,3],[14,22,2],[22,28,2],[27,16,3],[33,24,2],[41,11,3],[47,23,2],[55,4,3],[22,37,2],[38,34,3],[33,44,2]].map(([x,y,s])=><rect key={`${x}-${y}`} x={x} y={y} width={s} height={s}/>)}</g></svg>;
}
