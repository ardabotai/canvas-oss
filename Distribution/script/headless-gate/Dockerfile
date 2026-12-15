FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
    openssh-server curl ca-certificates python3 unzip procps \
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libcups2t64 libdbus-1-3 \
    libdrm2 libgbm1 libnspr4 libnss3 libx11-6 libxcomposite1 libxdamage1 \
    libxext6 libxfixes3 libxkbcommon0 libxrandr2 libcairo2 libpango-1.0-0 fonts-liberation \
    && rm -rf /var/lib/apt/lists/*
# Chrome for Testing still supports unpacked extensions. Resolve stable at
# build time and record its exact version in the CI evidence.
RUN curl -fsSL https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json -o /tmp/chrome.json \
    && python3 -c "import json; d=json.load(open('/tmp/chrome.json'))['channels']['Stable']; print(d['version']); print(next(x['url'] for x in d['downloads']['chrome'] if x['platform']=='linux64'))" > /opt/chrome-version-url \
    && curl -fsSL "$(tail -n1 /opt/chrome-version-url)" -o /tmp/chrome.zip \
    && unzip -q /tmp/chrome.zip -d /opt \
    && chown root:root /opt/chrome-linux64/chrome_sandbox \
    && chmod 4755 /opt/chrome-linux64/chrome_sandbox \
    && /opt/chrome-linux64/chrome --version \
    && rm /tmp/chrome.zip /tmp/chrome.json
RUN useradd --create-home --shell /bin/sh smoke \
    && passwd -d smoke && mkdir -p /run/sshd \
    && printf 'PasswordAuthentication no\nPermitEmptyPasswords no\nPermitRootLogin no\nX11Forwarding no\nAllowUsers smoke\n' > /etc/ssh/sshd_config.d/gate.conf
COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["sh", "/entrypoint.sh"]
