FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    CRAWL4_AI_BASE_DIRECTORY=/home/app

WORKDIR /app

COPY requirements.txt .
RUN pip install -r requirements.txt

# The Playwright driver's bundled Node links libatomic, which the slim image lacks. Only the full
# Chromium build is installed: crawl4ai launches channel "chromium", not the headless shell.
# crawl4ai-setup is not run: it force-reinstalls the same browser, adds patchright's Chromium
# (unused here) and pre-creates a cache database that crawl4ai creates on first use anyway.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && playwright install --with-deps --no-shell chromium \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/* /tmp/*

RUN useradd --create-home --uid 10001 app

# crawl4ai prints a hosted-service banner on every crawler start otherwise
ENV CRAWL4AI_NO_CLOUD_NOTICE=1

COPY research ./research

USER app

EXPOSE 8088

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ.get('PORT', '8088') + '/health', timeout=4)"]

CMD ["python", "-m", "research.main"]
