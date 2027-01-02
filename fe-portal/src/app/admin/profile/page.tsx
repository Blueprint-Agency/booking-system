"use client";
import { FormSection, PageHeader } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { AccountFacts, asWord } from "@/components/profile/account-facts";
import { ProfilePictureField } from "@/components/profile/profile-picture-field";
import { useWorkspace } from "@/lib/workspace-context";

export default function AdminProfilePage() {
  const { currentStaff } = useWorkspace();
  if (!currentStaff) return null;

  return (
    <div>
      <PageHeader title="My profile" />

      <div className="space-y-part md:space-y-6">
        <FormSection title="Account">
          <AccountFacts
            items={[
              ["Name", currentStaff.name],
              ["Email", currentStaff.email],
              ["Role", asWord(currentStaff.role)],
            ]}
          />
          <Link href="/admin/staff" className="tap-area inline-block text-sm font-medium text-accent hover:underline">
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
