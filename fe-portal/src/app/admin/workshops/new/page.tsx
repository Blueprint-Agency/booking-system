"use client";
import { Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { WorkshopEditor } from "@/components/workshops/workshop-editor";
import { workshopListBack } from "@/lib/workshop-prices";

/** A new workshop, started from Workshops & retreats with no slot picked: its days are all chosen in the form. */
export default function NewWorkshopFromListPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-paper" />}>
      <NewWorkshop />
    </Suspense>
  );
}

function NewWorkshop() {
  const router = useRouter();
  const back = workshopListBack(useSearchParams().toString());
  return (
    <WorkshopEditor
      initial={null}
      back={back}
      onCancel={() => router.push(back.href)}
      onSave={() => router.push(back.href)}
    />
  );
}
