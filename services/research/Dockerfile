FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    CRAWL4_AI_BASE_DIRECTORY=/home/app

WORKDIR /app

COPY requirements.txt .
RUN pip install -r requirements.txt

# crawl4ai-setup installs the Chromium build Playwright needs and initialises crawl4ai's data
# dir; --with-deps pulls the system libraries Chromium links against. Slow on the first build.
RUN useradd --create-home --uid 10001 app \
    && playwright install --with-deps chromium \
    && crawl4ai-setup \
    && chmod -R a+rX /ms-playwright \
    && chown -R app:app /home/app \
    && rm -rf /var/lib/apt/lists/*

COPY research ./research

USER app

EXPOSE 8088

# Placeholder: research/main.py (the uvicorn entrypoint that builds the app) is added in Task 7.
CMD ["python", "-m", "research.main"]
