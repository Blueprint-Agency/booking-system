"use client";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { EditWorkshop } from "@/components/workshops/edit-workshop";
import { workshopListBack } from "@/lib/workshop-prices";

/** The editor opened from Workshops & Retreats: saving or leaving goes back to the list where it was. */
export default function EditWorkshopFromListPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-paper" />}>
      <FromList />
    </Suspense>
  );
}

function FromList() {
  return <EditWorkshop back={workshopListBack(useSearchParams().toString())} />;
}
