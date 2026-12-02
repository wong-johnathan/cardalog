import { MessagesPageView } from "../../src/components/social/MessagesView";
import { IdSchema } from "../../src/contracts/common";

export const dynamic = "force-dynamic";
export const metadata = { title: "Messages", robots: { index: false, follow: false } };

export default async function MessagesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const id = IdSchema.safeParse(query.conversation_id);
  return <><h1>Messages</h1><MessagesPageView initialConversation={id.success ? id.data : null} /></>;
}
