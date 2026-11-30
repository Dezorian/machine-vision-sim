# syntax=docker/dockerfile:1
FROM python:3.11-slim

# libgl1/libglib2.0-0: OpenCV runtime libraries.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir --disable-pip-version-check \
    rapidocr-onnxruntime==1.4.4 \
    zxing-cpp \
    pycountry \
    pillow \
    numpy

WORKDIR /srv
COPY ocr_service.py .

ENV BRIDGE_URL=http://bridge:8765 \
    POLL_SECONDS=0.2

CMD ["python", "-u", "ocr_service.py"]
