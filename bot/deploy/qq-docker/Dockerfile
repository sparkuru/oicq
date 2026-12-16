ARG BASE=python:3.11-slim-trixie
FROM ${BASE}
ARG APT_MIRROR=https://deb.debian.org
RUN sed -i "s|http://deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::Retries=2 update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates dbus-x11 fonts-wqy-zenhei libasound2t64 libatk-bridge2.0-0t64 \
    libatomic1 libcups2t64 libgbm1 libgtk-3-0t64 libnss3 libsecret-1-0 libxss1 \
    libxtst6 nodejs procps tzdata xauth xvfb \
 && rm -rf /var/lib/apt/lists/*
COPY start.sh /usr/local/bin/oicq-start
ENV HOME=/data/home XDG_CONFIG_HOME=/data/home/.config XDG_CACHE_HOME=/data/home/.cache \
    XDG_DATA_HOME=/data/home/.local/share XDG_RUNTIME_DIR=/tmp/xdg \
    OICQ_BOT_DIR=/opt/bot TZ=Asia/Shanghai LANG=C.UTF-8
USER 1000:1000
ENTRYPOINT ["/bin/bash", "/usr/local/bin/oicq-start"]
