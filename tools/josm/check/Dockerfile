# A JDK, xmllint, and the font libraries JOSM's renderer needs. JOSM itself is
# downloaded by run.sh, not baked in.
FROM debian:trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        default-jdk-headless libxml2-utils unzip \
        fontconfig fonts-dejavu-core libfontconfig1 libfreetype6 libharfbuzz0b \
    && rm -rf /var/lib/apt/lists/*
