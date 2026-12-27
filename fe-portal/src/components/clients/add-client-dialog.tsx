"use client";
import { useEffect, useState } from "react";
import { Plus, Loader2 } from "lucide-react";
import { toast } from "sonner";
import PhoneInput, { isValidPhoneNumber } from "react-phone-number-input";
import "react-phone-number-input/style.css";
import { Button, Dialog, DialogFooter, Input, Label, Select } from "@/components/ui";
import type { ClientGender } from "@/components/clients/edit-profile-dialog";
import { useWorkspace } from "@/lib/workspace-context";
import { addCustomerError } from "@/lib/add-customer";

type Gender = Exclude<ClientGender, "non_binary">;

/** The backend's cap on a member's name (`POST /portal/admin/clients`). */
const NAME_MAX = 160;

/** The member's own sign-up asks these three, so a member added here is asked the same. */
const GENDERS: { value: Gender; label: string }[] = [
  { value: "female", label: "Female" },
  { value: "male", label: "Male" },
  { value: "prefer_not_to_say", label: "Prefer not to say" },
];

/**
 * Add a member with the details sign-up asks for. "Email them an invite" is on
 * by default; off, the studio tells the member itself, and their first sign-in
 * mails them the set-password link all the same.
 *
 * A module of its own because the phone field carries every country's numbering
 * rules, more script than the rest of the Customers page: the page fetches this
 * when the dialog is about to open.
 */
export function AddClientDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const { api } = useWorkspace();
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState<string | undefined>(undefined);
  const [gender, setGender] = useState<Gender | "">("");
  const [sendInvite, setSendInvite] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset fields whenever the dialog opens.
  useEffect(() => {
    if (open) {
      setFirstName("");
      setLastName("");
      setEmail("");
      setPhone(undefined);
      setGender("");
      setSendInvite(true);
      setError(null);
    }
  }, [open]);

  async function handleSubmit() {
    if (!api) return;
    if (!firstName.trim() || !lastName.trim()) return setError("First and last name are required.");
    const name = `${firstName.trim()} ${lastName.trim()}`;
    if (name.length > NAME_MAX) return setError(`The full name can be at most ${NAME_MAX} characters.`);
    if (!email.trim()) return setError("Email is required.");
    if (!phone || !isValidPhoneNumber(phone)) return setError("Enter a valid phone number.");
    if (!gender) return setError("Choose a gender, or “Prefer not to say”.");
    setError(null);
    setSaving(true);
    try {
      await api.post("/portal/admin/clients", {
        name,
        email: email.trim(),
        phone,
        gender,
        send_invite: sendInvite,
      });
      toast.success(
        sendInvite ? "Customer created — an invite email has been sent." : "Customer created — no email sent.",
      );
      onCreated();
    } catch (err) {
      const msg = addCustomerError(err);
      setError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add customer"
      busy={saving}
      description="Creates the member's account. They set their own password the first time they sign in."
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="client-first-name">First name</Label>
            <Input
              id="client-first-name"
              autoComplete="off"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              placeholder="e.g. Aisha"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="client-last-name">Last name</Label>
            <Input
              id="client-last-name"
              autoComplete="off"
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              placeholder="e.g. Tan"
            />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="client-email">Email</Label>
          <Input
            id="client-email"
            type="email"
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="e.g. aisha@example.com"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="client-phone">Phone</Label>
          <PhoneInput
            id="client-phone"
            international
            defaultCountry="SG"
            value={phone}
            onChange={setPhone}
            inputComponent={Input}
            className="flex items-center gap-2"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="client-gender">Gender</Label>
          <Select
            id="client-gender"
            value={gender}
            onChange={(e) => setGender(e.target.value as Gender | "")}
          >
            <option value="" disabled>
              Choose…
            </option>
            {GENDERS.map((g) => (
              <option key={g.value} value={g.value}>
                {g.label}
              </option>
            ))}
          </Select>
        </div>
        <label className="flex items-start gap-2.5 rounded-lg border border-border bg-card px-3 py-2.5 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={sendInvite}
            onChange={(e) => setSendInvite(e.target.checked)}
          />
          <span>
            <span className="font-medium text-ink">Email them an invite</span>
            <span className="block text-xs text-muted">
              {sendInvite
                ? "They get a welcome email with a link to sign in."
                : "Nothing is emailed. When they sign in with this email, we'll send them a link to set a password."}
            </span>
          </span>
        </label>
        {error && (
          <div className="rounded-md border border-error/30 bg-error/10 px-3 py-2 text-sm text-error">
            {error}
          </div>
        )}
      </div>

      <DialogFooter>
        <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
          Cancel
        </Button>
        <Button onClick={handleSubmit} disabled={saving}>
          {saving ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" /> Creating…
            </>
          ) : (
            <>
              <Plus className="h-4 w-4" /> Add customer
            </>
          )}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
