"use client";
import { useCallback, useEffect, useState } from "react";
import {
  Button,
  ContentLoading,
  FormActions,
  FormSection,
  Input,
  Label,
  LoadFailure,
  PageHeader,
  TableCard,
  Textarea,
} from "@/components/ui";
import { useBusy } from "@/lib/use-busy";
import { useWorkspace } from "@/lib/workspace-context";
import { permissionRefusal } from "@/lib/access-refusal";
import { ApiError } from "@/lib/api";
import { BIO_MAX, PHONE_MAX, profileSaveError } from "@/lib/instructor-profile";
import { AccountFacts, asWord } from "@/components/profile/account-facts";
import { ProfilePictureField } from "@/components/profile/profile-picture-field";
import { toast } from "sonner";

interface InstructorProfile {
  id: string;
  name: string;
  email: string;
  role: string;
  status: string;
  bio: string | null;
  phone: string | null;
  photo_url: string | null;
}

export default function InstructorProfilePage() {
  const { api } = useWorkspace();
  const [profile, setProfile] = useState<InstructorProfile | null>(null);
  const [bio, setBio] = useState("");
  const [phone, setPhone] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, run] = useBusy();
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<InstructorProfile>("/portal/instructor/profile");
      setProfile(res);
      setBio(res.bio ?? "");
      setPhone(res.phone ?? "");
    } catch (err) {
      setError(
        permissionRefusal(err) ??
          (err instanceof ApiError ? `HTTP ${err.status}` : "Network error"),
      );
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (!api) return;
    try {
      const res = await api.patch<InstructorProfile>("/portal/instructor/profile", {
        bio: bio.trim() === "" ? null : bio.trim(),
        phone: phone.trim() === "" ? null : phone.trim(),
      });
      setProfile(res);
      toast.success("Profile saved");
    } catch (err) {
      toast.error(profileSaveError(err));
    }
  }

  return (
    <div>
      <PageHeader title="My profile" />

      {/* A profile that failed to load says so, with a retry, never an endless spinner. */}
      {error && !loading ? (
        <TableCard>
          <LoadFailure what="your profile" detail={error} onRetry={load} />
        </TableCard>
      ) : loading || !profile ? (
        <ContentLoading label="Loading your profile" />
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(save);
          }}
          className="space-y-part md:space-y-6"
        >
          <FormSection title="Account">
            <AccountFacts
              items={[
                ["Name", profile.name],
                ["Email", profile.email],
                ["Role", asWord(profile.role)],
                ["Status", asWord(profile.status)],
              ]}
            />
            <p className="text-xs text-muted">Ask an admin to change your name or email.</p>
          </FormSection>

          <FormSection title="What members see">
            <div className="space-y-4">
              <div className="space-y-1.5">
                <span className="text-sm font-medium text-ink">Picture</span>
                <ProfilePictureField />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="bio">Bio</Label>
                <Textarea
                  id="bio"
                  rows={4}
                  maxLength={BIO_MAX}
                  aria-describedby="bio-count"
                  value={bio}
                  onChange={(e) => setBio(e.target.value)}
                  placeholder="Members see this beside your classes"
                />
                <p id="bio-count" className="text-right text-xs tabular-nums text-muted">
                  {bio.length} / {BIO_MAX}
                </p>
              </div>
              <div className="max-w-md space-y-1.5">
                <Label htmlFor="phone">Phone</Label>
                <Input
                  id="phone"
                  type="tel"
                  maxLength={PHONE_MAX}
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="Optional contact number"
                />
              </div>
            </div>
          </FormSection>

          <FormActions>
            <Button type="submit" className="w-full sm:w-auto" disabled={saving}>
              Save profile
            </Button>
          </FormActions>
        </form>
      )}
    </div>
  );
}
