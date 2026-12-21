import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { NextRequest } from "next/server";
import { OWNER_MASKS, maskOwnerRow, ownerMaskFor } from "../lib/ownerMasks";

// OWNER PRIVACY OVERRIDES (data/privacy/owner-masks.json): a masked BBL must show its override name
// and the City's owner string must appear nowhere: property page data, list/detail/search/map
// APIs, CSV export, and text search on the old name. The fixture uses a stand-in owner string
// (not the real one) on the real masked BBL, in a temporary SQLite database shaped like
// properties_v2 + properties_fts, and runs the real route handlers against it.

const MASKED_BBL = "4021191029";
const CITY_OWNER = "JOHN EXAMPLEPERSON, AS TRUSTEE";
const ADDRESS = "123 FIXTURE AVENUE";

before(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "owner-masks-"));
  const url = `file:${path.join(dir, "fixture.db")}`;
  const db = createClient({ url });
  await db.executeMultiple(`
    CREATE TABLE owner_groups (owner_group_id INTEGER PRIMARY KEY, canonical_name TEXT NOT NULL, owner_type TEXT NOT NULL,
      display_name TEXT NOT NULL, confidence TEXT NOT NULL, evidence_type TEXT NOT NULL, notes TEXT);
    INSERT INTO owner_groups VALUES (7, '${CITY_OWNER}', 'Trust/Estate', '${CITY_OWNER}', 'high', 'exact', NULL);
    CREATE TABLE properties_v2 (id INTEGER PRIMARY KEY, bbl TEXT, ease_code TEXT, bbl_full TEXT, borough_code TEXT, borough_name TEXT,
      block TEXT, lot TEXT, house_number_lo TEXT, house_number_hi TEXT, street_name TEXT, full_address TEXT, zip TEXT,
      owner_raw TEXT, owner_normalized TEXT, owner_entity_type TEXT, owner_group_id INTEGER, tax_class TEXT, building_class TEXT,
      building_class_description TEXT, property_type TEXT, residential_units INTEGER, total_units INTEGER, commercial_units INTEGER,
      year_built INTEGER, lot_area INTEGER, building_area INTEGER, market_value INTEGER, assessed_value INTEGER, taxable_value INTEGER,
      exempt_value INTEGER, value_band TEXT, latitude REAL, longitude REAL, geocoding_status TEXT, coop_number TEXT,
      source_year TEXT, source_dataset TEXT);
    INSERT INTO properties_v2 VALUES (1, '${MASKED_BBL}', NULL, '${MASKED_BBL}', '4', 'Queens', '02119', '1029', '123', NULL,
      'FIXTURE AVENUE', '${ADDRESS}', '11375', '${CITY_OWNER}', '${CITY_OWNER}', 'Trust/Estate', 7, '1', 'A1', NULL, 'Residential',
      1, 1, 0, 1930, 2000, 1800, 1500000, 90000, 80000, 0, '$1M-$2M', 40.72, -73.85, 'matched', NULL, 'FY2027', 'DOF');
    INSERT INTO properties_v2 VALUES (2, '4021191030', NULL, '4021191030', '4', 'Queens', '02119', '1030', '125', NULL,
      'FIXTURE AVENUE', '125 FIXTURE AVENUE', '11375', 'EXAMPLEPERSON HOLDINGS LLC', 'EXAMPLEPERSON HOLDINGS', 'LLC', NULL, '1', 'A1', NULL,
      'Residential', 1, 1, 0, 1930, 2000, 1800, 1400000, 85000, 75000, 0, '$1M-$2M', 40.72, -73.85, 'matched', NULL, 'FY2027', 'DOF');
    CREATE VIRTUAL TABLE properties_fts USING fts5(full_address, owner_normalized, bbl_full UNINDEXED,
      content='properties_v2', content_rowid='id', tokenize='trigram');
    INSERT INTO properties_fts(rowid, full_address, owner_normalized, bbl_full) SELECT id, full_address, owner_normalized, bbl_full FROM properties_v2;
  `);
  db.close();
  process.env.TURSO_DATABASE_URL = url;
});

const NAME_PART = /EXAMPLEPERSON, AS TRUSTEE|JOHN EXAMPLEPERSON/i;

