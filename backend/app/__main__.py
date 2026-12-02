from urllib.parse import urlsplit

import uvicorn

from app.core.config import get_settings


if __name__ == "__main__":
    url = urlsplit(get_settings().flowtrans_backend_url)
    if url.scheme != "http":
        raise SystemExit("The local launcher expects an HTTP FLOWTRANS_BACKEND_URL. Configure TLS in your HTTPS deployment.")
    uvicorn.run("app.main:app", host=url.hostname, port=url.port or 80, reload=True)
