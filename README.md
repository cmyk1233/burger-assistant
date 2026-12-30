# Burger

Burger is an open-source desktop assistant with a React and TypeScript interface, a Rust/Tauri shell, and a local Node.js backend. It opens apps and websites, searches approved folders, answers from a local library, and supports optional local AI.

## Download Burger

Get the installer for your platform from [Releases](../../releases/latest). The Windows, macOS, and Linux builds include Node.js. Voice dictation and Windows media commands use Windows integrations. App and website launching, file search, and the knowledge library work across the supported desktops.

The full Windows ZIP contains the installer and a **Burger Library** folder. Extract them together and run setup. On first launch, Burger starts expanding and verifying the library. **Knowledge & Memory → Imports** shows progress and can also install an extracted `knowledge.sqlite.zst` or download the release library. Allow about 38 GiB for the compressed download and expanded database on the same drive. Existing libraries remain in place.

The compressed library distributes public source material with links and per-record licenses. The source editions are the [Wikimedia English dataset](https://huggingface.co/datasets/wikimedia/wikipedia), [Wikipedia content reuse terms](https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use), and [Stack Exchange public archives](https://archive.org/details/stackexchange) under [the applicable CC BY-SA versions](https://stackoverflow.com/help/licensing). The release archives exclude personal profiles, conversation history, local documents, and saved shortcuts.

The included runtime and dependencies have their own notices in the installation's `licenses` folder. Burger's source code is available under the [MIT License](LICENSE). Imported datasets and model weights have separate upstream licenses.

## Run from source

The Windows executable is at `src-tauri/target/debug/burger-desktop.exe` after a local debug build. It uses Node.js and the compiled worker in the workspace. Open **Knowledge & Memory** to browse records, manage imports and memory, and view live measurements.

To rebuild or develop the app, use Node.js 26 and install the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```powershell
npm.cmd ci
npm.cmd run tauri dev
```

`npm.cmd run dev` starts the mock browser preview on port 1420. Stop that preview before starting `tauri dev` on the same port. Build a Windows debug executable with `npm.cmd run tauri -- build --debug --no-bundle`.

Build a native installer with `npm run package:desktop`. This verifies the pinned Node runtime, generates dependency notices, then writes the installer and SHA-256 checksum to `release/`. Build each installer on the corresponding platform.

## Ask or control

- Open **Apps & Websites** to search apps registered with the Windows Start menu, bookmark a website, and favorite frequently used shortcuts. Try `Open Calculator`, `Launch Blender`, `Open the Discord app`, or `Visit GitHub`. Burger asks you to select an item when several apps match the same name.
- In **Computer Files**, allow folders or drive roots to search. Try `Find file called project notes`, then choose a result to preview or open. Search skips hidden and protected folders and stays on the device.
- On Windows, **Computer Files → Open windows** can inspect accessible buttons in an open app. Choose a window, then confirm the button you want Burger to press. The interface uses Windows UI Automation and keeps the window and button list local.
- When local evidence falls short, Burger can check Wikipedia or MDN and return a relevant answer with its source. Turn **Allow online research and approved downloads** off in Knowledge & Memory to keep searches local. Explicitly saved offline and privacy settings are respected.
- Press **Ctrl+K** to focus the command bar. Use **Space** or click Burger to talk, and press **Esc** to cancel. Native voice uses Windows speech recognition and read-aloud.
- Ask `What is the captial of frnace?` to try a misspelled question. Follow `What engine does a 2013 Ford Taurus Limited have?` with `How much horsepower does it make?` to test vehicle context. Use `Search the library for solar eclipses` for passages.
- Try `Open YouTube and search CORE and wait on their channel page`. Burger opens the verified CORE channel in your browser and leaves it open. Use `Open the YouTube channel @handle` to go directly to another channel, or `Search YouTube for a name` to open search results. [CORE channel](https://www.youtube.com/@createownruneverything)
- Burger can open websites, supported Windows apps and folders, set default playback volume, and pause an active media session. CORE channel verification uses a separate Edge window when Edge is available. The emergency stop ends Burger’s active automation. Documents and generated text are treated as input data to retrieval.

## Local library and model

Installed copies default to `%LOCALAPPDATA%\app.burger.desktop\data`. Development copies default to `data/` in the checkout. The full archive and its FTS5 index use `knowledge.sqlite`. `catalog.sqlite` stores managed content, sources, import jobs and vectors. `profile.sqlite` holds local settings, shortcuts, caches, aggregate telemetry, and Windows-protected personal memory. `answers.sqlite` remains available for previously sourced replies.

Burger checks exact and verified equivalent caches, then combines BM25, title correction, query expansion, and vector candidates with reciprocal rank fusion. Numerical values, model years, units, and negatives constrain verified answer reuse. The archive is full-text searchable. Vector coverage grows as jobs complete, and the dashboard counts only stored vectors. SQLite uses bounded pages and candidate batches. It searches small vector sets directly and uses indexed locality buckets with quantized cosine reranking as the index grows.

The default chat fallback is the installed Qwen3 GGUF model and the default embedding model is the installed Nomic GGUF. Optional Ollama runs against the loopback service and uses an installed local model. Online research is opt-in and limited to approved Wikimedia access. Current medical, legal, and rapidly changing questions require an authoritative source. This build has no paid inference route and records zero paid requests. [Gemini API age requirements](https://aistudio.google.com/docs/terms#age-requirements)

The Wikipedia snapshot is dated November 1, 2023. The Stack Exchange archives contain community questions and their accepted answers. Every record links back to its original page. [Wikimedia dataset](https://huggingface.co/datasets/wikimedia/wikipedia), [Stack Exchange archives](https://archive.org/details/stackexchange), [Stack Exchange licensing](https://stackoverflow.com/help/licensing)

The approved sources also include pinned editions of the Rust Reference, MDN Curriculum, Python 3.14 documentation, and USDA Foundation Foods. Local plain text, Markdown, reStructuredText, HTML, JSON, and JSONL imports are restricted to the folder selected in Settings. The website importer supports approved documentation and Wikipedia pages with robots checks. [Rust Reference license](https://github.com/rust-lang/reference), [MDN Curriculum license](https://github.com/mdn/curriculum/blob/main/LICENSE.md), [Python documentation license](https://docs.python.org/3/license.html), [USDA downloads](https://fdc.nal.usda.gov/download-datasets/)

To populate or resume the library, install Python 3.10 and put `7z`, `7zz`, or `7zr` on PATH. Imports preserve completed batches and use `data/import/` for resumable downloads. The size target includes the indexed text, source metadata, and full-text index.

```powershell
py -3.10 -m pip install -r backend/knowledge/requirements.txt
py -3.10 -u backend/knowledge/import_library.py --target-gib 25 --workers 8
```

Use `--all` to import the full configured source list. For a different data location, set `BURGER_DATA_DIR` for Burger and pass the same path to the importer with `--directory`.

The dashboard can schedule that same bulk importer. It preserves completed batches and partial downloads when paused. Dataset archives use checksums where data publishers or the pinned Burger manifest supply one. Scheduled backups cover the managed catalog and profile. Choose **Include the full archive** and a sufficiently large destination for a complete backup. Restores open in a separate folder. The data-location setting uses the selected folder at the next launch and leaves the model files in the original app data folder.

From a source checkout, set up local inference with `powershell.exe -NoProfile -File backend/knowledge/setup-model.ps1`. For the installed app, set `$env:BURGER_DATA_DIR = Join-Path $env:LOCALAPPDATA 'app.burger.desktop/data'` first. Pass `-Cpu` for the CPU-only runtime. The script verifies model and runtime files before use. You can also select a locally installed Ollama model in **Knowledge & Memory → Settings**. [Qwen3](https://huggingface.co/Qwen/Qwen3-4B-GGUF), [Nomic embeddings](https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF), [llama.cpp release](https://github.com/ggml-org/llama.cpp/releases/tag/b13774)

Private conversation mode keeps request context and answer reuse in RAM for the current session. Encryption protects saved personal memories and opted-in conversation history for the current Windows account. Export explicitly creates readable JSON. A deleted memory is removed from the active profile; retained backups are controlled separately.

## Source selection

| Source family | Selection |
| --- | --- |
| Wikipedia and Stack Exchange | Installed archive and resumable importer using published archives. Accepted answers keep question and answer links. |
| Wikidata, Wikibooks and Wiktionary | Wikidata is used for a credited structured fact. Wikibooks and Wiktionary are candidates for dedicated importers that preserve attribution and revision metadata. [Wikimedia dumps](https://meta.wikimedia.org/wiki/Data_dumps), [Wikidata CC0](https://meta.wikimedia.org/wiki/Training_modules/dashboard/slides/12402-open-wikidata/en) |
| Official docs, educational resources and technical manuals | Pinned Python, Rust and MDN files are imported. The Ford vehicle examples cite manufacturer specifications. OpenStax and Microsoft Learn require source-specific review before bulk ingestion. [OpenStax license](https://help.openstax.org/s/article/Licensing-information-of-OpenStax-textbooks), [Microsoft Learn terms](https://learn.microsoft.com/en-us/legal/termsofuse), [Windows docs license](https://github.com/MicrosoftDocs/windows-dev-docs/blob/docs/LICENSE) |
| Government, scientific and geographic information | USDA Foundation Foods is approved as structured data. Additional USGS data requires checking each release’s licensing and third-party data notices. [USDA licensing](https://fdc.nal.usda.gov/), [USGS data licensing](https://www.usgs.gov/data-management/data-licensing) |
| Public-domain books and hosted Q&A | The Gutenberg catalog is a candidate through its permitted bulk access channels. Hosted datasets are allowlisted only after reviewing the specific dataset’s licensing and provenance. [Gutenberg bulk access policy](https://www.gutenberg.org/policy/robot_access.html), [Wikipedia dataset card](https://huggingface.co/datasets/wikimedia/wikipedia) |

## Tests and benchmark

`npm.cmd test` runs the automated storage, retrieval, cache, privacy, command, recovery, and importer tests. `npm.cmd run benchmark` runs against the installed archive and writes `data/benchmark-latest.json`.

The benchmark labels its title-variant workload separately from technical full-text and hybrid queries. It records latency distributions, warm RAM cache measurements, retrieval recall, and process memory. The title workload is a source retrieval measurement. General answer accuracy and hypothetical API savings require separate ground truth and a comparable paid model.
