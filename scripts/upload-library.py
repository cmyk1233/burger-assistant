"""Publish the full library's raw Zstandard stream in GitHub-sized release assets."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
from zipfile import ZipFile

archive, gh = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
repo, tag = "cmyk1233/burger-assistant", "library-2023.11"
stage = archive.parent / ".library-upload"
stage.mkdir(exist_ok=True)
size = 1792 * (1 << 20)
release = json.loads(subprocess.check_output([gh, "release", "view", tag, "-R", repo, "--json", "assets"]))
uploaded = {entry["name"]: entry["size"] for entry in release["assets"] if entry.get("state") == "uploaded"}
with ZipFile(archive) as zipfile, archive.open("rb") as stream:
    entry = zipfile.getinfo("Burger Library/knowledge.sqlite.zst")
    stream.seek(entry.header_offset)
    header = stream.read(30)
    if header[:4] != b"PK\x03\x04" or entry.compress_type != 0:
        raise RuntimeError("The release pack must store the pre-compressed library unchanged.")
    offset = entry.header_offset + 30 + sum(struct.unpack_from("<HH", header, 26))
    total = entry.file_size


def send(index):
    path = stage / f"burger-knowledge.zst.part{index + 1:02d}"
    length = min(size, total - index * size)
    if uploaded.get(path.name) == length:
        path.unlink(missing_ok=True)
        return
    if shutil.disk_usage(stage).free < length + (512 << 20):
        raise RuntimeError("Not enough space to stage another release part.")
    if not path.exists() or path.stat().st_size != length:
        with archive.open("rb") as source, path.open("wb") as out:
            source.seek(offset + index * size)
            remaining = length
            while remaining:
                data = source.read(min(4 << 20, remaining))
                if not data:
                    raise RuntimeError("The local release pack ended early.")
                out.write(data)
                remaining -= len(data)
    print(f"Uploading part {index + 1}, {length:,} bytes.", flush=True)
    subprocess.run([gh, "release", "upload", tag, path, "--clobber", "-R", repo], check=True)
    path.unlink()
    print(f"Uploaded part {index + 1}.", flush=True)


with ThreadPoolExecutor(max_workers=2) as pool:
    list(pool.map(send, range((total + size - 1) // size)))
print("All offline library parts uploaded.", flush=True)
