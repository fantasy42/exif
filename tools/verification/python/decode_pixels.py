"""Decode a JPEG with Pillow and report its RGB pixels and tool versions.

Usage: python decode_pixels.py <image-path>
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import sys

from PIL import Image, ImageOps, features


def libjpeg_turbo_version() -> str:
    report = io.StringIO()
    features.pilinfo(out=report)
    match = re.search(r"compiled for libjpeg-turbo (\S+)", report.getvalue())
    if match:
        return match.group(1)
    return features.version("jpg")


def main() -> None:
    with Image.open(sys.argv[1]) as image:
        source = (
            ImageOps.exif_transpose(image)
            if "--ignore-orientation" not in sys.argv
            else image
        )
        rgb = source.convert("RGB")
        pixels = rgb.tobytes()
        result = {
            "pillow": Image.__version__,
            "libjpegTurbo": libjpeg_turbo_version(),
            "width": rgb.width,
            "height": rgb.height,
            "channels": 3,
            "pixelSha256": hashlib.sha256(pixels).hexdigest(),
        }
    print(json.dumps(result))


if __name__ == "__main__":
    main()
