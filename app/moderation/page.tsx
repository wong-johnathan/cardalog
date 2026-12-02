import { ModerationPageView } from "../../src/components/social/ModerationView";

export const dynamic = "force-dynamic";
export const metadata = { title: "Operator reports", robots: { index: false, follow: false } };

export default function ModerationPage() {
  return <><h1>Operator reports</h1><ModerationPageView /></>;
}
