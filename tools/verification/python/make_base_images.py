"""Build deterministic base JPEGs with Pillow 13.0.0 and Little CMS.

Usage: python make_base_images.py <output-directory>
"""

from __future__ import annotations

import os
import struct
import sys

from PIL import Image, ImageCms


def pattern(width: int, height: int) -> Image.Image:
    image = Image.new("RGB", (width, height))
    pixels = image.load()
    for y in range(height):
        for x in range(width):
            value = (x * 3 + y * 5 + ((x * y) % 7) * 11) % 256
            pixels[x, y] = (
                (value * 7) % 256,
                (x * 11 + 40) % 256,
                (y * 13 + 90) % 256,
            )
    return image


def fixed_srgb_profile() -> bytes:
    profile = bytearray(
        ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    )
    profile[24:36] = struct.pack(">6H", 2024, 1, 2, 3, 4, 5)
    return bytes(profile)


def main() -> None:
    output = sys.argv[1]
    os.makedirs(output, exist_ok=True)
    profile = fixed_srgb_profile()
    base = pattern(64, 48)
    base.save(
        os.path.join(output, "base-pillow-baseline.jpg"),
        "JPEG",
        quality=82,
        subsampling=2,
        optimize=False,
        progressive=False,
        icc_profile=profile,
        dpi=(72, 72),
    )
    base.save(
        os.path.join(output, "base-pillow-baseline-no-icc.jpg"),
        "JPEG",
        quality=82,
        subsampling=2,
        optimize=False,
        progressive=False,
        dpi=(72, 72),
    )
    pattern(16, 12).save(
        os.path.join(output, "base-thumbnail.jpg"),
        "JPEG",
        quality=60,
        subsampling=2,
        optimize=False,
        progressive=False,
        dpi=(72, 72),
    )
    pattern(128, 96).save(
        os.path.join(output, "base-pillow-restart.jpg"),
        "JPEG",
        quality=82,
        subsampling=2,
        optimize=False,
        progressive=True,
        restart_marker_blocks=1,
        dpi=(72, 72),
    )
    with open(os.path.join(output, "srgb-profile.icc"), "wb") as handle:
        handle.write(profile)


if __name__ == "__main__":
    main()
