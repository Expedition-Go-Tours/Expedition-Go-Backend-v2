#!/usr/bin/env python3
"""
Rank restaurant gallery photos by how good they look — cover-first.

The December crawl uploaded every gallery photo, but "first photo wins the
cover" is just crawl order. This scores each photo so the strongest becomes
the cover and the gallery reads best-photo-first.

Two complementary passes:

1. Heuristics (every photo, Pillow only): sharpness (Laplacian variance),
   exposure, contrast, saturation, a landscape bonus for the 3:2 cover box,
   and a "textiness" penalty that catches menus/signs (edge-dense but
   desaturated).

2. CLIP cover-worthiness (optional, `--clip`, top candidates per listing):
   zero-shot ranking between "inviting interior / appetizing food / nice
   exterior" and "menu text / blurry snapshot / people posing". Needs torch
   + OpenAI CLIP; run throwaway with uv:

     uv run --python 3.12 --with torch --with pillow \
       --with git+https://github.com/openai/CLIP.git \
       python utils/rank_restaurant_photos.py --photos-dir <merged> ... --clip

Output JSON maps each Tripadvisor listing id to its photo keys best-first,
plus the per-photo score breakdown for auditing.

Usage:
  python utils/rank_restaurant_photos.py \
    --index data/restaurant-photos-index-2026-12-01.csv \
    --photos-dir /path/to/ghana-rest-photos-merged \
    --out data/restaurant-photo-ranks.json \
    [--clip] [--clip-top 6] [--workers 8]
"""

import argparse
import csv
import json
import os
import sys
from concurrent.futures import ProcessPoolExecutor

# ─── Heuristic scoring ───────────────────────────────────────────────────────


def laplacian_variance(gray_small):
    """Variance of the Laplacian — the standard blur detector."""
    from PIL import ImageFilter

    lap = gray_small.filter(ImageFilter.Kernel((3, 3), [0, -1, 0, -1, 4, -1, 0, -1, 0], scale=1))
    hist = lap.histogram()
    total = sum(hist)
    if total == 0:
        return 0.0
    # Histogram of an 8-bit response; compute mean and variance from it.
    mean = sum(i * h for i, h in enumerate(hist)) / total
    var = sum(h * (i - mean) ** 2 for i, h in enumerate(hist)) / total
    return var


def score_photo(path):
    """Score one JPEG. Returns a dict of metrics and a 0..1 quality score."""
    from PIL import Image, ImageStat, ImageFilter

    try:
        img = Image.open(path)
        img.load()
    except Exception as exc:  # unreadable file — rank it last
        return {"ok": False, "error": str(exc), "score": 0.0}

    width, height = img.size
    aspect = width / height if height else 1.0

    # Stats on a small copy: the photos are 3840px, and downscaling before the
    # blur metric also suppresses sensor noise (which inflates sharpness).
    small = img.convert("RGB").resize((512, max(1, int(512 / aspect))))
    gray = small.convert("L")
    stat = ImageStat.Stat(gray)
    brightness = stat.mean[0]  # 0..255
    contrast = stat.stddev[0]

    sharp = laplacian_variance(gray)
    # Log scale: variance spans ~10 (soft) to ~2000+ (crisp).
    import math

    sharpness = min(1.0, math.log10(1 + sharp) / 3.0)

    hsv = small.convert("HSV")
    saturation = ImageStat.Stat(hsv).mean[1] / 255.0

    # Edge density with low saturation = text/sign/menu photos.
    edges = gray.filter(ImageFilter.FIND_EDGES)
    edge_density = ImageStat.Stat(edges).mean[0] / 255.0
    textiness = min(1.0, edge_density * 3.0) * max(0.0, 1.0 - saturation * 2.0)

    # Exposure: sweet spot around 110-160; punish dark dumps and blown shots.
    exposure = 1.0 - min(1.0, abs(brightness - 135) / 135.0)

    landscape = 1.0 if aspect >= 1.15 else (0.75 if aspect >= 0.9 else 0.55)

    score = (
        0.34 * sharpness
        + 0.22 * exposure
        + 0.16 * min(1.0, contrast / 64.0)
        + 0.12 * min(1.0, saturation / 0.45)
        + 0.16 * landscape
        - 0.35 * textiness
    )
    return {
        "ok": True,
        "score": round(max(0.0, min(1.0, score)), 4),
        "sharpness": round(sharpness, 3),
        "exposure": round(exposure, 3),
        "contrast": round(contrast, 1),
        "saturation": round(saturation, 3),
        "aspect": round(aspect, 3),
        "textiness": round(textiness, 3),
    }


# ─── CLIP cover-worthiness ───────────────────────────────────────────────────

