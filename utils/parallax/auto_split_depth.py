#!/usr/bin/env python3
"""
Local zero-API 2-plane (L1 inpainted background + L2 feathered RGBA hero foreground)
depth splitter using OpenCV GrabCut + inpainting for single-still 2.5D camera motion.
"""

import argparse
import json
from pathlib import Path
import cv2
import numpy as np


def split_hero_still(image_path: Path, layers_dir: Path, camera_preset: str = "push_in", duration: float = 5.0, width: int = 1920, height: int = 1080, fps: int = 30) -> dict:
    bgr = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if bgr is None:
        raise RuntimeError(f"Unable to read image: {image_path}")
    bgr = cv2.resize(bgr, (width, height), interpolation=cv2.INTER_AREA if bgr.shape[1] > width else cv2.INTER_CUBIC)

    # Clean foreground separation (5 GrabCut iterations + elliptical smooth alpha falloff so rectangular bbox seams never appear)
    mask = np.zeros((height, width), np.uint8)
    rect = (int(width * 0.12), int(height * 0.06), int(width * 0.76), int(height * 0.88))
    bgd_model = np.zeros((1, 65), np.float64)
    fgd_model = np.zeros((1, 65), np.float64)
    cv2.grabCut(bgr, mask, rect, bgd_model, fgd_model, 5, cv2.GC_INIT_WITH_RECT)

    fg_bin = np.where((mask == cv2.GC_FGD) | (mask == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)
    # Remove thin isolated edge noise and softly feather mask boundaries (zero rect box edges)
    kernel = np.ones((7, 7), np.uint8)
    fg_clean = cv2.morphologyEx(fg_bin, cv2.MORPH_OPEN, kernel)
    fg_clean = cv2.morphologyEx(fg_clean, cv2.MORPH_CLOSE, kernel)

    yy, xx = np.ogrid[:height, :width]
    vignette_dist = (((xx - width * 0.5) / (width * 0.46)) ** 2) + (((yy - height * 0.5) / (height * 0.46)) ** 2)
    border_fade = np.clip(1.0 - np.maximum(0.0, vignette_dist - 0.72) * 3.5, 0.0, 1.0).astype(np.float32)

    fg_frac = float(np.mean(fg_clean > 0))
    if fg_frac < 0.06 or fg_frac > 0.78:
        # Clean radial foreground falloff with zero rectangular edge seams
        dist = (((xx - width * 0.5) / (width * 0.30)) ** 2) + (((yy - height * 0.5) / (height * 0.38)) ** 2)
        fg_clean = np.where(dist <= 1.0, 255, 0).astype(np.uint8)

    inpaint_mask = cv2.dilate(fg_clean, np.ones((19, 19), np.uint8), iterations=1)
    l1_bgr = cv2.inpaint(bgr, inpaint_mask, 11, cv2.INPAINT_TELEA)
    alpha = cv2.GaussianBlur(fg_clean.astype(np.float32), (31, 31), 9.0) * border_fade
    alpha_u8 = np.clip(alpha, 0, 255).astype(np.uint8)

    l2_bgra = np.dstack([bgr, alpha_u8])
    layers_dir.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(layers_dir / "L1.png"), l1_bgr)
    cv2.imwrite(str(layers_dir / "L2.png"), l2_bgra)

    # Restrained motion depth for single-still auto-split to keep backgrounds artifact-free
    config = {
        "width": width,
        "height": height,
        "fps": fps,
        "duration": duration,
        "focal_length": 1400.0,
        "base_zoom": 1.12,
        "vignette": 0.14,
        "dolly_zoom_lock_z": 960.0,
        "camera": {
            "preset": camera_preset,
            "amp_x": 18.0,
            "amp_y": 6.0,
            "dolly_z": 28.0,
            "yaw_deg": -0.7,
            "pitch_deg": 0.25,
            "ping_pong": False,
        },
        "fx": {"type": "none"},
        "layers": [
            {"file": "L1.png", "z": 1650, "blur_sigma": 0.5},
            {"file": "L2.png", "z": 960},
        ],
    }
    return config


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--image", required=True)
    p.add_argument("--task-dir", required=True)
    p.add_argument("--camera", default="push_in")
    p.add_argument("--duration", type=float, default=5.0)
    p.add_argument("--width", type=int, default=1920)
    p.add_argument("--height", type=int, default=1080)
    p.add_argument("--fps", type=int, default=30)
    args = p.parse_args()

    task_dir = Path(args.task_dir)
    layers_dir = task_dir / "layers"
    cfg = split_hero_still(Path(args.image), layers_dir, args.camera, args.duration, args.width, args.height, args.fps)
    cfg_path = task_dir / "scene_config.json"
    cfg_path.write_text(json.dumps(cfg, indent=2))
    print(json.dumps({"ok": True, "config": str(cfg_path)}))


if __name__ == "__main__":
    main()
