"use client";

import type { ReactNode } from "react";
import type { AuthUser } from "../../contracts/auth";
import { AccessBoundary, useAuth } from "../shell/AppShell";

// Remount all private data/state on a different account identity. AccessBoundary
// remains the shell presentation gate; the endpoints enforce real authorization.
export function PrivateWorkspace({ children, operator = false }: {
  children: (user: AuthUser) => ReactNode;
  operator?: boolean;
}) {
  const { status } = useAuth();
  return (
    <AccessBoundary operator={operator}>
      {status?.authenticated && <div key={status.user.id}>{children(status.user)}</div>}
    </AccessBoundary>
  );
}
