import { DraftPreview } from "@/components/DraftPreview";
export const metadata = {
  title: "Private preview · Canvas",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};
export default function PreviewPage() {
  return <DraftPreview />;
}
