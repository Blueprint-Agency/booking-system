"use client";
import { use, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button, ContentLoading, Notice, PageHeader } from "@/components/ui";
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
      <PageHeader
        back={{ href: "/admin/receipts", label: "Receipts" }}
        title={receipt ? `Receipt ${receipt.number}` : "Receipt"}
        tag={receipt && <ReceiptStatusBadge status={receipt.status} />}
        // What the studio's staff need beside the member's own view of it.
        facts={
          receipt &&
          [receiptKindLabel(receipt.kind), !receipt.buyer.name && !receipt.buyer.email && "a member since permanently deleted"]
            .filter(Boolean)
            .join(", ")
        }
        actions={
          receipt && (
            <Button variant="secondary" disabled={downloading} onClick={() => void downloadPdf(receipt)}>
              {downloading ? "Preparing PDF…" : "Download PDF"}
            </Button>
          )
        }
      />

      {!receipt && !failure && <ContentLoading label="Loading the receipt" />}

      {failure && (
        <Notice tone="red">
          {failure === "missing"
            ? "There is no such receipt at this studio."
            : "The receipt could not be loaded. Refresh in a moment."}
        </Notice>
      )}

      {receipt && (
        // As wide as the sheet of A4 the Receipt is drawn on, 210 mm, in the middle of the page.
        <div className="flex justify-center">
          <div className="w-full max-w-[794px]">
            <ReceiptDocument html={receipt.html} title={`Receipt ${receipt.number}`} />
          </div>
        </div>
      )}
    </div>
  );
}
