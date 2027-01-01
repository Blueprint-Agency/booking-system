"use client";
import { useState } from "react";
import { FilterBar, FilterSelect, namedOptions } from "@/components/ui";
import { ALL_ENTITIES, showEntityFilter, type Entity } from "@/lib/entities";
import { useEntities } from "@/lib/use-entities";

export interface EntityFilterState {
  entities: readonly Entity[];
  value: string;
  onChange: (entityId: string) => void;
}

/** The Entity a packages list is narrowed to, and the studio's Entities, kept on screen while `reload` reads them again. */
export function useEntityFilter(): EntityFilterState & { reload: () => void } {
  const { entities: read, status, reload } = useEntities();
  const [entities, setEntities] = useState<Entity[]>([]);
  if (status === "loaded" && read !== entities) setEntities(read);
  const [value, onChange] = useState<string>(ALL_ENTITIES);
  return { entities, value, onChange, reload };
}

/** The filter over a packages list. Hidden for a studio with one Entity, where it would filter nothing. */
export function EntityFilter({ entities, value, onChange }: EntityFilterState) {
  if (!showEntityFilter(entities)) return null;
  return (
    <FilterBar on={value === ALL_ENTITIES ? 0 : 1}>
      <FilterSelect
        label="Filter by entity"
        value={value}
        onChange={onChange}
        options={[{ value: ALL_ENTITIES, label: "All entities" }, ...namedOptions(entities)]}
      />
    </FilterBar>
  );
}

/** Whether a list says each package's Entity: there is more than one, if only among the packages (one since archived). */
export function showsEntity(entities: readonly Entity[], packages: readonly { entityId?: string | null }[] | null): boolean {
  return showEntityFilter(entities) || new Set((packages ?? []).map((p) => p.entityId).filter(Boolean)).size > 1;
}