CLIP_LABELS = [
    ("wide inviting photo of a restaurant interior", 0.5),
    ("appetizing close-up of food or drink", 0.5),
    ("attractive restaurant exterior, terrace or view", 0.45),
    ("people posing for the camera", -0.2),
    ("menu, sign, receipt or text-heavy photo", -0.7),
    ("blurry, dark or low quality snapshot", -0.7),
]


def clip_score_paths(paths):
    """Batch-score local files through CLIP. Returns {path: (bonus, best_label)}."""
    import clip
    import torch
    from PIL import Image

    device = "cuda" if torch.cuda.is_available() else "cpu"
    model, preprocess = clip.load("ViT-B/32", device=device)
    model.eval()

    labels = [l for l, _ in CLIP_LABELS]
    weights = torch.tensor([w for _, w in CLIP_LABELS], device=device)
    text = clip.tokenize(labels).to(device)
    with torch.no_grad():
        text_features = model.encode_text(text)
        text_features /= text_features.norm(dim=-1, keepdim=True)

    out = {}
    batch_size = 16
    for start in range(0, len(paths), batch_size):
        chunk = paths[start : start + batch_size]
        tensors = []
        kept = []
        for p in chunk:
            try:
                img = Image.open(p).convert("RGB")
                tensors.append(preprocess(img))
                kept.append(p)
            except Exception:
                out[p] = (0.0, "unreadable")
        if not tensors:
            continue
        with torch.no_grad():
            images = torch.stack(tensors).to(device)
            feats = model.encode_image(images)
            feats /= feats.norm(dim=-1, keepdim=True)
            probs = (100.0 * feats @ text_features.T).softmax(dim=-1)
        for i, p in enumerate(kept):
            row = probs[i]
            bonus = float((row * weights).sum().item())
            best = labels[int(row.argmax().item())]
            out[p] = (round(bonus, 4), best)
        print(f"  clip: {min(start + batch_size, len(paths))}/{len(paths)}", file=sys.stderr)
    return out


# ─── Orchestration ───────────────────────────────────────────────────────────


def photo_key(listing_id, jpeg_path):
    base = os.path.basename(jpeg_path)[:-4]
    return f"{listing_id}-{base.split(' - ')[-1]}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--index", required=True)
    ap.add_argument("--photos-dir", required=True, help="the extracted Photos/ tree")
    ap.add_argument("--out", required=True)
    ap.add_argument("--clip", action="store_true")
    ap.add_argument("--clip-top", type=int, default=6, help="CLIP candidates per listing")
    ap.add_argument("--workers", type=int, default=8)
    args = ap.parse_args()

    with open(args.index, encoding="utf-8-sig") as fh:
        rows = list(csv.DictReader(fh))

    paths = [os.path.join(args.photos_dir, r["JPEG"]) for r in rows]
    keys = [photo_key(r["ID"], r["JPEG"]) for r in rows]

    print(f"heuristics: {len(rows)} photos", file=sys.stderr)
    with ProcessPoolExecutor(max_workers=args.workers) as pool:
        metrics = list(pool.map(score_photo, paths, chunksize=16))

    scores = {}
    for key, row, m in zip(keys, rows, metrics):
        entry = {"listingId": row["ID"], "source": row["Source"], **m}
        scores[key] = entry

    if args.clip:
        # Only the per-listing leaders need the expensive pass.
        by_listing = {}
        for key, row in zip(keys, rows):
            by_listing.setdefault(row["ID"], []).append(key)
        candidates = []
        for listing_keys in by_listing.values():
            ranked = sorted(listing_keys, key=lambda k: scores[k].get("score", 0.0), reverse=True)
            candidates.extend(ranked[: args.clip_top])
        key_to_path = dict(zip(keys, paths))
        print(f"clip: {len(candidates)} candidates", file=sys.stderr)
        clip_results = clip_score_paths([key_to_path[k] for k in candidates])
        for key in candidates:
            bonus, label = clip_results[key_to_path[key]]
            scores[key]["clipBonus"] = bonus
            scores[key]["clipLabel"] = label
            scores[key]["score"] = round(max(0.0, min(1.0, scores[key]["score"] + bonus)), 4)

    per_listing = {}
    for key, row in zip(keys, rows):
        per_listing.setdefault(row["ID"], []).append(key)
    for listing_id, listing_keys in per_listing.items():
        listing_keys.sort(key=lambda k: scores[k].get("score", 0.0), reverse=True)

    with open(args.out, "w") as fh:
        json.dump({"perListing": per_listing, "scores": scores}, fh)
    print(f"wrote {args.out} ({len(per_listing)} listings)", file=sys.stderr)


if __name__ == "__main__":
    main()
