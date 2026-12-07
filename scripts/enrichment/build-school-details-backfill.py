"""Build the school details backfill and its audit without connecting to D1."""

import argparse
import csv
import io
import json
import re
from collections import Counter
from pathlib import Path
from zipfile import ZipFile


DATA = Path(__file__).resolve().parents[2] / "data"
FIELDS = (
    "street_address", "postal_code", "address_type", "latitude", "longitude",
    "enrollment_count",
)
PO_BOX = re.compile(r"\b(?:P\.?\s*O\.?|POST OFFICE)\s*BOX\b", re.IGNORECASE)


def index_rows(rows, id_field, ids, select=None):
    index = {}
    for row in rows:
        key = row[id_field].strip()
        if key in ids and (select is None or select(row)):
            if key in index:
                raise ValueError(f"Multiple rows for {id_field} {key}")
            index[key] = row
    return index


def read_csv(path, id_field, ids, select=None):
    with path.open(encoding="utf-8-sig", newline="") as source:
        return index_rows(csv.DictReader(source), id_field, ids, select)


def postal_code(value):
    match = re.fullmatch(r"(?!00000)([0-9]{5})(?:-[0-9]{4})?", value.strip())
    return match[1] if match else None


def street_address(*lines):
    return ", ".join(line.strip() for line in lines if any(c.isalpha() for c in line)) or None


def coordinate_pair(latitude, longitude):
    try:
        lat, lon = float(latitude), float(longitude)
    except ValueError:
        return None, None
    if -90 <= lat <= 90 and -180 <= lon <= 180 and (lat, lon) != (0, 0):
        return lat, lon
    return None, None


def enrollment(value):
    count = value.strip()
    return int(count) if re.fullmatch(r"[0-9]+", count) else None


def school_details(source, row, region, edge, ccd, ipeds):
    if source == "CCD":
        key = row["NCESSCH"].strip()
        address = street_address(row["LSTREET1"], row["LSTREET2"], row["LSTREET3"])
        postal = postal_code(row["LZIP"])
        address_type = "campus"
        lat, lon = edge.get(key, (None, None))
        count = enrollment(ccd.get(key, {}).get("STUDENT_COUNT", ""))
    elif source == "IPEDS":
        key = row["UNITID"].strip()
        address, postal = street_address(row["ADDR"]), postal_code(row["ZIP"])
        address_type = "mailing" if PO_BOX.search(address or "") else "campus"
        lat, lon = coordinate_pair(row["LATITUDE"], row["LONGITUD"])
        count = enrollment(ipeds.get(key, {}).get("EFTOTLT", ""))
    else:
        address = street_address(row["PL_ADD"])
        if address:
            city, state = row["PL_CIT"], row["PL_STABB"]
            postal, address_type = postal_code(row["PL_ZIP"]), "campus"
        else:
            city, state = row["PCITY"], row["PSTABB"]
            address = street_address(row["PADDRS"])
            postal, address_type = postal_code(row["PZIP"]), "mailing"
        lat, lon = coordinate_pair(row["LATITUDE24"], row["LONGITUDE24"])
        count = enrollment(row["NUMSTUDS"])
        # Address and ZIP share the catalog city/state. Flag conflicting source data.
        if (city.strip().casefold(), state.strip().upper()) != region:
            return (None, None, None, lat, lon, count), "address_city_or_state_conflict"

    issue = ""
    if address_type == "campus" and PO_BOX.search(address or ""):
        address_type = "mailing"
        issue = "post_office_box"
    return (address, postal, address_type if address or postal else None, lat, lon, count), issue


def sql_value(value):
    if value is None:
        return "NULL"
    if isinstance(value, str):
        if "\0" in value:
            raise ValueError("NUL in SQL text value")
        return "'" + value.replace("'", "''") + "'"
    return str(value)


