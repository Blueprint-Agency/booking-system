"use client";
import { Suspense, useEffect } from "react";
import { useRouter } from "next/navigation";
import { ContentLoading } from "@/components/ui/content-loading";
import { LoadFailure } from "@/components/ui/load-failure";
import { AttentionProvider } from "@/components/attention/attention-provider";
import { LocationParamSync } from "@/components/attention/deep-links";
import { InstructorNav, InstructorTabBar } from "./instructor-nav";
import { TopBar, TopBarStudio } from "./top-bar";
import { runsStudio } from "@/lib/staff-role";
import { useWorkspace } from "@/lib/workspace-context";

export function InstructorShell({ children }: { children: React.ReactNode }) {
  const { loading, meFailed, refresh, currentStaff } = useWorkspace();
  const router = useRouter();

  // Admins don't use the instructor surface — send them to /admin.
  // (Role lives in the BE, not the session, so this resolves client-side.)
  const isStaffAdmin = runsStudio(currentStaff?.role);
  useEffect(() => {
    if (isStaffAdmin) router.replace("/admin/schedule");
  }, [isStaffAdmin, router]);

  // Chrome first, page once the staff member is known — see `AdminShell`.
  const ready = !loading && currentStaff !== null && !isStaffAdmin;

  return (
    // One attention reader above the sidebar, the tab bar and the bell.
    <AttentionProvider>
      <Suspense fallback={null}>
        <LocationParamSync />
      </Suspense>
      <div className="flex min-h-screen flex-col bg-paper">
        <div className="flex flex-1">
          <InstructorNav />
          <div className="flex min-w-0 flex-1 flex-col">
            <TopBar>
              <TopBarStudio />
            </TopBar>
            <main className="flex-1 overflow-auto px-gutter py-2 md:px-6 md:py-5 lg:px-8 lg:py-6">
              {ready ? (
                children
              ) : meFailed && !loading ? (
                <LoadFailure what="your workspace" className="py-24" onRetry={refresh} />
              ) : (
                <ContentLoading label="Loading workspace" />
              )}
            </main>
            <InstructorTabBar />
          </div>
        </div>
      </div>
    </AttentionProvider>
  );
}
