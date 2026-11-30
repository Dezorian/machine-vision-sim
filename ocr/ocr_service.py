# ONNX parcel recognition service.
#
# Polls the sim bridge for the latest camera label crop, then runs:
#   - RapidOCR (PP-OCR det/rec/cls models on onnxruntime) for text
#   - zxing-cpp for real 1D barcode / QR codes (fallback: OCR digits)
#   - country recognition on the OCR text (ISO 3166 via pycountry)
# The parsed parcel (weight, country, order number, barcode) is posted back to
# the bridge, which republishes it on Zenoh and serves it to the viewer.
import base64
import io
import json
import logging
import os
import re
import time
import urllib.error
import urllib.request

import numpy as np
import pycountry
import zxingcpp
from PIL import Image
from rapidocr_onnxruntime import RapidOCR

BRIDGE_URL = os.environ.get("BRIDGE_URL", "http://127.0.0.1:8765").rstrip("/")
POLL_SECONDS = float(os.environ.get("POLL_SECONDS", "0.2"))
OCR_MAX_SIDE = int(os.environ.get("OCR_MAX_SIDE", "1600"))

logging.basicConfig(
    level=logging.INFO,
    format="[ocr %(asctime)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("ocr")

RE_WEIGHT = re.compile(r"(\d+(?:[.,]\d+)?)\s*kg\b", re.IGNORECASE)
RE_ORDER = re.compile(r"\b([A-Z]{2,5}-\d{4,})\b", re.IGNORECASE)
RE_BARCODE = re.compile(r"\b(\d{10,14})\b")
RE_TWO_LETTERS = re.compile(r"\b([A-Z]{2})\b")
# Two-letter words that OCR tends to produce from other label text.
NOT_COUNTRY = {
    "OK",
    "NO",
    "ID",
    "DO",
    "IT",
    "AS",
    "AT",
    "BE",
    "IN",
    "OF",
    "TO",
    "ON",
    "KG",
    "MS",
}


def get_json(path, timeout=5.0):
    try:
        with urllib.request.urlopen(f"{BRIDGE_URL}{path}", timeout=timeout) as response:
            if response.status != 200:
                return None
            return json.load(response)
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError):
        return None
    except Exception as err:  # malformed body etc.
        log.warning("GET %s failed: %s", path, err)
        return None


