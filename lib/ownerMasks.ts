// Per-property owner privacy overrides (data/privacy/owner-masks.json): a BBL listed there shows
// its override name instead of the City's owner string on every surface. Applied twice: in the
// ETL (scripts/etl/transform.ts) so reloads never store the original name, and here at read time
// so a database built before the request (production Turso included) never shows it either.
import masksFile from "../data/privacy/owner-masks.json";

export const OWNER_MASKS: Readonly<Record<string, string>> = (masksFile as { masks: Record<string, string> }).masks;
export const MASKED_BBLS: readonly string[] = Object.keys(OWNER_MASKS);

/** The override name for a BBL (bare 10 digits or bbl_full), or undefined if not masked. */
export function ownerMaskFor(bbl: string | null | undefined): string | undefined {
  if (!bbl) return undefined;
  return OWNER_MASKS[String(bbl).slice(0, 10)];
}

/** Returns the row with owner fields replaced and owner-group linking removed when its BBL is masked. */
export function maskOwnerRow<T extends { bbl: string; owner_raw?: string | null }>(row: T): T {
  const name = ownerMaskFor(row.bbl);
  if (name === undefined) return row;
  const out: Record<string, unknown> = { ...row, owner_raw: name };
  if ("owner_normalized" in out) out.owner_normalized = name;
  if ("owner_group_id" in out) out.owner_group_id = null;
  return out as T;
}

/**
 * SQL guard for FTS text searches: masked BBLs match only on their address, never on the stored
 * owner text, so searching the original name finds nothing. Append with AND; `q` is the user's
 * text query (already phrase-quoted by ftsQuery).
 */
export function ftsOwnerMaskGuard(ftsPhrase: string): { sql: string; args: string[] } {
  if (MASKED_BBLS.length === 0) return { sql: "1=1", args: [] };
  return {
    sql: `(bbl NOT IN (${MASKED_BBLS.map(() => "?").join(",")}) OR id IN (SELECT rowid FROM properties_fts WHERE properties_fts MATCH ?))`,
    args: [...MASKED_BBLS, `full_address : ${ftsPhrase}`],
  };
}
