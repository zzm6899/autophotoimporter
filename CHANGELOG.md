# Changelog

## Unreleased

## 1.5.22

### Improved
- **Cull** is now always on the main toolbar, in Simple and Pro mode. It opens the same preview, and nothing changes until you apply it.
- Click a photo in a cull preview to see it larger with face and people boxes. Use the arrow keys to move, Space to keep or drop a suggestion, and Esc to go back.

## 1.5.21

### Added
- Closed-eye detection. Faces that look closed-eyed get a badge, and bursts prefer the frame with more eyes open. It misses many blinks and can misread a squint or a big smile, so closed eyes alone never suggest a reject.
- CoreML face and person detection on Apple Silicon, used only when it matches the CPU result and is faster.
- Viewer zoom loads the photo's full resolution and shows how close you are to actual pixels.

### Improved
- Previews are kept ready in the direction you're moving, so photos sharpen sooner. HiDPI screens get larger previews and grid images.
- AI runs off the main thread, so culling stays responsive while photos are analysed.
- More small faces are found in group photos, at the cost of a longer analysis per photo. Existing photos are analysed once more after updating.
- Auto-cull compares sharpness and exposure within each burst, ignores distant strangers, keeps exposure brackets, and treats RAW+JPEG as one shot. It suggests more rejects than before; nothing is applied until you confirm.
- Picking, rating and undo are faster in large sessions. Holding P or X now marks one photo, not a run.
- Windows no longer starts PowerShell every few seconds to look for drives.

### Fixed
- The previous photo no longer flashes under the next photo's name, and untagged Adobe RGB previews show the right colours.
- Copies keep their capture time and are flushed to disk before they're reported as imported. Full or unplugged backup drives no longer leave partial files.
- Existing Lightroom .xmp files are never overwritten.
- Photos from different card folders that share a name are all imported under the Skip policy.
- Undo reverts only your own changes, filters keep your place, and Best Of, Compare and Pick Best keep RAW+JPEG pairs together.
- Shortcuts such as Ctrl+P and Cmd+X no longer mark photos, and Option+A works on Mac.

## 1.5.20

### Fixed
- FTP listing errors now identify the failed folder instead of reporting a successful empty mirror. Transfers are staged and size-checked before review, and cancelling closes the connection without starting a scan.
- FTP review and automated sync use the latest completed mirror listing, excluding stale cache files without deleting them. Same-size files are refreshed unless the server timestamp and prior local snapshot still match.
- Import recovery refuses stale or mismatched sessions and partial retries instead of dropping files from the recovery ledger. Restore Session also restores the original output format.

### Improved
- The FTP Source panel gives clearer connection checks, progress and cancellation states, locks settings during an operation and distinguishes pulling from an FTP server from receiving camera pushes.

## 1.5.14 - 2026-08-13

### Fixed
- Stopped large AI reviews from regrouping and rewriting the full session every 15 seconds. Face and visual grouping now finalize after the analysis sweep and persist only rows whose group membership changed, preventing the long UI freezes that could look like an application crash near completion.
- Made terminal grouping stable across navigation, delayed previews, unavailable thumbnails, and the one Super Speed comparison follow-up, without repeatedly rebuilding the catalogue.
- Prevented perceptual-hash similarity chains from collapsing unrelated event moments into one giant comparison group. Visual groups now respect burst boundaries, local capture context, a fixed representative, and a bounded group size.
- Serialized optional MoveNet pose inference and made its shutdown lifecycle wait safely for in-flight native work before releasing the DirectML session.

### Performance
- Detector-only JPEG review now reuses an existing quality-safe scanner thumbnail when available, while rejecting tiny camera thumbnails and falling back to the original image to preserve small-face recall.
- Replaced the quadratic 64-bit visual-hash search used at review completion with an exact indexed search; the saved 22,529-photo HYROX catalogue groups in tens of milliseconds instead of freezing the renderer for minutes.
- The review status now names the active YuNet and NanoDet providers and reports the observed selective SSD fallback rate.

## 1.5.13 - 2026-08-13

