import type { AuthorityRow } from "./authority.ts";

type Rows = Readonly<Record<string, readonly AuthorityRow[]>>;

interface MaterialBasis {
  draft: boolean;
  confirmed: boolean;
}

/** 当前授权快照中的有效包件物料关系。相同包件和物料 ID 只保留一项，分别记下两种依据。 */
export function indexPackageMaterials(rows: Rows, onlyPackageId?: string): ReadonlyMap<string, ReadonlyMap<string, Readonly<MaterialBasis>>> {
  const projectIds = new Set((rows.projects ?? []).map(row => row.id));
  const validPackages = new Set((rows.packages ?? []).filter(({ id, values }) =>
    (onlyPackageId === undefined || id === onlyPackageId) &&
    typeof values.project === "string" && projectIds.has(values.project)).map(row => row.id));
  const validMaterials = new Set((rows.materials ?? []).map(row => row.id));
  const byPackage = new Map<string, Map<string, MaterialBasis>>();
  if (validPackages.size === 0 || validMaterials.size === 0) return byPackage;
  const recordBasis = (pkg: unknown, material: unknown, kind: keyof MaterialBasis) => {
    if (typeof pkg !== "string" || !validPackages.has(pkg)
      || typeof material !== "string" || !validMaterials.has(material)) return false;
    let choices = byPackage.get(pkg);
    if (!choices) byPackage.set(pkg, choices = new Map());
    let basis = choices.get(material);
    if (!basis) choices.set(material, basis = { draft: false, confirmed: false });
    basis[kind] = true;
    return true;
  };

  const validDrafts = new Map<string, AuthorityRow>();
  for (const draft of rows.package_materials ?? []) {
    if (recordBasis(draft.values.package, draft.values.material, "draft")) validDrafts.set(draft.id, draft);
  }
  for (const { values } of rows.obligations ?? []) {
    const { package: pkg, material, source_key, draft_source } = values;
    if (values.confirmed !== "1" || typeof source_key !== "string" || !source_key.trim()) continue;
    if (draft_source != null && draft_source !== "") {
      const draft = typeof draft_source === "string" ? validDrafts.get(draft_source) : undefined;
      if (!draft || source_key !== draft_source || draft.values.package !== pkg || draft.values.material !== material) continue;
    }
    recordBasis(pkg, material, "confirmed");
  }
  return byPackage;
}