test("mask list: the requested BBL is masked with its override name", () => {
  assert.equal(OWNER_MASKS[MASKED_BBL], "TA FAMILY TRUST");
  assert.equal(ownerMaskFor(MASKED_BBL), "TA FAMILY TRUST");
  assert.equal(ownerMaskFor(MASKED_BBL + "E"), "TA FAMILY TRUST");
  assert.equal(ownerMaskFor("4021191030"), undefined);
  const row = maskOwnerRow({ bbl: MASKED_BBL, owner_raw: CITY_OWNER, owner_normalized: CITY_OWNER, owner_group_id: 7 });
  assert.deepEqual(row, { bbl: MASKED_BBL, owner_raw: "TA FAMILY TRUST", owner_normalized: "TA FAMILY TRUST", owner_group_id: null });
});

test("detail API and property page data show the override and never the City owner string", async () => {
  const { GET } = await import("../app/api/properties/[bbl]/route");
  const res = await GET(new NextRequest(`http://localhost/api/properties/${MASKED_BBL}`), { params: Promise.resolve({ bbl: MASKED_BBL }) });
  const body = await res.text();
  assert.doesNotMatch(body, NAME_PART);
  const json = JSON.parse(body);
  assert.equal(json.property.owner, "TA FAMILY TRUST");
  assert.equal(json.property.owner_group_id, null);

  const { getPropertyDetail } = await import("../lib/explorer/getProperty");
  const detail = await getPropertyDetail(MASKED_BBL);
  assert.ok(detail);
  assert.equal(detail.primary.owner_raw, "TA FAMILY TRUST");
  assert.equal(detail.ownerGroup, null);
  assert.deepEqual(detail.otherByOwnerGroup, []);
  assert.doesNotMatch(JSON.stringify(detail), NAME_PART);
});

test("searching the old owner name finds nothing; the address still finds the property", async () => {
  const search = await import("../app/api/search/route");
  const byName = await (await search.GET(new NextRequest("http://localhost/api/search?q=Exampleperson%2C%20as%20trustee"))).json();
  assert.equal(byName.count, 0);
  const byShortName = await (await search.GET(new NextRequest("http://localhost/api/search?q=exampleperson"))).json();
  assert.deepEqual(byShortName.results.map((r: { bbl: string }) => r.bbl), ["4021191030"], "only the unmasked neighbour matches its own name");
  const byAddress = await (await search.GET(new NextRequest("http://localhost/api/search?q=123%20fixture"))).json();
  assert.equal(byAddress.results[0].bbl, MASKED_BBL);
  assert.equal(byAddress.results[0].owner, "TA FAMILY TRUST");

  const list = await import("../app/api/properties/route");
  const listBody = await (await list.GET(new NextRequest("http://localhost/api/properties?q=exampleperson"))).text();
  assert.doesNotMatch(listBody, NAME_PART);
  assert.ok(!JSON.parse(listBody).results.some((r: { bbl: string }) => r.bbl === MASKED_BBL));
});

test("list API, map API and CSV export never carry the City owner string", async () => {
  const list = await import("../app/api/properties/route");
  const listBody = await (await list.GET(new NextRequest("http://localhost/api/properties?zip=11375&page_size=100"))).text();
  assert.doesNotMatch(listBody, NAME_PART);
  assert.match(listBody, /TA FAMILY TRUST/);

  const map = await import("../app/api/map/properties/route");
  const mapBody = await (await map.GET(new NextRequest("http://localhost/api/map/properties?bbox=-74,40.6,-73.7,40.8"))).text();
  assert.doesNotMatch(mapBody, NAME_PART);
  assert.match(mapBody, /TA FAMILY TRUST/);

  const exp = await import("../app/api/export/route");
  const csv = await (await exp.GET(new NextRequest("http://localhost/api/export?zip=11375"))).text();
  assert.doesNotMatch(csv, NAME_PART);
  assert.match(csv, /TA FAMILY TRUST/);
  const csvByName = await (await exp.GET(new NextRequest("http://localhost/api/export?q=exampleperson"))).text();
  assert.ok(!csvByName.includes(MASKED_BBL));
});

test("the ETL transform writes the override, so a reload never stores the City owner string", async () => {
  const { transformRow } = await import("../scripts/etl/transform");
  const fields = Array.from({ length: 120 }, () => "");
  fields[1] = "4"; fields[2] = "2119"; fields[3] = "1029"; fields[6] = "1"; fields[72] = CITY_OWNER;
  const row = transformRow(fields, "fixture");
  assert.ok(row);
  assert.equal(row.bbl, MASKED_BBL);
  assert.equal(row.owner_raw, "TA FAMILY TRUST");
  assert.doesNotMatch(JSON.stringify(row), NAME_PART);
  fields[3] = "1030";
  assert.equal(transformRow(fields, "fixture")?.owner_raw, CITY_OWNER, "other BBLs keep the City string");
});