### Performance
- Added default Super Speed AI routing: cheap focus/hash/scene evidence runs on every frame, while detector, subject/person, and full face/pose stages run only for meaningful comparisons, people-heavy genres, priority photos, and uncertainty.
- Reused scanner thumbnails for detector-only analysis, batched renderer-to-main analysis calls, separated the CPU person inference gate, and capped whole-photo concurrency to avoid CPU oversubscription.
- Replaced the 50,000-file JSON cache with a batched SQLite WAL cache sized for million-photo libraries, compact binary embeddings, monotonic analysis-depth validation, corruption recovery, and graceful shutdown.
- Forced DirectML adapter selection to Auto until a stable DXGI/DML identity mapping is available; WMI display indices can no longer select the wrong adapter.

### AI review
- Promoted digest-verified YuNet and NanoDet to a shared-decode fast face/body cascade, retaining UltraFace and SSD MobileNet as selective safety fallbacks for weak, empty, edge, and disagreement cases; YOLOX-S remains evaluation-only.
- Added YuNet landmark-aligned eye and opt-in SFace similarity analysis. Similar faces can add keeper coverage only inside burst/visual comparisons and never become a rejection reason or a real-world identity claim.
- Added HYROX endurance and Anime convention/cosplay review profiles, including Animaga and SMASH folder cues, subject-aware ranking, and manual holds for uncorroborated detector evidence.

### Safety
- Incomplete detector-only comparisons remain unanalysed instead of becoming automatic rejects, and completed review evidence is committed to durable session state without expanding undo history.

## 1.5.12 - 2026-08-13

- Replaced the non-commercial WebFace600K recognition weight with the Apache-2.0 OpenCV SFace model, pinned by immutable source revision and SHA-256, and packaged its license/provenance notices.

### Added
- A complete review ledger now previews every AI-driven bulk pick, reject, and queue decision before applying it, including Safe Cull, Best Of, group keepers, blur rejection, keeper queues, second-pass review, comparison winners, and target-count culling.
- Landscape, architecture, and interior review now use scene-specific focus coverage, corner detail, clipping, tonal range, horizon, vertical-line, and composition evidence.
- Subject-focus analysis measures detected face and body regions separately from the background, with confidence, coverage, subject area, and explainable reasons.

### Changed
- EXIF orientations 1-8 now share one display and analysis transform across thumbnails, detail views, comparison views, Best Of, and bulk previews.
- First-run guidance, empty states, scan controls, layout, contrast, focus styling, and the public website were simplified around Import safely -> Find the best -> Review and hand off.
- Model downloads are checksum-verified, inference failures stay retryable, stale cache entries are fingerprinted, person detection uses an adaptive cascade, and release packages discard foreign ONNX Runtime binaries.

### Fixed
- Sharp backgrounds can no longer hide a blurry detected subject, while tiny or low-confidence subjects stay in manual review instead of becoming automatic rejects.
- AI proposals invalidate when the source, scan, file set, or analysis evidence changes; explicit manual rejects retain precedence and queue previews preserve later manual additions.
- Import recovery now checkpoints before copying and journals per-file outcomes atomically so interrupted imports can be resumed safely.

### Verified
- `npm run typecheck` - clean
- `npm test` - 617 passed, 11 skipped (47 files)
- Packaged Windows build, package smoke, and six-screen visual smoke - clean

## 1.5.11 - 2026-08-01

### Fixed
- AI review now completes after repeated face-analysis failures instead of permanently re-queuing unreadable or unsupported files.
- Individual image view upgrades from its quick preview to the detail preview automatically; zooming is no longer required to trigger the sharper render.
- Slow RAW thumbnail generation retries once with a bounded extended deadline, preventing a small late RAW tail from being silently skipped during ingestion.

### Verified
- `npm run typecheck` - clean
- Focused thumbnail-grid and file-scanner tests - clean

## 1.5.10 - 2026-07-19

### Fixed
- Catalog history no longer marks files as output-folder duplicates. Previously imported files remain labelled for context, while they can be culled or imported to a different selected destination.
- Recursive scans now discover sibling media folders concurrently, improving multi-folder card scans.
- Folder grouping now respects the selected capture-time, AI-score, or filename sort instead of replacing it with a rating-first order.

### Changed
- Added a manual **Recheck output** action and persistent kept/rejected/open culling counts in the main review toolbar.
- Source-folder grouping is available in both Simple and Pro modes.

### Verified
- `npm test` — 531 passed, 11 skipped
- `npm run typecheck` — clean

## 1.5.6 - 2026-07-11

