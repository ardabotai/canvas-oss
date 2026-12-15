import { CastReceiver } from "@/components/CastReceiver";

// Chromecast Ultra caches the registered receiver URL. Never let Next prerender
// /cast with s-maxage=31536000 (live nova-beta shipped that after #7).
export const dynamic = "force-dynamic";
export const revalidate = 0;

export default function Page() {
  return <CastReceiver />;
}
