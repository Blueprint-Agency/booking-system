"use client";
import { use, useEffect, useState } from "react";
import Link from "next/link";
import { ChevronLeft, Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui";
import { ReceiptDocument } from "@/components/receipts/receipt-document";
import { ReceiptStatusBadge } from "@/components/receipts/receipt-status-badge";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { downloadFile } from "@/lib/download";
import { getPortalToken } from "@/lib/portal-auth";
import { receiptKindLabel, type Receipt } from "@/lib/receipts";

/**
 * One Receipt, exactly as the member sees it on their own account: the
 * same payload, the same PDF, and the Receipt itself framed from the same
 * `html` the backend draws for the member's page and the email, so the two
 * pages cannot show it differently. Everything on it is what the studio wrote
 * when the purchase was paid; nothing is worked out here, and nothing on it
 * can be edited.
 */
export default function AdminReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { api } = useWorkspace();
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [failure, setFailure] = useState<"missing" | "error" | null>(null);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    api
      .get<Receipt>(`/portal/admin/receipts/${id}`)
      .then((res) => !cancelled && setReceipt(res))
      .catch((err) => {
        if (cancelled) return;
        const code = err instanceof ApiError ? (err.body as { error?: string } | null)?.error : undefined;
        setFailure(code === "receipt_not_found" ? "missing" : "error");
      });
    return () => {
      cancelled = true;
    };
  }, [api, id]);

  // The PDF is behind the staff session, so it is fetched with it rather than linked to.
  const downloadPdf = async (of: Receipt) => {
    setDownloading(true);
    try {
      await downloadFile(getPortalToken, `/portal/admin/receipts/${of.id}/pdf`, {
        fallbackName: `${of.number}.pdf`,
        failure: "The receipt could not be downloaded.",
      });
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : "The receipt could not be downloaded.");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div>
      <Link
        href="/admin/receipts"
        className="-ml-1 mb-3 inline-flex min-h-9 pointer-coarse:min-h-tap items-center gap-0.5 rounded-md pr-2 text-sm font-medium text-muted hover:text-ink"
      >
        <ChevronLeft className="h-4 w-4" />
        Receipts
      </Link>

      {!receipt && !failure && (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card py-16 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading receipt…
        </div>
      )}

      {failure && (
        <div role="alert" className="rounded-lg border border-error/30 bg-error/5 p-3 text-sm text-error">
          {failure === "missing"
            ? "There is no such receipt at this studio."
            : "The receipt could not be loaded. Refresh in a moment."}
        </div>
      )}

      {receipt && (
        <>
          <h1 className="sr-only">Receipt {receipt.number}</h1>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            {/* What the studio's staff need beside the member's own view of it. */}
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <ReceiptStatusBadge status={receipt.status} />
              <span>{receiptKindLabel(receipt.kind)}</span>
              {!receipt.buyer.name && !receipt.buyer.email && <span>· A member since permanently deleted</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" disabled={downloading} onClick={() => void downloadPdf(receipt)}>
                <Download className="h-4 w-4" aria-hidden />
                {downloading ? "Preparing PDF…" : "Download PDF"}
              </Button>
            </div>
          </div>

          {/* The paper keeps its own width, in the middle of the page. */}
          <div className="flex justify-center">
            <div className="w-full max-w-2xl">
              <ReceiptDocument html={receipt.html} title={`Receipt ${receipt.number}`} />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