def post_json(path, payload, timeout=10.0):
    body = json.dumps(payload).encode()
    request = urllib.request.Request(
        f"{BRIDGE_URL}{path}",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.status == 200


class Recognizer:
    def __init__(self):
        self.ocr = RapidOCR()

    @staticmethod
    def decode_image(payload):
        raw = base64.b64decode(payload["image_b64"])
        return Image.open(io.BytesIO(raw)).convert("RGB")

    def read_text(self, image):
        # Long sensors produce big crops; downscale for CPU-friendly OCR.
        # Boxes are mapped back to the original image coordinates afterwards
        # so the viewer can draw them on the untouched crop.
        longest = max(image.width, image.height)
        scale = 1.0
        if longest > OCR_MAX_SIDE:
            scale = OCR_MAX_SIDE / longest
            image = image.resize(
                (
                    max(1, round(image.width * scale)),
                    max(1, round(image.height * scale)),
                ),
                Image.BILINEAR,
            )
        result, _ = self.ocr(np.array(image))
        lines = []
        for item in result or []:
            text = str(item[1]).strip()
            if not text:
                continue
            box = item[0]  # four (x, y) points
            xs = [float(p[0]) for p in box]
            ys = [float(p[1]) for p in box]
            inv = 1.0 / scale if scale < 1.0 else 1.0
            lines.append(
                {
                    "text": text,
                    "x": min(xs) * inv,
                    "y": min(ys) * inv,
                    "w": (max(xs) - min(xs)) * inv,
                    "h": (max(ys) - min(ys)) * inv,
                }
            )
        return lines

    @staticmethod
    def read_barcode(image):
        # zxing-cpp: real 1D barcodes and QR codes; try an upscale for small
        # or low-contrast prints. Returns (text, format, box or None).
        for scale in (1, 2):
            candidate = (
                image
                if scale == 1
                else image.resize(
                    (image.width * 2, image.height * 2),
                    Image.BILINEAR,
                )
            )
            try:
                found = zxingcpp.read_barcodes(candidate)
            except Exception:
                found = []
            if found:
                best = found[0]
                points = [
                    (best.position.top_left.x, best.position.top_left.y),
                    (best.position.top_right.x, best.position.top_right.y),
                    (best.position.bottom_right.x, best.position.bottom_right.y),
                    (best.position.bottom_left.x, best.position.bottom_left.y),
                ]
                xs = [p[0] for p in points]
                ys = [p[1] for p in points]
                box = {
                    "x": min(xs) / scale,
                    "y": min(ys) / scale,
                    "w": (max(xs) - min(xs)) / scale,
                    "h": (max(ys) - min(ys)) / scale,
                }
                return best.text, str(best.format).split(".")[-1], box
        return "", "", None

    @staticmethod
    def classify_line(text):
        """Tag per OCR line: code = barcode, ct = country, w = weight,
        ord = order number, ocr = leftover text."""
        if RE_WEIGHT.search(text):
            return "w"
        if RE_ORDER.search(text):
            return "ord"
        if RE_BARCODE.search(text):
            return "code"
        token = text.strip().upper()
        if (
            len(token) == 2
            and token.isalpha()
            and pycountry.countries.get(alpha_2=token)
        ):
            return "ct"
        return "ocr"

    @staticmethod
    def find_country(lines):
        # The country code is printed on its own line; prefer that.
        for line in lines:
            token = line["text"].strip().upper()
            if len(token) == 2 and token.isalpha():
                country = pycountry.countries.get(alpha_2=token)
                if country:
                    return token, country.name
        for token in RE_TWO_LETTERS.findall(" ".join(l["text"].upper() for l in lines)):
            if token in NOT_COUNTRY:
                continue
            country = pycountry.countries.get(alpha_2=token)
            if country:
                return token, country.name
        return "", ""

    def process(self, payload):
        image = self.decode_image(payload)
        lines = self.read_text(image)
        text = " ".join(line["text"] for line in lines)
        log.info(
            "box %s: ocr lines %s", payload.get("box_id"), [l["text"] for l in lines]
        )

        detections = []
        for line in lines:
            detections.append(
                {
                    "tag": self.classify_line(line["text"]),
                    "text": line["text"],
                    "x": line["x"],
                    "y": line["y"],
                    "w": line["w"],
                    "h": line["h"],
                }
            )

        barcode, barcode_format, barcode_box = self.read_barcode(image)
        if barcode:
            detections.append(
                {
                    "tag": "code",
                    "text": barcode,
                    **barcode_box,
                }
            )
        else:
            match = RE_BARCODE.search(text)
            if match:
                barcode = match.group(1)

        weight = None
        match = RE_WEIGHT.search(text)
        if match:
            try:
                weight = float(match.group(1).replace(",", "."))
            except ValueError:
                weight = None

        order = ""
        match = RE_ORDER.search(text)
        if match:
            order = match.group(1).upper()

        country_code, country_name = self.find_country(lines)

        return {
            "stamp_sec": float(payload.get("stamp_sec") or 0.0),
            "recognized_at": time.time(),
            "camera_id": int(payload.get("camera_id") or 0),
            "box_id": int(payload.get("box_id") or 0),
            "order_number": order,
            "barcode": barcode,
            "barcode_format": barcode_format,
            "weight_kg": weight if weight is not None else 0.0,
            "country_code": country_code,
            "country_name": country_name,
            "ocr_text": text,
            "ocr_engine": "rapidocr-onnx",
            "detections": detections,
        }


def main():
    log.info("polling %s/label_image/latest every %.2fs", BRIDGE_URL, POLL_SECONDS)
    recognizer = Recognizer()
    last_stamp = None
    while True:
        payload = get_json("/label_image/latest")
        if payload and payload.get("image_b64"):
            stamp = float(payload.get("stamp_sec") or 0.0)
            if stamp != last_stamp:
                last_stamp = stamp
                try:
                    parcel = recognizer.process(payload)
                    if post_json("/parcel", parcel):
                        log.info(
                            "box %s: order=%s barcode=%s weight=%s country=%s",
                            parcel["box_id"],
                            parcel["order_number"] or "-",
                            parcel["barcode"] or "-",
                            parcel["weight_kg"],
                            parcel["country_code"] or "-",
                        )
                    else:
                        log.warning("could not post parcel result to bridge")
                except Exception as err:
                    log.exception("processing label image failed: %s", err)
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