def write_sql(output_dir, rows):
    columns = ", ".join(
        f"column{position} AS {field}"
        for position, field in enumerate(("source", "source_id", *FIELDS), start=1)
    )
    # Keep address components and coordinates together when filling missing data.
    groups = (
        (("street_address", "postal_code", "address_type"), "address_type"),
        (("latitude", "longitude"), "latitude"),
        (("enrollment_count",), "enrollment_count"),
    )
    assignments, eligible = [], []
    for fields, required in groups:
        blank = " AND ".join(f"school.{field} IS NULL" for field in fields)
        condition = f"{blank} AND incoming.{required} IS NOT NULL"
        eligible.append(f"({condition})")
        assignments.extend(
            f"{field} = iif({condition}, incoming.{field}, school.{field})"
            for field in fields
        )
    set_fields, eligible_groups = ", ".join(assignments), " OR ".join(eligible)
    statements = []
    for offset in range(0, len(rows), 250):
        values = ", ".join(
            "(" + ", ".join(map(sql_value, row)) + ")"
            for row in rows[offset:offset + 250]
        )
        statements.append(
            f"UPDATE educational_institutions AS school SET {set_fields}, "
            f"updated_at = CURRENT_TIMESTAMP FROM (SELECT {columns} FROM (VALUES {values})) AS incoming "
            "WHERE school.source = incoming.source AND school.source_id = incoming.source_id "
            f"AND ({eligible_groups});\n"
        )
    batch_dir = output_dir / "batches"
    batch_dir.mkdir(exist_ok=True)
    batches = {
        batch_dir / f"{index:03}.sql": "".join(statements[offset:offset + 16])
        for index, offset in enumerate(range(0, len(statements), 16), start=1)
    }
    stale = set(batch_dir.glob("*.sql")) - batches.keys()
    if stale:
        raise ValueError(f"{batch_dir} has stale SQL batches. Choose a fresh --output-dir.")
    for path, sql in batches.items():
        path.write_text(sql, encoding="utf-8", newline="\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, required=True, help=(
        "Wrangler D1 JSON results for SELECT source, source_id, city, state "
        "FROM educational_institutions"
    ))
    parser.add_argument("--ccd-membership", type=Path, default=DATA / "tmp/ccd-membership-school-totals.csv",
                        help="Extracted CCD membership CSV or a CSV filtered to school totals")
    parser.add_argument("--output-dir", type=Path, default=DATA / "audits/school-details")
    args = parser.parse_args()

    catalog = {}
    for row in json.loads(args.catalog.read_text(encoding="utf-8-sig"))[0]["results"]:
        key = row["source"], row["source_id"]
        if key in catalog:
            raise ValueError(f"Duplicate catalog source and ID: {key}")
        catalog[key] = ((row["city"] or "").strip().casefold(), (row["state"] or "").strip().upper())

    specs = {
        "CCD": ("public_highschools.csv", "NCESSCH", "SCH_NAME"),
        "IPEDS": ("colleges.csv", "UNITID", "INSTNM"),
        "PSS": ("private_highschools.csv", "PPIN", "PINST"),
    }
    unexpected = {source for source, _ in catalog} - specs.keys()
    if not catalog or unexpected:
        raise ValueError(f"Empty catalog or unsupported sources: {sorted(unexpected)}")
    ids = {source: {key for origin, key in catalog if origin == source} for source in specs}
    ccd = read_csv(args.ccd_membership, "NCESSCH", ids["CCD"], lambda row: (
        row["TOTAL_INDICATOR"] == "Education Unit Total" and row["DMS_FLAG"] == "Reported"
    ))
    with ZipFile(DATA / "tmp/EF2024A.zip") as archive, archive.open("ef2024a.csv") as raw:
        ipeds = index_rows(csv.DictReader(io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")),
                           "UNITID", ids["IPEDS"], lambda row: row["EFALEVEL"] == "1" and row["XEFTOTLT"] == "R")
    edge = {}
    with ZipFile(DATA / "tmp/nukleio-edge-2425-coverage.zip") as archive, archive.open("EDGE_GEOCODE_PUBLICSCH_2425.TXT") as raw:
        for row in csv.reader(io.TextIOWrapper(raw, encoding="utf-8-sig", newline=""), delimiter="|"):
            if row and row[0] in ids["CCD"]:
                if row[0] in edge:
                    raise ValueError(f"Duplicate EDGE school ID: {row[0]}")
                edge[row[0]] = coordinate_pair(row[12], row[13])

    updates, audit = [], []
    for source, (filename, id_field, name_field) in specs.items():
        source_rows = read_csv(DATA / filename, id_field, ids[source])
        missing = ids[source] - source_rows.keys()
        if missing:
            raise ValueError(f"{source}: {len(missing)} catalog IDs missing from {filename}")
        coverage = Counter()
        for key, row in sorted(source_rows.items()):
            details, issue = school_details(source, row, catalog[source, key], edge, ccd, ipeds)
            updates.append((source, key, *details))
            audit.append((source, key, row[name_field], *details, issue))
            coverage.update(field for field, value in zip(FIELDS, details) if value is not None)
        print(f"{source} ({len(source_rows)} schools): " + ", ".join(
            f"{field}={coverage[field]}" for field in FIELDS
        ))

    args.output_dir.mkdir(parents=True, exist_ok=True)
    write_sql(args.output_dir, updates)
    with (args.output_dir / "school-details-review.csv").open("w", encoding="utf-8-sig", newline="") as output:
        writer = csv.writer(output)
        writer.writerow(("source", "source_id", "name", *FIELDS, "location_issue"))
        writer.writerows(audit)
    print(f"Prepared {len(updates)} school details in {args.output_dir}")


if __name__ == "__main__":
    main()