### Fixed
- **Import Files no longer creates Lightroom handoff files by default.** Settings -> Workflow now has "Create Lightroom handoff after import" for users who want automatic helper artifacts, while the existing LR Handoff button remains available for manual export.
- Release CI no longer GUI-launches unsigned macOS packages on GitHub-hosted runners; macOS still verifies packaged runtime assets, while Windows keeps the full packaged launch smoke.

### Verified
- `npm run verify` - clean
- `npm run package` - clean
- `npm run package:smoke` - clean
- `npm run make` - clean
- `npm run release:manifest` - clean

## 1.5.5 - 2026-07-11

### Fixed
- **Import Files no longer creates Lightroom handoff files by default.** Settings -> Workflow now has "Create Lightroom handoff after import" for users who want automatic helper artifacts, while the existing LR Handoff button remains available for manual export.

### Verified
- `npm run typecheck` - clean
- `npx vitest run src/renderer/context/__tests__/ImportContext.test.ts` - 98 passed

## 1.5.4 - 2026-07-11

### Fixed
- **1.5.3 downloads no longer fall back to cached 1.5.2 installers.** Release installers now use version-specific filenames, while legacy generic artifact URLs get a version cache-buster and explicit no-cache headers.
- Artifact uploads are now atomic, preventing a download from receiving a partially-written installer while a release is being published.
- Release smoke tests now reject a supposedly current installer whose final URL does not contain the expected release version.
- Catalog and session databases now close cleanly before Electron exits instead of relying on file-handle garbage collection.

### Performance
- Face identity clustering now runs in a dedicated renderer worker, keeping large face-gallery regrouping off the UI thread.
- Face-clustering worker messages now contain only identity signals instead of cloning complete media/EXIF records.
- Session autosaves update only changed and removed SQLite rows instead of deleting and rebuilding an entire large shoot.
- CSV and JSON manifests now stream to disk in bounded chunks rather than building the complete export in memory.
- Preview cache maintenance enforces a 2 GB budget, removes entries older than 30 days, and frees additional space when the disk has less than 5 GB available.
- Local diagnostics now summarize scan, preview, and catalog timings without uploading telemetry.

### Quality
- Packaged release smoke now launches the application in CI, exercises key navigation paths, and fails on visible unnamed buttons, missing image alt text, or unlabeled form controls.
- Cache lifecycle and performance metrics were extracted into focused services with unit coverage.
- CSV exports neutralize spreadsheet formula prefixes, and the shipped ONNX runtime dependency is pinned to a patched `tar` release.

### Verified
- `npm run typecheck` — clean
- `npm test` — 520 passed, 11 skipped (40 files)
- Packaged Windows launch, interaction, visual, accessibility, and runtime dependency audits — clean

## 1.5.3 - 2026-07-10

### Changed
- **AI UI hides when AI review is disabled.** With the AI review master switch off, the toolbar no longer shows the "AI x/y" counter, "Auto speed", "Pause/Resume AI", or "Best Page" buttons, and the AI Overview strip stays hidden — no more "Analyzing 0/16449" while analysis is intentionally off. The `ai.toggle`/`ai.overview` keybinds become no-ops too. Everything reappears when the switch is turned back on.

### Verified
- `npm run typecheck` — clean
- `npm test` — 514 passed, 11 skipped (37 files)

## 1.5.2 - 2026-07-10

### Fixed
- **Blank thumbnails/previews in restored review sessions.** Session restore only rebuilt renderer state; after an app restart the main process had an empty scan set, so its security path-guard rejected every thumbnail and preview request — the grid showed metadata and badges but no images (most visible on RAW-heavy sessions). Restoring a session now re-registers the file set with the main process, and thumbnails/previews regenerate on demand from the source files.
- Grid-cell rehydration now requests the lightweight embedded thumbnail instead of a full 1920px preview per cell — restored 10k+ file sessions fill the grid far faster (a RAW preview costs a multi-MB byte-scan; the embedded thumb is near-free).

### Added
- End-to-end main-process pipeline test using a synthetic NEF (real scanner, exifr, sharp, and the keptra-preview protocol handler — only Electron mocked), covering live scans, the app-restart/restore case, and both thumb and loupe variants.

### Verified
- `npm run typecheck` — clean
- `npm test` — 514 passed, 11 skipped (37 files)

## 1.5.1 - 2026-07-09

### Culling responsiveness

