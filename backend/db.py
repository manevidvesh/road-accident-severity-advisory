import os
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse, urlunparse
from dotenv import load_dotenv
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker, declarative_base

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

raw_url = os.getenv(
    "DATABASE_URL",
    "mysql+pymysql://root:your_password@127.0.0.1:3306/toc_incidents",
)

# Strip unsupported ?ssl-mode=... from cloud MySQL URIs (e.g. Aiven) and enable PyMySQL TLS
parsed = urlparse(raw_url)
query_params = parse_qs(parsed.query)
ssl_mode = query_params.pop("ssl-mode", [None])[0]
clean_query = urlencode(query_params, doseq=True)
DATABASE_URL = urlunparse(parsed._replace(query=clean_query))

connect_args = {}
if ssl_mode or "aivencloud.com" in DATABASE_URL or os.getenv("MYSQL_SSL", "").lower() == "true":
    connect_args["ssl"] = {"verify_mode": False}

engine = create_engine(
    DATABASE_URL,
    connect_args=connect_args,
    pool_pre_ping=True,
    future=True,
)

SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, expire_on_commit=False)
Base = declarative_base()


def get_db():
    """Yield a transactional database session per request."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
