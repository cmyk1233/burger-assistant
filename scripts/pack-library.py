"""Pack Burger's indexed public import database directly into a ZIP64 release (Python 3.14+)."""
import hashlib
import json
import sqlite3
import sys
from compression import zstd
from pathlib import Path
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
source = root / "data/knowledge.sqlite"
target = Path(sys.argv[1])
target.parent.mkdir(parents=True, exist_ok=True)
expected = {"documents", "documents_title", "documents_fts", "index_document", "imports",
            "sqlite_autoindex_documents_1", "sqlite_autoindex_imports_1",
            *("documents_fts_" + suffix for suffix in ("data", "idx", "docsize", "config"))}
sites = {"English Wikipedia", "askubuntu.com", "superuser.com",
         *(name + ".stackexchange.com" for name in
           "astronomy earthscience cooking biology travel bicycles physics english gaming diy".split())}

# The legacy database is dedicated to the published dumps. Profile and catalog
# files also contain user-specific data and must never be packed by this writer.
with sqlite3.connect(source.as_uri() + "?mode=rw", uri=True) as db:
    db.execute("pragma wal_checkpoint(truncate)")
    db.execute("begin immediate")
    wal = Path(str(source) + "-wal")
    if wal.exists() and wal.stat().st_size:
        raise RuntimeError("Pause the importer and close active archive writes first.")
    if {r[0] for r in db.execute("select name from sqlite_schema")} != expected:
        raise RuntimeError("Unexpected schema in the public archive.")
    counts = dict(db.execute("select collection,sum(documents) from imports group by collection"))
    if not counts or not counts.keys() <= sites:
        raise RuntimeError("Only known public source collections can be released.")
    invalid = db.execute("""select 1 from documents where collection not in (select collection from imports)
        or not ((collection='English Wikipedia' and kind='article' and url like 'https://en.wikipedia.org/%')
            or (kind='qa' and url like 'https://'||collection||'/a/%' and question_url like 'https://'||collection||'/q/%'))
        or license not like 'CC BY-SA%' limit 1""").fetchone()
    if invalid:
        raise RuntimeError("An archive entry failed the public-source check.")
    digest = hashlib.sha256()
    with ZipFile(target, "x", allowZip64=True) as archive:
        with archive.open("Burger Library/knowledge.sqlite.zst", "w", force_zip64=True) as output:
            options = {zstd.CompressionParameter.compression_level: 3, zstd.CompressionParameter.nb_workers: 3}
            with zstd.ZstdFile(output, "wb", options=options) as compressor, source.open("rb") as stream:
                while block := stream.read(4 << 20):
                    digest.update(block)
                    compressor.write(block)
        manifest = {"bytes": source.stat().st_size, "compressedBytes": archive.getinfo("Burger Library/knowledge.sqlite.zst").file_size,
                    "sha256": digest.hexdigest(), "collections": counts}
        archive.writestr("Burger Library/sources.json", json.dumps(manifest, indent=2))
    (root / "backend/knowledge/release-library.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Packed {sum(counts.values()):,} records into {target.stat().st_size:,} bytes.")