### Added
- **AI review master switch.** Settings → performance now has a single toggle that fully disables the AI review pipeline: no face/person scans, no sharpness or duplicate scoring, zero background analysis while culling. Previously even Fast Keeper mode kept canvas-based scoring running.
- **Navigation quiet window.** The review loop now goes completely quiet for ~1.2s after every focus/navigation event and resumes when input goes idle. Flipping through images no longer competes with ONNX inference and canvas scoring — this was the main cause of 1–3s full-preview loads on capable hardware.

### Changed
- **Focused-image previews skip every queue.** High-priority (focused) preview requests borrow an extra renderer worker slot and bypass the main-process generation lane, so navigation never waits behind background preview warms.
- Re-opening an image whose preview is already cached now renders immediately (the 80–220ms debounce only applies to first loads).
- Default preview workers 2 → 3 (and balanced-tier hardware profile floors at 3) — sharp resizes run off-thread, so the extra lane is free responsiveness.

### Fixed
- The `v1.5.0` tag was cut from a commit that predated the face-recognition fix for new devices/external sources/JPEGs (`daee8c5`); 1.5.1 includes it.

### Verified
- `npm run typecheck` — clean
- `npm test` — 510 passed, 11 skipped (36 files)

## 1.5.0 - 2026-07-07

### Performance overhaul — previews, culling, import, and export

### Added
- **sharp (libvips) image engine.** Previews, thumbnails, and format conversions now run in-process on worker threads instead of spawning PowerShell/sips/ImageMagick per file (~4x faster than ImageMagick, far more vs PowerShell spawn overhead, and no longer blocking the main-process event loop). Loads lazily with automatic fallback to the previous platform tools when unavailable (foreign-arch builds, HEIC output, camera-RAW input).
- **`keptra-preview://` protocol.** Grid thumbnails and loupe/detail previews stream from the main-process disk/memory cache straight into `<img>` tags. No more base64 payloads over IPC (+33% size, structured-clone stalls) and no more multi-hundred-MB preview strings in renderer memory on 10k+ file scans. Canvas consumers (histogram, clipping, face crops, sharpness analysis) load protocol images with `crossOrigin="anonymous"` against ACAO-enabled responses so readback never taints.
- **Video grid thumbnails via system ffmpeg.** When ffmpeg is on PATH, videos get a real frame in the grid (t=1s, falling back to t=0 for short clips); without it they keep the placeholder as before. Keptra still ships no ffmpeg.

### Changed
- **Checksum-verified imports read the source card once, not twice.** The copy stream hashes the source inline; only the destination is re-read for verification. Roughly a third less I/O per verified import.
- **Sharp-powered converted imports.** JPEG/TIFF exports with exposure normalization, white balance, watermarks (image and SVG-text with a one-time font probe), and EXIF-orientation baking — pixel-parity multipliers with the old GDI+/ImageMagick paths, with EXIF/ICC preserved. Converted-import concurrency 2 → 4 when sharp is active.
- Detail-preview lane 1 → 2 concurrent when sharp is active; scanner slow-lane thumbnails 4 → 10 wide.
- Directory walk stats files in batches of 16 instead of one at a time.
- Embedded RAW previews are persisted to the disk cache (previously re-extracted from the RAW on every request); cached previews are served without occupying a generation slot.
- Contact sheet preview hydration runs 6-wide (was fully sequential for up to 500 files).

### Verified
- `npm run typecheck` — clean
- `npm test` — 510 passed, 11 skipped (36 files)
- sharp conversion parity validated pixel-exact on synthetic images (per-channel multipliers, EXIF rotation baking, watermark compositing, metadata preservation)

## 1.4.60 - 2026-06-25

### Repo health
- Renormalized all tracked text files to LF per `.gitattributes`, collapsing the phantom whole-file CRLF diffs that appeared on Windows checkouts.
- Removed five deprecated completion-summary doc stubs (`GPU_CHANGES_SUMMARY`, `GPU_COMPLETE`, `IMPLEMENTATION_COMPLETE`, `RAW_CPU_COMPLETE`, `STATUS_COMPLETE`) that only redirected to `docs/architecture-status.md`.
- Completed the truncated 1.4.11 changelog entry and reconciled `main` with the upstream taekwondo/sports-culling PR merges so the release line is unified.

### Verified
- `npm run verify` — typecheck clean, 505 passed / 11 skipped, runtime audit clear at the high threshold.

## 1.4.59 - 2026-06-25

