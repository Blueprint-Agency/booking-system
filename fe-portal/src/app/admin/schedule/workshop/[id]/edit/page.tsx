"use client";
import { EditWorkshop } from "@/components/workshops/edit-workshop";

/** Opened straight from the timetable: saving or leaving goes back there. */
export default function EditWorkshopPage() {
  return <EditWorkshop back={{ href: "/admin/schedule", label: "Back to Schedule" }} />;
}
