import os
from urllib.parse import quote_plus
from dotenv import load_dotenv
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker, declarative_base

load_dotenv()


def build_database_url() -> str:
    """
    Build the SQLAlchemy MySQL connection URL strictly from environment variables.
    Supports either a full DATABASE_URL or individual MYSQL_* variables.
    """
    explicit_url = os.getenv("DATABASE_URL", "").strip()
    if explicit_url:
        # Normalize mysql:// to mysql+pymysql:// if needed
        if explicit_url.startswith("mysql://"):
            explicit_url = explicit_url.replace("mysql://", "mysql+pymysql://", 1)
        return explicit_url

    host = os.getenv("MYSQL_HOST", "localhost").strip()
    port = os.getenv("MYSQL_PORT", "3306").strip()
    user = os.getenv("MYSQL_USER", "root").strip()
    password = os.getenv("MYSQL_PASSWORD", "")
    database = os.getenv("MYSQL_DATABASE", "roadwise_db").strip()

    encoded_user = quote_plus(user)
    encoded_password = quote_plus(password)
    return f"mysql+pymysql://{encoded_user}:{encoded_password}@{host}:{port}/{database}?charset=utf8mb4"


DATABASE_URL = build_database_url()

connect_args = {}
if os.getenv("MYSQL_SSL_REQUIRED", "false").strip().lower() == "true":
    ssl_ca = os.getenv("MYSQL_SSL_CA", "").strip()
    connect_args["ssl"] = {"ca": ssl_ca} if ssl_ca else {}

engine_kwargs = {
    "pool_pre_ping": True,
    "connect_args": connect_args,
}
if not DATABASE_URL.startswith("sqlite"):
    engine_kwargs.update(
        {
            "pool_recycle": 280,
            "pool_size": 5,
            "max_overflow": 10,
        }
    )

engine = create_engine(DATABASE_URL, **engine_kwargs)

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