### Changed
- **Unified release line.** Merged the `perf/review-loop-scaling` (AI review loop scaling, face-review cancellation on close, large-batch scheduling) and `feature/taekwondo-sports-culling` work into the photographer-schedule-import branch so all recent fixes and features ship together.

### Fixed
- Resolved a merge conflict in the destination folder preview so the `{photographerCode}` token is preserved end to end.
- Made the import-engine format-conversion tests platform-aware: Linux now asserts the ImageMagick `convert` path, macOS keeps `sips`, and Windows keeps PowerShell. Previously the suite assumed `sips` on every non-Windows platform and failed on Linux/CI.

### Repo health
- Added `.gitattributes` to normalize line endings to LF, eliminating CRLF/LF churn that produced phantom whole-file diffs on Windows checkouts.

### Verified
- `npm run typecheck` — clean
- `npm test` — 505 passed, 11 skipped (36 files)

## 1.4.53 - 2026-06-04

### Added
- **Taekwondo / martial-arts and Combat / contact-sports session types.** Action-first culling that rewards athlete-to-athlete contact (sparring/kick exchanges), frozen peak motion, emotion at impact, and clean team/group focus. New scene buckets: Sparring / contact, Kicks / action, Poomsae / form, Team / group.
- **Cull to budget.** One-click reduce a huge batch to a hard keeper count (e.g. 25k → ~1000). Keeps the strongest frame per burst/visual/face group first for variety, always retains protected/rated/picked shots, and is undoable. Also suppresses visual near-duplicates by perceptual hash, so consecutive near-identical frames and RAW+JPEG pairs collapse even when burst detection missed them (e.g. RAW files with no parseable capture time).
- **Optional pose estimation (MoveNet).** When the optional `movenet_thunder.onnx` model is installed and a sports session type is active, scoring uses measured kick straightness (hip-knee-ankle extension) and real foot-to-torso contact instead of person-box proxies. Fully gated — zero cost and no behaviour change when the model is absent.

### Changed
- **Faster face analysis on crowded frames (10k+ people).** Embedding count now scales down as faces-per-frame rises (12+ faces → embed only the 4 strongest), since packed-stand spectators have little identity value but dominate cost.
- Sports action scoring tuned against real event photos: sharpness signal rescaled for well-lit shoots (no longer saturates), with duel-aware contact weighting and crowd damping so clean kicks surface above static clumps.

### Verified
- `npm run typecheck`
- `npm test` (496 passing)
- `npm run audit:runtime` (0 vulnerabilities)

## 1.4.15 - 2026-05-02

### Changed
- Prepared a clean `1.4.15` release build after the import reliability workflow work.
- Confirmed the packaged app launch smoke reports the new app version through the packaged Electron runtime.

### Verified
- `npm run typecheck -- --pretty false`
- `npm test`
- `npm run visual:smoke`
- `npm run package`
- `npm run package:smoke`
- `npm run make`
- `npm run release:manifest`

## 1.4.12 - 2026-05-01

### Fixed
- Fixed a `ThumbnailGrid` React hook-order crash that could appear when moving from settings, empty, or loading states into the photo grid.
- Kept the new filtered-set import controls while making their hooks render consistently across every UI state.

### Verified
- Built and published the Windows update through GitHub Actions.
- Confirmed the live updater serves `1.4.12` to Windows `1.4.0` clients from:
  - `https://keptra.z2hs.au`
  - `https://updates.keptra.z2hs.au`
  - `https://updates.culler.z2hs.au`

## 1.4.11 - 2026-05-01

### Added
- Added Settings > Diagnostics with app version, update endpoint status, license status, saved settings path, last update check, and last update error.
- Added Copy diagnostics and Repair updates actions for safer support and recovery.
- Added user-safe update/TLS error messaging so temporary endpoint failures do not show scary raw protocol errors.
- Added current-filter bulk actions for picking, rejecting, clearing, queueing, and importing visible files.
- Added clearer import preflight details, metadata visibility, path safety warnings, Copy Report, and Export Manifest.
- Added admin Health checks for required secrets, release artifact availability, update endpoint status, and latest Windows stable selection.
- Added a release smoke script and release notes template for repeatable update publishing.

### Changed
- Preserved license and settings storage across update installs; no license schema changes.
- Improved legacy update compatibility for Culler-hosted update clients.

### Verified
- `npm run verify`
- `npm run release:smoke`
