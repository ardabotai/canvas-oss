import { Appliance } from "@/components/Appliance";

// Cast Streaming presents this hosted URL on TVs. Never let Next prerender
// /appliance with s-maxage=31536000 (live nova-beta shipped that after deploys
// while /cast was already force-dynamic). Route-segment config is ignored on a
// "use client" page, so keep this file a server wrapper around the client child.
export const dynamic = "force-dynamic";
export const revalidate = 0;

export default function Page() {
  return <Appliance />;
}
