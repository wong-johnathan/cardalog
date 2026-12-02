import { AccountPageView } from "../../src/components/social/AccountView";

export const dynamic = "force-dynamic";
export const metadata = { title: "Account", robots: { index: false, follow: false } };

export default function AccountPage() {
  return <><h1>Account</h1><AccountPageView /></>;
}
