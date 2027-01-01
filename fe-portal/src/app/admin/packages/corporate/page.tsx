"use client";
import { Link } from "@/components/ui/link";
import { buttonStyles, Cell, ColumnHead, NARROW, PageHeader, PRESSED, RowLink, TableHead, TableRow, WIDE } from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { showsEntity, useEntityFilter } from "@/components/packages/entity-filter";
import { StagedList } from "@/components/packages/staged-list";
import { packageEntityFromApi } from "@/lib/entities";
import { formatDate, formatSgd } from "@/lib/formatters";
import { useList } from "@/lib/use-list";

const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_8rem_7rem]";
const WITH_ENTITY = "@[640px]:grid-cols-[minmax(0,1fr)_10rem_8rem_7rem]";

interface ApiCorporatePackage {
  id: string;
  // Optional: an API that predates Entities does not send them.
  entity_id?: string | null;
  entity?: { id: string; name: string; slug: string } | null;
  name: string;
  description: string | null;
  price_sgd: string;
  status: "active" | "archived";
  archived_at: string | null;
  created_at: string;
  created_by_staff_id: string | null;
}

/** Corporate packages are seen by admins alone, never by members. */
export default function CorporatePackagesListPage() {
  const timezone = useStudioZone();
  const list = useList(
    "corporate-packages",
    async (api) => {
      const res = await api.get<{ corporatePackages: ApiCorporatePackage[] }>("/portal/admin/corporate-packages");
      return res.corporatePackages.map((p) => ({ ...p, ...packageEntityFromApi(p) }));
    },
    { scope: "corporate-packages" },
  );
  const entity = useEntityFilter();
  const withEntity = showsEntity(entity.entities, list.data);
  const columns = withEntity ? WITH_ENTITY : COLUMNS;

  return (
    <div>
      <PageHeader
        title="Corporate packages"
        actions={
          <Link href="/admin/packages/corporate/new" className={buttonStyles()}>
            Add package
          </Link>
        }
        overTabs
      />
      <StagedList label="Corporate packages" noun="packages" list={list} entity={entity}>
        {(packages) => (
          <>
            <TableHead columns={columns}>
              <ColumnHead>Package</ColumnHead>
              {withEntity && <ColumnHead>Entity</ColumnHead>}
              <ColumnHead>Created</ColumnHead>
              <ColumnHead end>Price</ColumnHead>
            </TableHead>
            {packages.map((p) => {
              const created = formatDate(timezone, p.created_at, "d MMM yyyy");
              return (
                <TableRow key={p.id} columns={columns} className={PRESSED}>
                  <Cell>
                    <RowLink href={`/admin/packages/corporate/${p.id}/edit`}>{p.name}</RowLink>
                    <p className={`${NARROW} text-xs text-muted`}>
                      {withEntity && p.entityName ? `${p.entityName}, created ${created}` : `Created ${created}`}
                    </p>
                  </Cell>
                  {withEntity && <Cell className={WIDE}>{p.entityName ?? "–"}</Cell>}
                  <Cell className={WIDE}>{created}</Cell>
                  <Cell end className="whitespace-nowrap font-semibold">
                    {formatSgd(Number(p.price_sgd))}
                  </Cell>
                </TableRow>
              );
            })}
          </>
        )}
      </StagedList>
    </div>
  );
}
