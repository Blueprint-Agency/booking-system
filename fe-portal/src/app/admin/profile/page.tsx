"use client";
import Link from "next/link";
import { FormSection, PageHeader } from "@/components/ui";
import { ProfilePictureField } from "@/components/profile/profile-picture-field";
import { useWorkspace } from "@/lib/workspace-context";

export default function AdminProfilePage() {
  const { currentStaff } = useWorkspace();
  if (!currentStaff) return null;

  return (
    <div>
      <PageHeader title="My profile" />

      <div className="space-y-6">
        <FormSection title="Account">
          <dl className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <div className="min-w-0">
              <dt className="text-xs text-muted">Name</dt>
              <dd className="break-words text-sm text-ink">{currentStaff.name}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-muted">Email</dt>
              <dd className="break-all text-sm text-ink">{currentStaff.email}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Role</dt>
              <dd className="text-sm capitalize text-ink">{currentStaff.role}</dd>
            </div>
          </dl>
          <Link href="/admin/staff" className="tap-area inline-block text-sm text-accent hover:underline">
            Edit on the Staff page
          </Link>
        </FormSection>

        <FormSection title="Picture">
          <ProfilePictureField />
        </FormSection>
      </div>
    </div>
  );
}
